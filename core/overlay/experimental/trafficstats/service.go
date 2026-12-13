package trafficstats

import (
	"compress/gzip"
	"context"
	"encoding/json"
	"os"
	"path/filepath"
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
	flushedConns map[uuid.UUID]struct{}
	dirty        bool
	lastFlush    time.Time
	startedAt    time.Time

	updateMu sync.Mutex
	rulesMu  sync.Mutex
	nowFunc  func() time.Time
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
		flushedConns:     make(map[uuid.UUID]struct{}),
		startedAt:        time.Now(),
		nowFunc:          time.Now,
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
	if meta == nil || !s.enabled.Load() {
		return
	}
	if meta.OutboundType == C.TypeDNS {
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

	ts := now.Unix()
	proxied := isProxiedOutbound(meta.OutboundType)

	// 1. Per-Node
	nodeTag := meta.Outbound
	if nodeTag == "" {
		nodeTag = meta.OutboundType
	}
	nr := bucket.Nodes[nodeTag]
	if nr == nil {
		nr = &NodeRecord{
			Tag:     nodeTag,
			Type:    meta.OutboundType,
			Proxied: proxied,
		}
		bucket.Nodes[nodeTag] = nr
	}
	nr.Upload += up
	nr.Download += down
	nr.Connections++
	if ts > nr.LastSeen {
		nr.LastSeen = ts
	}

	// 2. Per-Target (Domain or IP)
	if target, isDomain := resolveTarget(meta); target != "" {
		tk := targetKey(target, proxied)
		tr := bucket.Targets[tk]
		if tr == nil {
			tr = &TargetRecord{
				Target:   target,
				IsDomain: isDomain,
				Proxied:  proxied,
			}
			bucket.Targets[tk] = tr
		}
		tr.Upload += up
		tr.Download += down
		tr.Connections++
		tr.LastNode = nodeTag
		if ts > tr.LastSeen {
			tr.LastSeen = ts
		}
		if len(bucket.Targets) > s.maxTargetsPerDay {
			s.pruneTargetsLocked(bucket)
		}
	}

	// 3. Per-Client LAN IP
	if clientIP := resolveClientIP(meta); clientIP != "" {
		cr := bucket.Clients[clientIP]
		if cr == nil {
			cr = &ClientRecord{IP: clientIP}
			bucket.Clients[clientIP] = cr
		}
		cr.Upload += up
		cr.Download += down
		if proxied {
			cr.ProxiedUpload += up
			cr.ProxiedDownload += down
		}
		cr.Connections++
		if ts > cr.LastSeen {
			cr.LastSeen = ts
		}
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

func (s *Service) Flush() error {
	if s.path == "" {
		return nil
	}
	s.mu.Lock()
	if !s.dirty {
		s.mu.Unlock()
		return nil
	}
	enabledVal := s.enabled.Load()
	now := s.nowFunc()
	s.pruneRetentionLocked(now)

	// Deep copy snapshot to serialize outside lock
	snap := persistedData{
		Version:   persistSchemaVersion,
		Enabled:   &enabledVal,
		UpdatedAt: now,
		Days:      make(map[string]*DayBucket, len(s.days)),
	}
	for dk, b := range s.days {
		cb := newDayBucket(dk)
		for k, v := range b.Nodes {
			cp := *v
			cb.Nodes[k] = &cp
		}
		for k, v := range b.Targets {
			cp := *v
			cb.Targets[k] = &cp
		}
		for k, v := range b.Clients {
			cp := *v
			cb.Clients[k] = &cp
		}
		snap.Days[dk] = cb
	}
	s.dirty = false
	s.lastFlush = now
	s.mu.Unlock()

	dir := filepath.Dir(s.path)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		s.markDirty()
		return err
	}
	tmp, err := os.CreateTemp(dir, ".traffic_stats-*.tmp")
	if err != nil {
		s.markDirty()
		return err
	}
	tmpPath := tmp.Name()
	gz := gzip.NewWriter(tmp)
	encErr := json.NewEncoder(gz).Encode(&snap)
	closeGzErr := gz.Close()
	syncErr := tmp.Sync()
	closeErr := tmp.Close()
	if encErr != nil || closeGzErr != nil || syncErr != nil || closeErr != nil {
		_ = os.Remove(tmpPath)
		s.markDirty()
		if encErr != nil {
			return encErr
		}
		if closeGzErr != nil {
			return closeGzErr
		}
		if syncErr != nil {
			return syncErr
		}
		return closeErr
	}
	if err := os.Rename(tmpPath, s.path); err != nil {
		_ = os.Remove(tmpPath)
		s.markDirty()
		return err
	}
	return nil
}

func (s *Service) markDirty() {
	s.mu.Lock()
	s.dirty = true
	s.mu.Unlock()
}

// Query helpers

func (s *Service) dateCutoff(rangeParam string, now time.Time) string {
	switch rangeParam {
	case "today", "1d", "":
		return now.Format("2006-01-02")
	case "7d":
		return now.AddDate(0, 0, -6).Format("2006-01-02")
	case "30d":
		return now.AddDate(0, 0, -29).Format("2006-01-02")
	case "all":
		return ""
	default:
		return now.Format("2006-01-02")
	}
}

type aggregatedView struct {
	nodes   map[string]*NodeRecord
	targets map[string]*TargetRecord
	clients map[string]*ClientRecord
	daily   []DailyPoint
}

type DailyPoint struct {
	Date            string `json:"date"`
	Upload          int64  `json:"upload"`
	Download        int64  `json:"download"`
	ProxiedUpload   int64  `json:"proxied_upload"`
	ProxiedDownload int64  `json:"proxied_download"`
	DirectUpload    int64  `json:"direct_upload"`
	DirectDownload  int64  `json:"direct_download"`
	Connections     int64  `json:"connections"`
}

func (s *Service) aggregate(rangeParam string) *aggregatedView {
	now := s.nowFunc()
	cutoff := s.dateCutoff(rangeParam, now)
	todayKey := now.Format("2006-01-02")

	view := &aggregatedView{
		nodes:   make(map[string]*NodeRecord),
		targets: make(map[string]*TargetRecord),
		clients: make(map[string]*ClientRecord),
	}
	dailyMap := make(map[string]*DailyPoint)

	s.mu.RLock()
	for dk, b := range s.days {
		if cutoff != "" && dk < cutoff {
			continue
		}
		dp := dailyMap[dk]
		if dp == nil {
			dp = &DailyPoint{Date: dk}
			dailyMap[dk] = dp
		}
		for k, v := range b.Nodes {
			dp.Upload += v.Upload
			dp.Download += v.Download
			dp.Connections += v.Connections
			if v.Proxied {
				dp.ProxiedUpload += v.Upload
				dp.ProxiedDownload += v.Download
			} else {
				dp.DirectUpload += v.Upload
				dp.DirectDownload += v.Download
			}
			cur := view.nodes[k]
			if cur == nil {
				cp := *v
				view.nodes[k] = &cp
			} else {
				cur.Upload += v.Upload
				cur.Download += v.Download
				cur.Connections += v.Connections
				if v.LastSeen > cur.LastSeen {
					cur.LastSeen = v.LastSeen
				}
			}
		}
		for k, v := range b.Targets {
			cur := view.targets[k]
			if cur == nil {
				cp := *v
				view.targets[k] = &cp
			} else {
				cur.Upload += v.Upload
				cur.Download += v.Download
				cur.Connections += v.Connections
				if v.LastSeen >= cur.LastSeen {
					cur.LastSeen = v.LastSeen
					cur.LastNode = v.LastNode
				}
			}
		}
		for k, v := range b.Clients {
			cur := view.clients[k]
			if cur == nil {
				cp := *v
				view.clients[k] = &cp
			} else {
				cur.Upload += v.Upload
				cur.Download += v.Download
				cur.ProxiedUpload += v.ProxiedUpload
				cur.ProxiedDownload += v.ProxiedDownload
				cur.Connections += v.Connections
				if v.LastSeen > cur.LastSeen {
					cur.LastSeen = v.LastSeen
				}
			}
		}
	}
	s.mu.RUnlock()

	// Overlay live in-flight connections when enabled
	if s.enabled.Load() && s.trafficManager != nil {
		since := s.enabledSince.Load()
		ts := now.Unix()
		for _, meta := range s.trafficManager.Connections() {
			if meta == nil || meta.OutboundType == C.TypeDNS {
				continue
			}
			if since > 0 && meta.CreatedAt.UnixNano() < since {
				continue
			}
			up := meta.Upload.Load()
			down := meta.Download.Load()
			if up == 0 && down == 0 {
				continue
			}
			proxied := isProxiedOutbound(meta.OutboundType)
			dp := dailyMap[todayKey]
			if dp == nil {
				dp = &DailyPoint{Date: todayKey}
				dailyMap[todayKey] = dp
			}
			dp.Upload += up
			dp.Download += down
			dp.Connections++
			if proxied {
				dp.ProxiedUpload += up
				dp.ProxiedDownload += down
			} else {
				dp.DirectUpload += up
				dp.DirectDownload += down
			}

			nodeTag := meta.Outbound
			if nodeTag == "" {
				nodeTag = meta.OutboundType
			}
			nr := view.nodes[nodeTag]
			if nr == nil {
				nr = &NodeRecord{Tag: nodeTag, Type: meta.OutboundType, Proxied: proxied}
				view.nodes[nodeTag] = nr
			}
			nr.Upload += up
			nr.Download += down
			nr.Connections++
			nr.LastSeen = ts

			if target, isDomain := resolveTarget(meta); target != "" {
				tk := targetKey(target, proxied)
				tr := view.targets[tk]
				if tr == nil {
					tr = &TargetRecord{Target: target, IsDomain: isDomain, Proxied: proxied}
					view.targets[tk] = tr
				}
				tr.Upload += up
				tr.Download += down
				tr.Connections++
				tr.LastNode = nodeTag
				tr.LastSeen = ts
			}

			if clientIP := resolveClientIP(meta); clientIP != "" {
				cr := view.clients[clientIP]
				if cr == nil {
					cr = &ClientRecord{IP: clientIP}
					view.clients[clientIP] = cr
				}
				cr.Upload += up
				cr.Download += down
				if proxied {
					cr.ProxiedUpload += up
					cr.ProxiedDownload += down
				}
				cr.Connections++
				cr.LastSeen = ts
			}
		}
	}

	view.daily = make([]DailyPoint, 0, len(dailyMap))
	for _, dp := range dailyMap {
		view.daily = append(view.daily, *dp)
	}
	sort.Slice(view.daily, func(i, j int) bool {
		return view.daily[i].Date < view.daily[j].Date
	})
	return view
}
