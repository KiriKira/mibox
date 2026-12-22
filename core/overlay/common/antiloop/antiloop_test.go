package antiloop

import (
	"context"
	"errors"
	"fmt"
	"net/netip"
	"sync"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"github.com/sagernet/sing-box/adapter"
	C "github.com/sagernet/sing-box/constant"
	"github.com/sagernet/sing-box/log"
	"github.com/sagernet/sing-box/option"
	R "github.com/sagernet/sing-box/route/rule"
	M "github.com/sagernet/sing/common/metadata"
)

func node(server, serverName string) option.Outbound {
	options := &option.TrojanOutboundOptions{ServerOptions: option.ServerOptions{Server: server, ServerPort: 443}}
	if serverName != "" {
		options.TLS = &option.OutboundTLSOptions{Enabled: true, ServerName: serverName}
	}
	return option.Outbound{Type: C.TypeTrojan, Tag: server, Options: options}
}

func outbounds(nodes ...option.Outbound) option.Options {
	return option.Options{Outbounds: append([]option.Outbound{
		{Type: C.TypeSelector, Tag: "GLOBAL", Options: &option.SelectorOutboundOptions{}},
		{Type: C.TypeURLTest, Tag: "auto", Options: &option.URLTestOutboundOptions{}},
		{Type: C.TypeDirect, Tag: "other", Options: &option.DirectOutboundOptions{}},
		{Type: C.TypeDirect, Tag: "DIRECT", Options: &option.DirectOutboundOptions{}},
		{Type: C.TypeBlock, Tag: "REJECT", Options: &option.StubOptions{}},
	}, nodes...)}
}

// resolver is a DNS server in memory.
type resolver struct {
	access  sync.Mutex
	records map[string][]string
}

func (r *resolver) set(domain string, addresses ...string) {
	r.access.Lock()
	defer r.access.Unlock()
	r.records[domain] = addresses
}

func newService(t *testing.T, options option.Options) (*Service, *resolver) {
	t.Helper()
	s := New(context.Background(), log.NewNOPFactory().Logger(), options)
	if s == nil {
		t.Fatal("no service")
	}
	dns := &resolver{records: make(map[string][]string)}
	s.lookup = func(ctx context.Context, target *target) (addresses []netip.Addr, err error) {
		dns.access.Lock()
		defer dns.access.Unlock()
		for _, address := range dns.records[target.domain] {
			addresses = append(addresses, netip.MustParseAddr(address))
		}
		if len(addresses) == 0 {
			return nil, errors.New("no such domain")
		}
		return
	}
	s.usable = func(address netip.Addr) bool { return address.IsGlobalUnicast() && !address.IsPrivate() }
	return s, dns
}

func connection(destination, domain string) *adapter.InboundContext {
	return &adapter.InboundContext{Destination: M.SocksaddrFromNetIP(netip.MustParseAddrPort(destination)), Domain: domain}
}

func expect(t *testing.T, s *Service, destination, domain string, want bool) {
	t.Helper()
	if got := s.Rule().Match(connection(destination, domain)); got != want {
		t.Errorf("%s with domain %q: matched %v, want %v", destination, domain, got, want)
	}
}

func TestMatch(t *testing.T) {
	s, dns := newService(t, outbounds(
		node("a.direct.airport.example", "a.direct.airport.example"),
		node("cdn.airport.example", "hidden.mysite.example"),
		node("mine.workers.dev", ""),
		node("192.0.2.77", "www.reality.example"),
		node("[2001:db8:77::1]", ""),
		node("192.0.2.78", "192.0.2.78"),
	))
	dns.set("a.direct.airport.example", "192.0.2.10", "2001:db8::10")
	dns.set("cdn.airport.example", "192.0.2.20", "0.0.0.0", "127.0.0.1", "10.0.0.1")
	dns.set("mine.workers.dev", "192.0.2.30")
	expect(t, s, "192.0.2.10:13404", "", false) // not resolved yet
	expect(t, s, "192.0.2.77:13404", "", true)  // an address needs no resolving
	if unresolved := s.refresh(t.Context()); unresolved != 0 {
		t.Fatalf("%d domains not resolved", unresolved)
	}
	action, isRoute := s.Rule().Action().(*R.RuleActionRoute)
	if !isRoute || action.Outbound != "DIRECT" {
		t.Fatalf("unexpected action %v", s.Rule().Action())
	}
	for _, test := range []struct {
		destination, domain string
		want                bool
	}{
		{"192.0.2.10:13404", "", true},
		{"[2001:db8::10]:13404", "", true},
		{"[::ffff:192.0.2.10]:13404", "", true},
		{"192.0.2.10:13404", "unrelated.example.com", true}, // e.g. a stale reverse mapping
		{"192.0.2.10:443", "", true},                        // Shadowsocks or VMess on 443
		{"192.0.2.10:443", "a.direct.airport.example", true},
		{"192.0.2.10:443", "A.Direct.Airport.Example", true},
		{"192.0.2.10:443", "b.relay.airport.example", true}, // a sibling, same registrable domain
		{"192.0.2.10:443", "www.example.com", false},
		{"[2001:db8::10]:443", "www.example.com", false},
		{"192.0.2.11:13404", "", false},

		{"192.0.2.20:443", "hidden.mysite.example", true}, // the TLS server name counts too
		{"192.0.2.20:443", "shop.example.com", false},     // another site of the same CDN
		{"192.0.2.20:80", "shop.example.com", false},
		{"192.0.2.20:8443", "shop.example.com", false},
		{"0.0.0.0:13404", "", false}, // what a blocked domain resolves to
		{"127.0.0.1:13404", "", false},
		{"10.0.0.1:13404", "", false},

		{"192.0.2.30:443", "mine.workers.dev", true},
		{"192.0.2.30:443", "someone-else.workers.dev", false}, // workers.dev is a public suffix

		{"192.0.2.77:443", "www.reality.example", true},
		{"192.0.2.77:443", "www.example.com", false},
		{"[2001:db8:77::1]:20000", "", true},
		{"192.0.2.78:443", "", true},
	} {
		expect(t, s, test.destination, test.domain, test.want)
	}

	fakeIP := connection("192.0.2.10:13404", "")
	fakeIP.FakeIP = true
	domain := &adapter.InboundContext{FakeIP: true, Destination: M.Socksaddr{Fqdn: "a.direct.airport.example", Port: 13404}}
	if s.Rule().Match(fakeIP) || s.Rule().Match(domain) {
		t.Error("a FakeIP connection matched")
	}
	if s.Rule().Match(&adapter.InboundContext{Destination: M.Socksaddr{Fqdn: "192.0.2.10.example", Port: 13404}}) {
		t.Error("a domain matched")
	}
}

func TestNothingToDo(t *testing.T) {
	logger := log.NewNOPFactory().Logger()
	if New(context.Background(), logger, outbounds()) != nil {
		t.Error("a service without any proxy server")
	}
	if New(context.Background(), logger, option.Options{Outbounds: []option.Outbound{node("a.example", "")}}) != nil {
		t.Error("a service without a direct outbound")
	}
}

func TestDirectRuleDomains(t *testing.T) {
	rule := func(change func(rule *option.DefaultRule)) option.Rule {
		result := option.Rule{Type: C.RuleTypeDefault}
		result.DefaultOptions.Action = C.RuleActionTypeRoute
		result.DefaultOptions.RouteOptions.Outbound = "DIRECT"
		change(&result.DefaultOptions)
		return result
	}
	options := outbounds(node("a.airport.example", ""))
	many := make([]string, 2*maxDirectDomains)
	for index := range many {
		many[index] = fmt.Sprintf("host%d.example.net", index)
	}
	options.Route = &option.RouteOptions{Rules: []option.Rule{
		rule(func(rule *option.DefaultRule) { rule.Domain, rule.Port = []string{"port.example.net"}, []uint16{22} }),
		rule(func(rule *option.DefaultRule) { rule.Domain, rule.Invert = []string{"invert.example.net"}, true }),
		rule(func(rule *option.DefaultRule) {
			rule.Domain, rule.RouteOptions.Outbound = []string{"proxied.example.net"}, "GLOBAL"
		}),
		rule(func(rule *option.DefaultRule) {
			rule.Domain, rule.DomainSuffix = []string{"localhost", "a.airport.example", "vpn.example.net"}, []string{"lan"}
		}),
		rule(func(rule *option.DefaultRule) { rule.Domain = many }),
	}}
	s, dns := newService(t, options)
	if len(s.targets) != 1+maxDirectDomains || s.targets[0].direct || s.targets[1].domain != "vpn.example.net" {
		t.Fatalf("%d domains, the second is %s", len(s.targets), s.targets[1].domain)
	}
	dns.set("vpn.example.net", "192.0.2.40", "192.0.2.41")
	dns.set("a.airport.example", "192.0.2.41")
	s.refresh(t.Context())
	expect(t, s, "192.0.2.40:1443", "", true)
	expect(t, s, "192.0.2.40:443", "vpn.example.net", true)
	expect(t, s, "192.0.2.40:443", "", false) // could be any site on the same address
	expect(t, s, "192.0.2.41:443", "", true)  // a proxy server as well
}

func TestRotationAndFailure(t *testing.T) {
	s, dns := newService(t, outbounds(node("a.airport.example", "")))
	now := time.Unix(0, 0)
	s.now = func() time.Time { return now }
	dns.set("a.airport.example", "192.0.2.1")
	s.refresh(t.Context())
	dns.set("a.airport.example", "192.0.2.2")
	now = now.Add(refreshInterval)
	s.refresh(t.Context())
	expect(t, s, "192.0.2.1:13404", "", true) // still inside the grace period
	expect(t, s, "192.0.2.2:13404", "", true)
	now = now.Add(gracePeriod)
	s.refresh(t.Context())
	expect(t, s, "192.0.2.1:13404", "", false)
	expect(t, s, "192.0.2.2:13404", "", true)
	dns.set("a.airport.example") // the resolver is down
	now = now.Add(10 * gracePeriod)
	if unresolved := s.refresh(t.Context()); unresolved != 0 {
		t.Errorf("a known server counts as unresolved")
	}
	expect(t, s, "192.0.2.2:13404", "", true)
}

// The loop runs in the background, tries again soon while the network is down and has
// ended when the scope is closed, even in the middle of a lookup.
func TestLifecycle(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		s, dns := newService(t, outbounds(node("a.airport.example", ""), node("dead.airport.example", "")))
		var lookups atomic.Int32
		answer := s.lookup
		s.lookup = func(ctx context.Context, target *target) ([]netip.Addr, error) {
			lookups.Add(1)
			if target.domain == "dead.airport.example" {
				<-ctx.Done()
				return nil, ctx.Err()
			}
			return answer(ctx, target)
		}
		scope := adapter.NewScope(t.Context(), log.NewNOPFactory().Logger())
		for _, stage := range adapter.ListStartStages {
			if err := s.Start(stage, scope); err != nil {
				t.Fatal(err)
			}
		}
		synctest.Wait()
		expect(t, s, "192.0.2.1:13404", "", false)
		dns.set("a.airport.example", "192.0.2.1")
		time.Sleep(lookupTimeout + retryInterval)
		synctest.Wait()
		expect(t, s, "192.0.2.1:13404", "", true) // though the other lookup still hangs
		if err := scope.Close(); err != nil {
			t.Fatal(err)
		}
		before := lookups.Load()
		time.Sleep(time.Hour)
		if lookups.Load() != before {
			t.Error("lookups go on after the close")
		}
	})
}

func TestConcurrentMatch(t *testing.T) {
	var nodes []option.Outbound
	for index := range 50 {
		nodes = append(nodes, node(fmt.Sprintf("n%d.airport.example", index), ""))
	}
	s, dns := newService(t, outbounds(nodes...))
	dns.set("n0.airport.example", "192.0.2.1")
	s.refresh(t.Context())
	stop := make(chan struct{})
	var readers sync.WaitGroup
	for range 4 {
		readers.Go(func() {
			for {
				select {
				case <-stop:
					return
				default:
					if !s.Rule().Match(connection("192.0.2.1:13404", "")) {
						t.Error("a known server was missed during a refresh")
						return
					}
				}
			}
		})
	}
	for round := range 50 {
		for index := range 50 {
			dns.set(fmt.Sprintf("n%d.airport.example", index), "192.0.2.1", fmt.Sprintf("198.51.100.%d", (round+index)%250+1))
		}
		s.refresh(t.Context())
	}
	close(stop)
	readers.Wait()
}

func BenchmarkMatchMiss(b *testing.B) {
	s := New(context.Background(), log.NewNOPFactory().Logger(), outbounds(node("192.0.2.1", "")))
	rule, metadata := s.Rule(), connection("192.0.2.2:443", "www.example.com")
	b.ReportAllocs()
	for b.Loop() {
		rule.Match(metadata)
	}
}
