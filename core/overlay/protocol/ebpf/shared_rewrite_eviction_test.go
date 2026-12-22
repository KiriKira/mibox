//go:build with_ebpf && linux

package ebpf

import (
	"net/netip"
	"testing"

	ECommon "github.com/CHIZI-0618/sing-ebpf"
)

func evictionAddress(base string, index int) netip.Addr {
	address := netip.MustParseAddr(base).As4()
	address[2], address[3] = byte(index>>8), byte(index)
	return netip.AddrFrom4(address)
}

func TestSharedUDPDestinationsAreEvictedLeastRecentlyUsedFirst(t *testing.T) {
	var table sharedUDPClientTable
	key := udpSessionKey{Source: netip.MustParseAddrPort("192.168.31.10:6881")}
	destination := func(index int) netip.AddrPort { return netip.AddrPortFrom(evictionAddress("45.0.0.0", index), 6881) }
	token := func(index int) netip.Addr { return evictionAddress("127.128.0.0", index) }
	bind := func(index int) []sharedUDPRedirectRelease {
		released, installed := table.setSharedBinding(key,
			ECommon.OriginalDestination{Destination: destination(index)}, token(index), &ECommon.SharedPacketRewriteFlowHandle{})
		if !installed {
			t.Fatalf("destination %d was not bound", index)
		}
		return released
	}
	for index := range sharedUDPDestinationLimit {
		if released := bind(index); len(released) != 0 {
			t.Fatalf("destination %d released %d flows below the limit", index, len(released))
		}
	}
	state, _ := table.load(key)
	if _, _, ready, loaded := table.cachedPacketState(key.Source, token(0)); !ready || !loaded { // the client sends again
		t.Fatal("the first destination is not cached")
	}
	if _, loaded := state.redirectBinding(destination(1)); !loaded { // the peer answers
		t.Fatal("the second destination is not bound")
	}

	released := bind(sharedUDPDestinationLimit)
	const batch = sharedUDPDestinationLimit / sharedUDPEvictionDivisor
	if len(released) != batch {
		t.Fatalf("released %d flows, want %d", len(released), batch)
	}
	for _, release := range released {
		if release.sharedFlow == nil {
			t.Fatal("a release without its flow would leak the kernel entry")
		}
	}
	for index := range sharedUDPDestinationLimit + 1 {
		_, _, _, loaded := table.cachedPacketState(key.Source, token(index))
		evicted := index >= 2 && index < 2+batch
		if loaded == evicted {
			t.Fatalf("destination %d: cached=%v, want %v", index, loaded, !evicted)
		}
	}
	for index := range 10 * sharedUDPDestinationLimit {
		bind(sharedUDPDestinationLimit + 1 + index)
		if len(state.bindings) > sharedUDPDestinationLimit || len(state.originals) != len(state.bindings) ||
			len(table.redirectSessions) != len(state.bindings) || len(table.redirectReferences) != len(state.bindings) {
			t.Fatalf("after %d more: %d bindings, %d originals, %d sessions, %d references", index+1,
				len(state.bindings), len(state.originals), len(table.redirectSessions), len(table.redirectReferences))
		}
	}
	remaining := len(state.bindings)
	if released := table.deleteShared(key, state); len(released) != remaining {
		t.Fatalf("closing the session released %d of %d flows", len(released), remaining)
	}
}

// Whoever answers creates aliases, so they must not push out the destinations
// the client itself talks to, and a full set must not end the session.
func TestSharedUDPReplyAliasesOnlyEvictEachOther(t *testing.T) {
	var table sharedUDPClientTable
	key := udpSessionKey{Source: netip.MustParseAddrPort("192.168.31.10:6881")}
	flow := &ECommon.SharedPacketRewriteFlowHandle{}
	client := netip.MustParseAddrPort("45.0.0.1:6881")
	table.setSharedBinding(key, ECommon.OriginalDestination{Destination: client}, netip.MustParseAddr("127.128.0.1"), flow)
	state, _ := table.load(key)
	for index := range 10 * sharedUDPReplyAliasLimit {
		peer := netip.AddrPortFrom(evictionAddress("46.0.0.0", index), 6881)
		if _, loaded := state.replyTemplate(peer, true); !loaded {
			t.Fatalf("no template for alias %d", index)
		}
		if _, installed := table.setSharedReplyBinding(key, state,
			ECommon.OriginalDestination{Destination: peer}, evictionAddress("127.129.0.0", index), flow); !installed {
			t.Fatalf("alias %d was rejected", index)
		}
		aliases := 0
		for _, binding := range state.bindings {
			if binding.replyAlias {
				aliases++
			}
		}
		if aliases > sharedUDPReplyAliasLimit || aliases != int(state.replyAliasCount) {
			t.Fatalf("alias %d: %d aliases, counted %d", index, aliases, state.replyAliasCount)
		}
	}
	if _, loaded := state.redirectBinding(client); !loaded {
		t.Fatal("aliases pushed out the client's own destination")
	}
}
