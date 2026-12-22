package trafficstats

import (
	"compress/gzip"
	"context"
	"encoding/json"
	"fmt"
	"math/rand"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"

	C "github.com/sagernet/sing-box/constant"
	"github.com/sagernet/sing-box/log"
	"github.com/sagernet/sing-box/option"

	"github.com/gofrs/uuid/v5"
)

func newTestService(t testing.TB, now *time.Time) *Service {
	svc := NewService(context.Background(), log.NewNOPFactory().Logger(), nil, &option.TrafficStatsOptions{
		Enabled: true, Path: filepath.Join(t.TempDir(), "stats.json.gz"), RetentionDays: 30,
	})
	svc.nowFunc = func() time.Time { return *now }
	return svc
}

func (s *Service) closeRandom(r *rand.Rand, at time.Time) {
	outbound, kind := fmt.Sprintf("Node-%d", r.Intn(5)), C.TypeVLESS
	if r.Intn(3) == 0 {
		outbound, kind = "DIRECT", C.TypeDirect
	}
	s.onConnectionClosed(makeMeta(uuid.Must(uuid.NewV4()), fmt.Sprintf("h%d.example.com", r.Intn(400)), "",
		fmt.Sprintf("192.168.31.%d", r.Intn(8)+2), outbound, kind, int64(r.Intn(5000)+1), int64(r.Intn(90000)+1), at, at))
}

// bruteTargets merges the raw day buckets the slow, obvious way.
func bruteTargets(s *Service, cutoff string) map[string]TargetRecord {
	out := map[string]TargetRecord{}
	for date, b := range s.days {
		if date < cutoff {
			continue
		}
		for k, v := range b.Targets {
			cur, ok := out[k]
			if !ok {
				out[k] = *v
				continue
			}
			cur.merge(v)
			out[k] = cur
		}
	}
	return out
}

func TestLayeredViewMatchesBruteForce(t *testing.T) {
	r := rand.New(rand.NewSource(7))
	now := time.Date(2026, 12, 9, 15, 0, 0, 0, time.Local)
	svc := newTestService(t, &now)
	for day := 11; day >= 0; day-- {
		for i := 0; i < 300; i++ {
			svc.closeRandom(r, now.AddDate(0, 0, -day))
		}
	}
	for round := 0; round < 4; round++ {
		for _, rangeParam := range []string{"today", "7d", "30d", "all"} {
			want := bruteTargets(svc, svc.dateCutoff(rangeParam, now))
			view := svc.aggregate(rangeParam)
			for _, q := range []targetQuery{
				{scope: "all", limit: 2000},
				{scope: "proxied", limit: 17, sortBy: "down"},
				{scope: "direct", limit: 5, sortBy: "conns"},
				{scope: "all", limit: 50, search: "node-3"},
			} {
				var expected []*TargetRecord
				for _, v := range want {
					if inScope(q.scope, v.Proxied) && (strings.Contains(v.Target, q.search) || strings.Contains(strings.ToLower(v.LastNode), q.search)) {
						expected = append(expected, &v)
					}
				}
				total, got := view.topTargets(q)
				if total != len(expected) {
					t.Fatalf("%s %+v: total %d, want %d", rangeParam, q, total, len(expected))
				}
				for i := range got {
					if i > 0 && q.before(got[i], got[i-1]) {
						t.Fatalf("%s %+v: not sorted at %d", rangeParam, q, i)
					}
					if w := want[targetKey(got[i].Target, got[i].Proxied)]; !reflect.DeepEqual(w, *got[i]) {
						t.Fatalf("%s %+v: got %+v want %+v", rangeParam, q, *got[i], w)
					}
				}
				better := 0
				for _, e := range expected {
					if len(got) > 0 && q.before(e, got[len(got)-1]) {
						better++
					}
				}
				if len(got) > 0 && better != len(got)-1 {
					t.Fatalf("%s %+v: %d records beat the last one, want %d", rangeParam, q, better, len(got)-1)
				}
			}
			if n := countUnion(view.past.targets, view.current.Targets); n != len(want) {
				t.Fatalf("%s: target_count %d, want %d", rangeParam, n, len(want))
			}
			proxied := 0
			for _, v := range want {
				if v.Proxied {
					proxied++
				}
			}
			if n := view.proxiedTargets(); n != proxied {
				t.Fatalf("%s: proxied_targets %d, want %d", rangeParam, n, proxied)
			}
		}
		// Late record for a finished day must invalidate cached views; then roll midnight.
		svc.closeRandom(r, now.AddDate(0, 0, -1))
		svc.closeRandom(r, now)
		if round == 2 {
			now = now.AddDate(0, 0, 1)
		}
	}
}

// Run with -race: readers walk shared past-day records while late writes arrive.
func TestConcurrentReadsAndLateWrites(t *testing.T) {
	now := time.Date(2026, 12, 9, 0, 0, 1, 0, time.Local)
	svc := newTestService(t, &now)
	r := rand.New(rand.NewSource(1))
	for i := 0; i < 500; i++ {
		svc.closeRandom(r, now.AddDate(0, 0, -1))
	}
	var wg sync.WaitGroup
	wg.Add(3)
	go func() {
		defer wg.Done()
		for i := 0; i < 500; i++ {
			svc.closeRandom(r, now.Add(-2*time.Second))
			svc.closeRandom(r, now)
		}
	}()
	go func() {
		defer wg.Done()
		for i := 0; i < 40; i++ {
			svc.aggregate("7d").topTargets(targetQuery{scope: "all", limit: 50})
		}
	}()
	go func() {
		defer wg.Done()
		for i := 0; i < 10; i++ {
			if err := svc.Flush(); err != nil {
				t.Error(err)
			}
		}
	}()
	wg.Wait()
}

func TestFlushReusesPastSegmentsAndStaysOneDocument(t *testing.T) {
	now := time.Date(2026, 12, 9, 15, 0, 0, 0, time.Local)
	svc := newTestService(t, &now)
	r := rand.New(rand.NewSource(3))
	for day := 0; day < 5; day++ {
		for i := 0; i < 50; i++ {
			svc.closeRandom(r, now.AddDate(0, 0, -day))
		}
	}
	check := func(stage string) {
		t.Helper()
		if err := svc.Flush(); err != nil {
			t.Fatal(err)
		}
		// Read it exactly like older builds do: one gzip reader, one JSON document.
		f, err := os.Open(svc.path)
		if err != nil {
			t.Fatal(err)
		}
		defer f.Close()
		gz, err := gzip.NewReader(f)
		if err != nil {
			t.Fatal(err)
		}
		var data persistedData
		if err := json.NewDecoder(gz).Decode(&data); err != nil {
			t.Fatalf("%s: %v", stage, err)
		}
		if data.Version != persistSchemaVersion || data.Enabled == nil || !*data.Enabled || len(data.Days) != len(svc.days) {
			t.Fatalf("%s: unexpected document: version=%d days=%d", stage, data.Version, len(data.Days))
		}
		for date, want := range svc.days {
			got := data.Days[date]
			if got == nil || !reflect.DeepEqual(got.Targets, want.Targets) || !reflect.DeepEqual(got.Nodes, want.Nodes) || !reflect.DeepEqual(got.Clients, want.Clients) {
				t.Fatalf("%s: day %s differs from memory", stage, date)
			}
		}
	}
	check("first flush")
	yesterday := now.AddDate(0, 0, -1).Format("2006-01-02")
	if svc.days[yesterday].segment == nil || svc.days[now.Format("2006-01-02")].segment != nil {
		t.Fatal("expected segments for finished days only")
	}
	svc.closeRandom(r, now)
	check("reused segments")
	svc.closeRandom(r, now.AddDate(0, 0, -1))
	check("late record for a finished day")
	svc.Reset("all")
	check("empty")
}

func TestFlowCountersAreMonotonic(t *testing.T) {
	now := time.Now()
	svc := newTestService(t, &now)
	svc.SetEnabled(false) // live rates do not depend on recording
	for i := 1; i <= 3; i++ {
		svc.onConnectionClosed(makeMeta(uuid.Must(uuid.NewV4()), "a.com", "", "192.168.31.10", "HK", C.TypeVLESS, 10, 100, now, now))
		_, _, flows := svc.flowSnapshot()
		if len(flows) != 1 || flows[0].Download != int64(i*100) || flows[0].Upload != int64(i*10) || !flows[0].Proxied {
			t.Fatalf("unexpected flows: %+v", flows)
		}
	}
	epoch, _, _ := svc.flowSnapshot()
	for i := 0; i <= maxFlowPairs; i++ {
		svc.onConnectionClosed(makeMeta(uuid.Must(uuid.NewV4()), "a.com", "", fmt.Sprintf("fd00::%x", i+1), "HK", C.TypeVLESS, 1, 1, now, now))
	}
	after, _, flows := svc.flowSnapshot()
	if after == epoch || len(flows) > maxFlowPairs {
		t.Fatalf("table must stay bounded and announce the reset: epoch %d -> %d, %d pairs", epoch, after, len(flows))
	}
	if len(svc.aggregate("today").nodeList("all")) != 0 {
		t.Fatal("disabled stats must not record")
	}
}

func TestDevices(t *testing.T) {
	dir := t.TempDir()
	addr := netip.MustParseAddr
	src := nameSources{
		leases: filepath.Join(dir, "dhcp.leases"),
		hosts:  filepath.Join(dir, "odhcpd*"),
		neighbours: func() map[netip.Addr]string {
			return map[netip.Addr]string{
				addr("2001:db8::a1"): "aa:bb:cc:dd:ee:01", // SLAAC, in no lease at all
				addr("2001:db8::20"): "aa:bb:cc:dd:ee:02",
				addr("2001:db8::99"): "aa:bb:cc:dd:ee:99", // not one of ours, e.g. upstream
			}
		},
	}
	if got := src.devices(); got == nil || len(got) != 0 {
		t.Fatalf("missing files: %+v", got)
	}
	_ = os.WriteFile(src.leases, []byte("1766400000 AA:bb:cc:dd:ee:01 192.168.31.10 MacBook-Pro 01:aa\n1766400000 aa:bb:cc:dd:ee:02 192.168.31.11 * *\nduid 00:01\n"), 0o644)
	// OpenWrt 24.10 writes one file with comments, later releases one per interface.
	_ = os.WriteFile(filepath.Join(dir, "odhcpd"), []byte("# br-lan 0001 1 NAS 1766400000 20 128 2001:db8::20/128\n2001:db8::20\tNAS.lan\tNAS\n"), 0o644)
	_ = os.WriteFile(filepath.Join(dir, "odhcpd.hosts.lan"), []byte("2001:db8::20\tNAS\n2001:db8::30\tPS5\n"), 0o644)
	want := []DeviceRecord{
		{"192.168.31.10", "aa:bb:cc:dd:ee:01", "MacBook-Pro"},
		{"192.168.31.11", "aa:bb:cc:dd:ee:02", "NAS"},
		{"2001:db8::20", "aa:bb:cc:dd:ee:02", "NAS"},
		{"2001:db8::30", "", "PS5"},
		{"2001:db8::a1", "aa:bb:cc:dd:ee:01", "MacBook-Pro"},
	}
	if got := src.devices(); !reflect.DeepEqual(got, want) {
		t.Fatalf("got %+v", got)
	}
}

// Run with -race: a view handed out before the clock stepped back keeps being read while
// that same day, now "today" again, is written to.
func TestClockSteppingBackKeepsSharedRecordsIntact(t *testing.T) {
	now := time.Date(2026, 12, 10, 8, 0, 0, 0, time.Local)
	yesterday := now.AddDate(0, 0, -1)
	svc := newTestService(t, &now)
	r := rand.New(rand.NewSource(3))
	for i := 0; i < 500; i++ {
		svc.closeRandom(r, yesterday)
	}
	old := svc.aggregate("7d").past
	before := make(map[string]TargetRecord, len(old.targets))
	for k, v := range old.targets {
		before[k] = *v
	}
	now = yesterday
	svc.aggregate("7d")
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		for i := 0; i < 500; i++ {
			svc.closeRandom(r, now)
		}
	}()
	for i := 0; i < 20; i++ {
		for k, v := range old.targets {
			if *v != before[k] {
				t.Errorf("%s changed under a reader", k)
			}
		}
	}
	wg.Wait()
	want := bruteTargets(svc, "")
	total, got := svc.aggregate("7d").topTargets(targetQuery{scope: "all", limit: 2000})
	if total != len(want) {
		t.Fatalf("total %d, want %d", total, len(want))
	}
	for _, v := range got {
		if w := want[targetKey(v.Target, v.Proxied)]; !reflect.DeepEqual(w, *v) {
			t.Fatalf("got %+v want %+v", *v, w)
		}
	}
}

func TestDailyEndsWithToday(t *testing.T) {
	now := time.Date(2026, 12, 9, 23, 0, 0, 0, time.Local)
	svc := newTestService(t, &now)
	svc.closeRandom(rand.New(rand.NewSource(1)), now)
	now = now.Add(2 * time.Hour)
	for _, enabled := range []bool{true, false} {
		svc.enabled.Store(enabled)
		daily := svc.aggregate("7d").daily
		if len(daily) != 2 || daily[0].Date != "2026-12-09" || daily[0].Connections != 1 || daily[1] != (DailyPoint{Date: "2026-12-10"}) {
			t.Fatalf("enabled=%v: %+v", enabled, daily)
		}
	}
}

func TestUIHandler(t *testing.T) {
	dir := t.TempDir()
	_ = os.Mkdir(filepath.Join(dir, "assets"), 0o755)
	for name, body := range map[string]string{
		"index.html": "<!doctype html>", "assets/app-1a2b.js": "plain", "assets/app-1a2b.js.gz": "\x1f\x8bzipped", "assets/font.woff2": "font",
	} {
		_ = os.WriteFile(filepath.Join(dir, name), []byte(body), 0o644)
	}
	h := UIHandler(http.Dir(dir))
	do := func(url string, headers ...string) *httptest.ResponseRecorder {
		req := httptest.NewRequest("GET", "/", nil)
		req.URL.Path = url // http.StripPrefix leaves a relative path
		for i := 0; i < len(headers); i += 2 {
			req.Header.Set(headers[i], headers[i+1])
		}
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		return rec
	}
	index := do("")
	if index.Code != 200 || index.Header().Get("Cache-Control") != "no-cache" || index.Body.String() != "<!doctype html>" {
		t.Fatalf("index: %d %v %q", index.Code, index.Header(), index.Body)
	}
	if rec := do("", "If-None-Match", index.Header().Get("ETag")); rec.Code != http.StatusNotModified {
		t.Fatalf("index revalidation: %d", rec.Code)
	}
	js := do("assets/app-1a2b.js", "Accept-Encoding", "gzip, br")
	if js.Header().Get("Content-Encoding") != "gzip" || js.Header().Get("Content-Type") != "text/javascript; charset=utf-8" ||
		!strings.Contains(js.Header().Get("Cache-Control"), "immutable") || js.Body.String() != "\x1f\x8bzipped" {
		t.Fatalf("js: %v %q", js.Header(), js.Body)
	}
	if plain := do("assets/app-1a2b.js"); plain.Header().Get("Content-Encoding") != "" || plain.Body.String() != "plain" {
		t.Fatalf("plain js: %v %q", plain.Header(), plain.Body)
	}
	for _, missing := range []string{"assets/none.js", "../../etc/passwd"} {
		if rec := do(missing); rec.Code != http.StatusNotFound || strings.Contains(rec.Header().Get("Cache-Control"), "immutable") {
			t.Fatalf("%s: %d %v", missing, rec.Code, rec.Header())
		}
	}
}
