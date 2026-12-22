package trafficcontrol

import (
	"sync/atomic"
	"testing"

	"github.com/gofrs/uuid/v5"
)

type stubTracker struct{ metadata TrackerMetadata }

func (t *stubTracker) Metadata() *TrackerMetadata { return &t.metadata }
func (t *stubTracker) Close() error               { return nil }

// Totals feed the live speed readout (/traffic), so they must count every byte exactly
// once and never move backwards while closed connections rotate through the ring buffer.
func TestTotalCountsClosedConnectionsOnce(t *testing.T) {
	m := NewManager()
	var want, last int64
	for i := 0; i < closedConnectionsLimit*3; i++ {
		upload, download := new(atomic.Int64), new(atomic.Int64)
		upload.Store(10)
		download.Store(1000)
		tracker := &stubTracker{TrackerMetadata{ID: uuid.Must(uuid.NewV4()), Upload: upload, Download: download}}
		m.join(tracker)
		m.leave(tracker)
		want += 1000
		_, down := m.Total()
		if down != want {
			t.Fatalf("after %d closed connections: download total = %d, want %d", i+1, down, want)
		}
		if down < last {
			t.Fatalf("download total moved backwards: %d -> %d", last, down)
		}
		last = down
	}
	m.Clear()
	if up, down := m.Total(); down != want || up != want/100 {
		t.Fatalf("Clear() changed totals: up=%d down=%d want down=%d", up, down, want)
	}
}
