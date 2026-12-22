package trafficstats

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"testing"
	"time"

	C "github.com/sagernet/sing-box/constant"
	"github.com/sagernet/sing-box/log"
	"github.com/sagernet/sing-box/option"
)

func benchService(b testing.TB, days, targets int) *Service {
	now := time.Date(2026, 12, 9, 15, 0, 0, 0, time.Local)
	svc := NewService(context.Background(), log.NewNOPFactory().Logger(), nil, &option.TrafficStatsOptions{
		Enabled: true, Path: filepath.Join(b.TempDir(), "s.gz"), RetentionDays: 30, MaxTargetsPerDay: 3000,
	})
	svc.nowFunc = func() time.Time { return now }
	for d := 0; d < days; d++ {
		key := now.AddDate(0, 0, -d).Format("2006-01-02")
		bk := newDayBucket(key)
		for i := 0; i < 20; i++ {
			tag := fmt.Sprintf("🇭🇰 香港 %02d", i)
			bk.Nodes[tag] = &NodeRecord{Tag: tag, Type: C.TypeVLESS, Proxied: true, Upload: 1e6, Download: 1e8, Connections: 100, LastSeen: now.Unix()}
			ip := fmt.Sprintf("192.168.31.%d", i+10)
			bk.Clients[ip] = &ClientRecord{IP: ip, Upload: 1e6, Download: 1e8, Connections: 5, LastSeen: now.Unix()}
		}
		for i := 0; i < targets; i++ {
			// 60% recurring domains, 40% unique per day
			name := fmt.Sprintf("host-%d.cdn.example.com", i)
			if i%5 >= 3 {
				name = fmt.Sprintf("d%d-%d.edge.example.net", d, i)
			}
			bk.Targets["P:"+name] = &TargetRecord{Target: name, IsDomain: true, Proxied: true, Upload: int64(i * 997 % 100000), Download: int64(i * 7919 % 10000000), Connections: 3, LastNode: "🇭🇰 香港 01", LastSeen: now.Unix()}
		}
		svc.days[key] = bk
	}
	return svc
}

func get(b *testing.B, h http.Handler, url string) {
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest("GET", url, nil))
	if rec.Code != 200 {
		b.Fatal(rec.Code, rec.Body.String())
	}
}

func BenchmarkStatsPage30d(b *testing.B) {
	svc := benchService(b, 30, 3000)
	h := svc.StatsRouter()
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		get(b, h, "/summary?range=30d")
		get(b, h, "/nodes?range=30d")
		get(b, h, "/targets?range=30d&limit=300")
		get(b, h, "/clients?range=30d")
	}
}

func BenchmarkFlush30d(b *testing.B) {
	svc := benchService(b, 30, 3000)
	b.ReportAllocs()
	for i := 0; i < b.N; i++ {
		svc.markDirty()
		if err := svc.Flush(); err != nil {
			b.Fatal(err)
		}
	}
}

func BenchmarkSystemStatus(b *testing.B) {
	svc := benchService(b, 1, 10)
	h := svc.SystemRouter(nil, nil)
	b.ReportAllocs()
	for i := 0; i < b.N; i++ {
		get(b, h, "/status")
	}
}
