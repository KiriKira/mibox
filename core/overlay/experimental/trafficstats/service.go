package trafficstats

import (
	"compress/gzip"
	"context"
	"encoding/json"
	"os"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/sagernet/sing-box/adapter"
	"github.com/sagernet/sing-box/common/trafficcontrol"
	C "github.com/sagernet/sing-box/constant"
	"github.com/sagernet/sing-box/log"
	"github.com/sagernet/sing-box/option"

	"github.com/gofrs/uuid/v5"
)

const (
	defaultFlushInterval    = 5 * time.Minute
	defaultRetentionDays    = 30
	defaultMaxTargetsPerDay = 3000
	persistSchemaVersion    = 1
)

type NodeRecord struct {
	Tag         string `json:"tag"`
	Type        string `json:"type"`
	Proxied     bool   `json:"proxied"`
	Upload      int64  `json:"upload"`
	Download    int64  `json:"download"`
	Connections int64  `json:"connections"`
	LastSeen    int64  `json:"last_seen"`
}

type TargetRecord struct {
	Target      string `json:"target"`
	IsDomain    bool   `json:"is_domain"`
	Proxied     bool   `json:"proxied"`
	Upload      int64  `json:"upload"`
	Download    int64  `json:"download"`
	Connections int64  `json:"connections"`
	LastNode    string `json:"last_node"`
	LastSeen    int64  `json:"last_seen"`
}

type ClientRecord struct {
	IP              string `json:"ip"`
	Upload          int64  `json:"upload"`
	Download        int64  `json:"download"`
	ProxiedUpload   int64  `json:"proxied_upload"`
	ProxiedDownload int64  `json:"proxied_download"`
	Connections     int64  `json:"connections"`
	LastSeen        int64  `json:"last_seen"`
}

type DayBucket struct {
	Date    string                   `json:"date"`
	Nodes   map[string]*NodeRecord   `json:"nodes"`
	Targets map[string]*TargetRecord `json:"targets"`
	Clients map[string]*ClientRecord `json:"clients"`

	// rev changes on every write; segment is the gzip member encoded at segmentRev,
	// kept only for past days (see persist.go).
	rev        uint64
	segment    []byte
	segmentRev uint64
}

func newDayBucket(date string) *DayBucket {
	return &DayBucket{
		Date:    date,
		Nodes:   make(map[string]*NodeRecord),
		Targets: make(map[string]*TargetRecord),
		Clients: make(map[string]*ClientRecord),
	}
}

type persistedData struct {
	Version   int                   `json:"version"`
	Enabled   *bool                 `json:"enabled,omitempty"`
	UpdatedAt time.Time             `json:"updated_at"`
	Days      map[string]*DayBucket `json:"days"`
}

var _ adapter.LifecycleService = (*Service)(nil)

type Service struct {
	ctx            context.Context
	logger         log.ContextLogger
	trafficManager *trafficcontrol.Manager

	path             string
	flushInterval    time.Duration
	retentionDays    int
	maxTargetsPerDay int
	updateScript     string
	bypassDir        string
	configPath       string

	enabled      atomic.Bool
	enabledSince atomic.Int64 // unix nano; active conns created before this are skipped

	mu           sync.RWMutex
	days         map[string]*DayBucket
	frozenBefore string // records of days before this date are shared with readers: copy on write
	pastRev      uint64 // changes whenever any day before frozenBefore changes
	pastViews    map[string]*pastView
	flushedConns map[uuid.UUID]struct{}
	dirty        bool
	lastFlush    time.Time
	startedAt    time.Time

	flushMu  sync.Mutex
	updateMu sync.Mutex
	rulesMu  sync.Mutex
	nowFunc  func() time.Time

	flows     flowTable
	names     nameSources
	buildTags string
}

func NewService(
	ctx context.Context,
	logger log.ContextLogger,
	trafficManager *trafficcontrol.Manager,
	opts *option.TrafficStatsOptions,
) *Service {
	var cfg option.TrafficStatsOptions
	if opts != nil {
		cfg = *opts
	}
	flushInterval := time.Duration(cfg.FlushInterval)
	if flushInterval <= 0 {
		flushInterval = defaultFlushInterval
	}
	retentionDays := cfg.RetentionDays
	if retentionDays <= 0 {
		retentionDays = defaultRetentionDays
	}
	maxTargets := cfg.MaxTargetsPerDay
	if maxTargets <= 0 {
		maxTargets = defaultMaxTargetsPerDay
	}

	s := &Service{
		ctx:              ctx,
		logger:           logger,
		trafficManager:   trafficManager,
		path:             cfg.Path,
		flushInterval:    flushInterval,
		retentionDays:    retentionDays,
		maxTargetsPerDay: maxTargets,
		updateScript:     cfg.UpdateScript,
		bypassDir:        cfg.BypassDir,
		configPath:       cfg.ConfigPath,
		days:             make(map[string]*DayBucket),
		pastViews:        make(map[string]*pastView),
		flushedConns:     make(map[uuid.UUID]struct{}),
		startedAt:        time.Now(),
		nowFunc:          time.Now,
		names:            defaultNameSources,
		buildTags:        readBuildTags(),
	}
	s.enabled.Store(cfg.Enabled)
	if cfg.Enabled {
		s.enabledSince.Store(0)
	}
	return s
}

func (s *Service) Name() string {
	return "traffic-stats"
}

func (s *Service) Start(stage adapter.StartStage, scope *adapter.Scope) error {
	switch stage {
	case adapter.StartStateInitialize:
		if s.path != "" {
			if err := s.load(); err != nil && !os.IsNotExist(err) {
				s.logger.Warn("failed to load persisted traffic stats: ", err)
			}
		}
		if s.trafficManager != nil {
			s.trafficManager.AddCloseHook(s.onConnectionClosed)
		}
	case adapter.StartStateStarted:
		stopCh := make(chan struct{})
		doneCh := make(chan struct{})
		go s.flushLoop(stopCh, doneCh)
		scope.Add(func() error {
			close(stopCh)
			<-doneCh
			s.snapshotActiveOnShutdown()
			if err := s.Flush(); err != nil {
				s.logger.Warn("failed to flush traffic stats on close: ", err)
			}
			return nil
		})
	}
	return nil
}

func (s *Service) flushLoop(stopCh <-chan struct{}, doneCh chan<- struct{}) {
	defer close(doneCh)
	ticker := time.NewTicker(s.flushInterval)
	defer ticker.Stop()
	for {
		select {
		case <-stopCh:
			return
		case <-ticker.C:
			s.dropIdleViews()
			if err := s.Flush(); err != nil {
				s.logger.Warn("periodic traffic stats flush failed: ", err)
			}
		}
	}
}

func (s *Service) Enabled() bool {
	return s.enabled.Load()
}

func (s *Service) SetEnabled(enabled bool) {
	prev := s.enabled.Swap(enabled)
	if prev == enabled {
		return
	}
	if enabled {
		s.enabledSince.Store(s.nowFunc().UnixNano())
	}
	s.mu.Lock()
	s.dirty = true
	s.mu.Unlock()
	if s.path != "" {
		_ = s.Flush()
	}
}

func (s *Service) SetRetentionDays(days int) {
	if days < 1 {
		days = 1
	}
	if days > 365 {
		days = 365
	}
	s.mu.Lock()
	s.retentionDays = days
	s.pruneRetentionLocked(s.nowFunc())
	s.dirty = true
	s.mu.Unlock()
}

func (s *Service) onConnectionClosed(meta *trafficcontrol.TrackerMetadata) {
	if meta == nil || meta.OutboundType == C.TypeDNS {
		return
	}
	s.flows.addClosed(meta)
	if !s.enabled.Load() {
		return
	}
	since := s.enabledSince.Load()
	if since > 0 && meta.CreatedAt.UnixNano() < since {
		return
	}
	up := meta.Upload.Load()
	down := meta.Download.Load()
	if up == 0 && down == 0 {
		return
	}

	now := meta.ClosedAt
	if now.IsZero() {
		now = s.nowFunc()
	}

	s.mu.Lock()
	if _, already := s.flushedConns[meta.ID]; already {
		delete(s.flushedConns, meta.ID)
		s.mu.Unlock()
		return
	}
	s.recordLocked(now, meta, up, down)
	s.dirty = true
	s.mu.Unlock()
}

func (s *Service) snapshotActiveOnShutdown() {
	if !s.enabled.Load() || s.trafficManager == nil {
		return
	}
	now := s.nowFunc()
	since := s.enabledSince.Load()
	active := s.trafficManager.Connections()
	if len(active) == 0 {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, meta := range active {
		if meta == nil || meta.OutboundType == C.TypeDNS {
			continue
		}
		if since > 0 && meta.CreatedAt.UnixNano() < since {
			continue
		}
		if _, already := s.flushedConns[meta.ID]; already {
			continue
		}
		up := meta.Upload.Load()
		down := meta.Download.Load()
		if up == 0 && down == 0 {
			continue
		}
		s.recordLocked(now, meta, up, down)
		s.flushedConns[meta.ID] = struct{}{}
		s.dirty = true
	}
}

func isProxiedOutbound(outboundType string) bool {
	return outboundType != C.TypeDirect && outboundType != C.TypeBlock && outboundType != C.TypeDNS
}

func resolveTarget(meta *trafficcontrol.TrackerMetadata) (target string, isDomain bool) {
	if d := strings.TrimSpace(meta.Metadata.Domain); d != "" {
		return strings.ToLower(strings.TrimSuffix(d, ".")), true
	}
	if fqdn := strings.TrimSpace(meta.Metadata.Destination.Fqdn); fqdn != "" {
		return strings.ToLower(strings.TrimSuffix(fqdn, ".")), true
	}
	if meta.Metadata.Destination.Addr.IsValid() {
		return meta.Metadata.Destination.Addr.Unmap().String(), false
	}
	return "", false
}

func resolveClientIP(meta *trafficcontrol.TrackerMetadata) string {
	if meta.Metadata.Source.Addr.IsValid() {
		return meta.Metadata.Source.Addr.Unmap().String()
	}
	return ""
}

func targetKey(target string, proxied bool) string {
	if proxied {
		return "P:" + target
	}
	return "D:" + target
}

func (s *Service) recordLocked(now time.Time, meta *trafficcontrol.TrackerMetadata, up, down int64) {
	dateKey := now.Format("2006-01-02")
	bucket := s.days[dateKey]
	if bucket == nil {
		bucket = newDayBucket(dateKey)
		s.days[dateKey] = bucket
		s.pruneRetentionLocked(now)
	}
	bucket.rev++
	if dateKey < s.frozenBefore {
		// Closed right before midnight, recorded after a reader already took lock-free
		// references to that day's records.
		bucket.detachRecords(meta)
		s.pastRev++
	}
	bucket.record(now.Unix(), meta, up, down)
	if len(bucket.Targets) > s.maxTargetsPerDay {
		s.pruneTargetsLocked(bucket)
	}
}

func outboundTag(meta *trafficcontrol.TrackerMetadata) string {
	if meta.Outbound == "" {
		return meta.OutboundType
	}
	return meta.Outbound
}

// detachRecords replaces the records that meta is about to change with private copies.
func (b *DayBucket) detachRecords(meta *trafficcontrol.TrackerMetadata) {
	if n := b.Nodes[outboundTag(meta)]; n != nil {
		cp := *n
		b.Nodes[n.Tag] = &cp
	}
	target, _ := resolveTarget(meta)
	key := targetKey(target, isProxiedOutbound(meta.OutboundType))
	if t := b.Targets[key]; t != nil {
		cp := *t
		b.Targets[key] = &cp
	}
	if c := b.Clients[resolveClientIP(meta)]; c != nil {
		cp := *c
		b.Clients[c.IP] = &cp
	}
}

func (b *DayBucket) record(ts int64, meta *trafficcontrol.TrackerMetadata, up, down int64) {
	proxied := isProxiedOutbound(meta.OutboundType)
	nodeTag := outboundTag(meta)
	node := b.Nodes[nodeTag]
	if node == nil {
		node = &NodeRecord{Tag: nodeTag, Type: meta.OutboundType, Proxied: proxied}
		b.Nodes[nodeTag] = node
	}
	node.Upload += up
	node.Download += down
	node.Connections++
	node.LastSeen = max(node.LastSeen, ts)

	if target, isDomain := resolveTarget(meta); target != "" {
		key := targetKey(target, proxied)
		record := b.Targets[key]
		if record == nil {
			record = &TargetRecord{Target: target, IsDomain: isDomain, Proxied: proxied}
			b.Targets[key] = record
		}
		record.Upload += up
		record.Download += down
		record.Connections++
		record.LastNode = nodeTag
		record.LastSeen = max(record.LastSeen, ts)
	}

	if clientIP := resolveClientIP(meta); clientIP != "" {
		client := b.Clients[clientIP]
		if client == nil {
			client = &ClientRecord{IP: clientIP}
			b.Clients[clientIP] = client
		}
		client.Upload += up
		client.Download += down
		if proxied {
			client.ProxiedUpload += up
			client.ProxiedDownload += down
		}
		client.Connections++
		client.LastSeen = max(client.LastSeen, ts)
	}
}

func (s *Service) pruneTargetsLocked(bucket *DayBucket) {
	keep := int(float64(s.maxTargetsPerDay) * 0.85)
	if keep < 100 {
		keep = 100
	}
	if len(bucket.Targets) <= keep {
		return
	}
	type item struct {
		key   string
		total int64
	}
	list := make([]item, 0, len(bucket.Targets))
	for k, v := range bucket.Targets {
		list = append(list, item{key: k, total: v.Upload + v.Download})
	}
	sort.Slice(list, func(i, j int) bool {
		return list[i].total < list[j].total
	})
	drop := len(list) - keep
	for i := 0; i < drop; i++ {
		delete(bucket.Targets, list[i].key)
	}
}

func (s *Service) pruneRetentionLocked(now time.Time) {
	if s.retentionDays <= 0 {
		return
	}
	cutoff := now.AddDate(0, 0, -(s.retentionDays - 1)).Format("2006-01-02")
	for k := range s.days {
		if k < cutoff {
			delete(s.days, k)
			s.pastRev++
		}
	}
}

func (s *Service) Reset(date string) {
	s.mu.Lock()
	if date == "" || date == "all" {
		s.days = make(map[string]*DayBucket)
	} else {
		delete(s.days, date)
	}
	s.pastRev++
	s.dirty = true
	s.mu.Unlock()
	if s.path != "" {
		_ = s.Flush()
	}
}

func (s *Service) load() error {
	f, err := os.Open(s.path)
	if err != nil {
		return err
	}
	defer f.Close()

	gz, err := gzip.NewReader(f)
	if err != nil {
		return err
	}
	defer gz.Close()

	var data persistedData
	if err := json.NewDecoder(gz).Decode(&data); err != nil {
		return err
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	if data.Days != nil {
		for k, b := range data.Days {
			if b == nil {
				continue
			}
			if b.Nodes == nil {
				b.Nodes = make(map[string]*NodeRecord)
			}
			if b.Targets == nil {
				b.Targets = make(map[string]*TargetRecord)
			}
			if b.Clients == nil {
				b.Clients = make(map[string]*ClientRecord)
			}
			b.Date = k
			s.days[k] = b
		}
		s.pruneRetentionLocked(s.nowFunc())
		s.pastRev++
	}
	if data.Enabled != nil {
		s.enabled.Store(*data.Enabled)
		if *data.Enabled {
			s.enabledSince.Store(0)
		}
	}
	s.lastFlush = data.UpdatedAt
	return nil
}
