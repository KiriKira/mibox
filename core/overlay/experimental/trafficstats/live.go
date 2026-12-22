package trafficstats

import (
	"bufio"
	"net/http"
	"net/netip"
	"os"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/sagernet/sing-box/common/trafficcontrol"
	C "github.com/sagernet/sing-box/constant"

	"github.com/go-chi/render"
)

const (
	defaultLeasesPath = "/tmp/dhcp.leases"
	maxFlowPairs      = 2048
)

type flowKey struct {
	client netip.Addr
	node   string
}

type flowCounter struct {
	proxied     bool
	up, down    int64
	connections int
}

// flowTable remembers bytes of closed connections per device→node pair. Together with
// the open connections it yields monotonic counters, so a dashboard derives exact live
// rates by subtracting two polls, short-lived connections included. Memory only.
type flowTable struct {
	mu     sync.Mutex
	epoch  int64
	closed map[flowKey]flowCounter
}

func flowKeyOf(meta *trafficcontrol.TrackerMetadata) flowKey {
	return flowKey{client: meta.Metadata.Source.Addr.Unmap(), node: outboundTag(meta)}
}

func (f *flowTable) addClosed(meta *trafficcontrol.TrackerMetadata) {
	up, down := meta.Upload.Load(), meta.Download.Load()
	if up == 0 && down == 0 {
		return
	}
	key := flowKeyOf(meta)
	f.mu.Lock()
	counter, known := f.closed[key]
	if f.closed == nil || (!known && len(f.closed) >= maxFlowPairs) {
		// Privacy addresses can grow the table without bound. Start over and tell
		// readers through a new epoch that the counters went back to zero.
		f.closed = make(map[flowKey]flowCounter)
		f.epoch++
		counter = flowCounter{}
	}
	counter.proxied = isProxiedOutbound(meta.OutboundType)
	counter.up += up
	counter.down += down
	f.closed[key] = counter
	f.mu.Unlock()
}

type FlowRecord struct {
	Client      string `json:"client"`
	Node        string `json:"node"`
	Proxied     bool   `json:"proxied"`
	Upload      int64  `json:"upload"`
	Download    int64  `json:"download"`
	Connections int    `json:"connections"`
}

func (s *Service) flowSnapshot() (epoch int64, active int, flows []FlowRecord) {
	// Closed counters first: a connection closing between the two reads is then missing
	// from this one poll instead of counted twice. Readers keep the higher baseline, so
	// the dip never shows up as a burst.
	s.flows.mu.Lock()
	epoch = s.startedAt.UnixMilli() + s.flows.epoch
	merged := make(map[flowKey]flowCounter, len(s.flows.closed))
	for key, counter := range s.flows.closed {
		merged[key] = counter
	}
	s.flows.mu.Unlock()

	if s.trafficManager != nil {
		for _, meta := range s.trafficManager.Connections() {
			if meta == nil || meta.OutboundType == C.TypeDNS {
				continue
			}
			active++
			key := flowKeyOf(meta)
			counter := merged[key]
			counter.proxied = isProxiedOutbound(meta.OutboundType)
			counter.up += meta.Upload.Load()
			counter.down += meta.Download.Load()
			counter.connections++
			merged[key] = counter
		}
	}

	flows = make([]FlowRecord, 0, len(merged))
	for key, counter := range merged {
		var client string
		if key.client.IsValid() {
			client = key.client.String()
		}
		flows = append(flows, FlowRecord{client, key.node, counter.proxied, counter.up, counter.down, counter.connections})
	}
	sort.Slice(flows, func(i, j int) bool {
		if flows[i].Client != flows[j].Client {
			return flows[i].Client < flows[j].Client
		}
		return flows[i].Node < flows[j].Node
	})
	return
}

func (s *Service) handleFlows(w http.ResponseWriter, r *http.Request) {
	epoch, active, flows := s.flowSnapshot()
	render.JSON(w, r, render.M{
		"epoch":              epoch,
		"time_ms":            time.Now().UnixMilli(),
		"active_connections": active,
		"flows":              flows,
	})
}

type DeviceRecord struct {
	IP   string `json:"ip"`
	MAC  string `json:"mac"`
	Name string `json:"name"`
}

// readLeases parses dnsmasq leases: "<expiry> <mac> <ip> <hostname|*> <client-id>".
func readLeases(path string) []DeviceRecord {
	devices := []DeviceRecord{}
	f, err := os.Open(path)
	if err != nil {
		return devices
	}
	defer f.Close()
	sc := bufio.NewScanner(f)
	for sc.Scan() {
		fields := strings.Fields(sc.Text())
		if len(fields) < 4 {
			continue
		}
		if _, err := netip.ParseAddr(fields[2]); err != nil {
			continue
		}
		name := fields[3]
		if name == "*" {
			name = ""
		}
		devices = append(devices, DeviceRecord{IP: fields[2], MAC: fields[1], Name: name})
	}
	return devices
}

func (s *Service) handleDevices(w http.ResponseWriter, r *http.Request) {
	render.JSON(w, r, render.M{"devices": readLeases(s.leasesPath)})
}
