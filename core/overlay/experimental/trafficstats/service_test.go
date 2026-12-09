package trafficstats

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/sagernet/sing-box/adapter"
	"github.com/sagernet/sing-box/common/trafficcontrol"
	C "github.com/sagernet/sing-box/constant"
	"github.com/sagernet/sing-box/log"
	"github.com/sagernet/sing-box/option"
	M "github.com/sagernet/sing/common/metadata"

	"github.com/gofrs/uuid/v5"
)

func makeMeta(id uuid.UUID, domain string, dstIP string, srcIP string, outbound string, outboundType string, up, down int64, created, closed time.Time) *trafficcontrol.TrackerMetadata {
	u := new(atomic.Int64)
	u.Store(up)
	d := new(atomic.Int64)
	d.Store(down)
	dst := M.Socksaddr{Port: 443}
	if dstIP != "" {
		dst.Addr = netip.MustParseAddr(dstIP)
	}
	src := M.Socksaddr{Port: 54321}
	if srcIP != "" {
		src.Addr = netip.MustParseAddr(srcIP)
	}
	return &trafficcontrol.TrackerMetadata{
		ID: id,
		Metadata: adapter.InboundContext{
			Domain:      domain,
			Destination: dst,
			Source:      src,
		},
		CreatedAt:    created,
		ClosedAt:     closed,
		Upload:       u,
		Download:     d,
		Outbound:     outbound,
		OutboundType: outboundType,
	}
}

func TestTrafficStatsRecordPersistAndAPI(t *testing.T) {
	dir := t.TempDir()
	statsPath := filepath.Join(dir, "traffic_stats.json.gz")
	now := time.Date(2026, 12, 9, 15, 0, 0, 0, time.Local)

	svc := NewService(context.Background(), log.NewNOPFactory().Logger(), nil, &option.TrafficStatsOptions{
		Enabled:          true,
		Path:             statsPath,
		RetentionDays:    7,
		MaxTargetsPerDay: 200,
	})
	svc.nowFunc = func() time.Time { return now }

	// Record proxied domain, proxied IP, direct domain, and DNS (ignored)
	svc.onConnectionClosed(makeMeta(uuid.Must(uuid.NewV4()), "Example.COM.", "1.2.3.4", "192.168.31.10", "US-Reality", C.TypeVLESS, 1000, 5000, now.Add(-time.Minute), now))
	svc.onConnectionClosed(makeMeta(uuid.Must(uuid.NewV4()), "", "8.8.8.8", "192.168.31.10", "US-HY2", C.TypeHysteria2, 200, 800, now.Add(-time.Minute), now))
	svc.onConnectionClosed(makeMeta(uuid.Must(uuid.NewV4()), "baidu.com", "39.156.66.10", "192.168.31.20", "DIRECT", C.TypeDirect, 300, 4000, now.Add(-time.Minute), now))
	svc.onConnectionClosed(makeMeta(uuid.Must(uuid.NewV4()), "dns.google", "8.8.8.8", "192.168.31.10", "dns-out", C.TypeDNS, 50, 50, now.Add(-time.Minute), now))

	// Toggle OFF -> should NOT record
	svc.SetEnabled(false)
	svc.onConnectionClosed(makeMeta(uuid.Must(uuid.NewV4()), "ignored.com", "9.9.9.9", "192.168.31.10", "US-Reality", C.TypeVLESS, 9999, 9999, now, now))

	// Flush and reload into a new Service instance
	if err := svc.Flush(); err != nil {
		t.Fatalf("flush failed: %v", err)
	}

	svc2 := NewService(context.Background(), log.NewNOPFactory().Logger(), nil, &option.TrafficStatsOptions{
		Enabled:       true, // persisted false should override config default!
		Path:          statsPath,
		RetentionDays: 7,
	})
	svc2.nowFunc = func() time.Time { return now }
	if err := svc2.load(); err != nil {
		t.Fatalf("load failed: %v", err)
	}
	if svc2.Enabled() {
		t.Fatalf("expected persisted enabled=false to survive reload")
	}

	// Re-enable via HTTP PUT /config
	router := svc2.StatsRouter()
	req := httptest.NewRequest(http.MethodPut, "/config", strings.NewReader(`{"enabled":true}`))
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK || !svc2.Enabled() {
		t.Fatalf("expected PUT /config to enable stats, code=%d body=%s", rec.Code, rec.Body.String())
	}

	// Query /summary
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/summary?range=today", nil))
	var summary map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &summary); err != nil {
		t.Fatalf("decode summary: %v", err)
	}
	if int64(summary["proxied_upload"].(float64)) != 1200 || int64(summary["proxied_download"].(float64)) != 5800 {
		t.Fatalf("unexpected proxied totals: %+v", summary)
	}
	if int64(summary["direct_upload"].(float64)) != 300 || int64(summary["direct_download"].(float64)) != 4000 {
		t.Fatalf("unexpected direct totals: %+v", summary)
	}

	// Query /targets?scope=proxied -> should contain example.com and 8.8.8.8, NOT baidu.com or ignored.com
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/targets?range=today&scope=proxied", nil))
	var targetsResp struct {
		Total   int            `json:"total"`
		Targets []TargetRecord `json:"targets"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &targetsResp); err != nil {
		t.Fatalf("decode targets: %v", err)
	}
	if targetsResp.Total != 2 {
		t.Fatalf("expected 2 proxied targets, got %d: %+v", targetsResp.Total, targetsResp.Targets)
	}
	if targetsResp.Targets[0].Target != "example.com" || !targetsResp.Targets[0].IsDomain || targetsResp.Targets[0].LastNode != "US-Reality" {
		t.Fatalf("unexpected top target: %+v", targetsResp.Targets[0])
	}
	if targetsResp.Targets[1].Target != "8.8.8.8" || targetsResp.Targets[1].IsDomain || targetsResp.Targets[1].LastNode != "US-HY2" {
		t.Fatalf("unexpected second target: %+v", targetsResp.Targets[1])
	}

	// Query /nodes
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/nodes?range=today", nil))
	var nodesResp struct {
		Nodes []NodeRecord `json:"nodes"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &nodesResp); err != nil {
		t.Fatalf("decode nodes: %v", err)
	}
	if len(nodesResp.Nodes) != 3 || nodesResp.Nodes[0].Tag != "US-Reality" {
		t.Fatalf("unexpected nodes: %+v", nodesResp.Nodes)
	}

	// Reset
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/reset", strings.NewReader(`{}`)))
	if rec.Code != http.StatusOK {
		t.Fatalf("reset failed: %d", rec.Code)
	}
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/nodes?range=all", nil))
	_ = json.Unmarshal(rec.Body.Bytes(), &nodesResp)
	if len(nodesResp.Nodes) != 0 {
		t.Fatalf("expected 0 nodes after reset, got %d", len(nodesResp.Nodes))
	}
}
