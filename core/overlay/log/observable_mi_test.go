package log

import (
	"context"
	"io"
	"testing"
	"time"
)

func newObservable(t testing.TB) ObservableFactory {
	factory := NewDefaultFactory(context.Background(), Formatter{BaseTime: time.Now(), DisableColors: true}, io.Discard, "", nil, true)
	factory.SetLevel(LevelWarn)
	if err := factory.Start(); err != nil {
		t.Fatal(err)
	}
	return factory
}

type countingStringer struct{ calls int }

func (c *countingStringer) String() string { c.calls++; return "rule" }

func TestLogOnlyRendersForAnAudience(t *testing.T) {
	factory := newObservable(t)
	logger, probe := factory.NewLogger("router"), &countingStringer{}
	logger.Debug("match ", probe)
	if probe.calls != 0 {
		t.Fatal("rendered a debug entry nobody reads")
	}
	subscription, _, err := factory.Subscribe()
	if err != nil {
		t.Fatal(err)
	}
	// Watching from the dashboard still shows every level, whatever the configured one.
	logger.Debug("match ", probe)
	select {
	case entry := <-subscription:
		if entry.Level != LevelDebug || probe.calls != 1 {
			t.Fatalf("unexpected entry %+v (rendered %d times)", entry, probe.calls)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("subscriber got nothing")
	}
	factory.UnSubscribe(subscription)
	logger.Debug("match ", probe)
	if probe.calls != 1 {
		t.Fatal("kept rendering after the last subscriber left")
	}

	// Leaving twice must not make the next viewer invisible.
	factory.UnSubscribe(subscription)
	subscription, _, err = factory.Subscribe()
	if err != nil {
		t.Fatal(err)
	}
	defer factory.UnSubscribe(subscription)
	logger.Debug("match ", probe)
	select {
	case <-subscription:
	case <-time.After(5 * time.Second):
		t.Fatal("subscriber got nothing after an earlier one left twice")
	}
}

func BenchmarkDebugWithoutSubscribers(b *testing.B) {
	logger := newObservable(b).NewLogger("router")
	ctx := ContextWithNewID(context.Background())
	b.ReportAllocs()
	for i := 0; i < b.N; i++ {
		logger.DebugContext(ctx, "match[", 12, "] ", "rule_set=[ai youtube netflix media games proxy]", " => ", "route(PROXY)")
	}
}
