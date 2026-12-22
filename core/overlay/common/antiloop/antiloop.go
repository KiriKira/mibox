// Package antiloop keeps connections to the user's own proxy servers off the proxy.
//
// A phone that runs its own client at home dials the same servers this router uses. The
// domain rules only recognize that while the domain is visible, which it is not on most
// proxy ports, so the tunnel would be carried through another tunnel. This package knows
// the servers by address instead: it resolves them with the router's own resolver, as the
// router does to reach them, and follows their addresses while the core runs.
package antiloop

import (
	"context"
	"net/netip"
	"reflect"
	"slices"
	"strings"
	"sync/atomic"
	"time"

	"github.com/sagernet/sing-box/adapter"
	"github.com/sagernet/sing-box/common/dialer"
	C "github.com/sagernet/sing-box/constant"
	"github.com/sagernet/sing-box/log"
	"github.com/sagernet/sing-box/option"
	R "github.com/sagernet/sing-box/route/rule"
	"github.com/sagernet/sing/service"

	"golang.org/x/net/publicsuffix"
)

const (
	ruleName = "anti-double-tunnel"

	refreshInterval = 10 * time.Minute
	// An address stays known for this long after its domain stopped resolving to it: clients
	// cache answers, and connections to a server that is being replaced go on for a while.
	gracePeriod = 30 * time.Minute
	// First delay while a server has never been resolved, e.g. before the WAN is up. Doubles.
	retryInterval = 5 * time.Second
	lookupWorkers = 8
	lookupTimeout = 15 * time.Second
	// Domains taken from the user's own DIRECT rules, on top of the proxy servers.
	maxDirectDomains = 64
)

// target is one domain to follow. Only the refresh loop touches its addresses.
type target struct {
	domain    string
	names     []string
	direct    bool // from a DIRECT rule, not a proxy server
	resolver  *option.DomainResolveOptions
	addresses map[netip.Addr]time.Time // when each was last in an answer
}

// server is what an address stands for. Immutable once published.
type server struct {
	names  []string // domains and TLS server names seen on it
	sites  []string // their registrable domains
	direct bool     // only known from DIRECT rules
}

type Service struct {
	ctx     context.Context
	logger  log.ContextLogger
	action  adapter.RuleAction
	static  map[netip.Addr][]string
	targets []*target
	table   atomic.Pointer[map[netip.Addr]*server]

	lookup func(ctx context.Context, target *target) ([]netip.Addr, error)
	usable func(address netip.Addr) bool
	now    func() time.Time
}

// New returns nil when there is nothing to do: no proxy server, or no direct outbound.
func New(ctx context.Context, logger log.ContextLogger, options option.Options) *Service {
	directTag := directOutbound(options.Outbounds)
	if directTag == "" {
		return nil
	}
	s := &Service{
		ctx:    ctx,
		logger: logger,
		action: &R.RuleActionRoute{Outbound: directTag},
		static: make(map[netip.Addr][]string),
		now:    time.Now,
	}
	s.lookup, s.usable = s.lookupDNS, s.usableAddress
	targets := make(map[string]*target)
	for _, outbound := range options.Outbounds {
		s.addServer(targets, outbound.Options)
	}
	if len(s.static) == 0 && len(s.targets) == 0 {
		return nil
	}
	if options.Route != nil {
		s.addDirectDomains(targets, options.Route.Rules, directTag)
	}
	s.publish()
	return s
}

func directOutbound(outbounds []option.Outbound) (tag string) {
	for _, outbound := range outbounds {
		if outbound.Type != C.TypeDirect || outbound.Tag == "" {
			continue
		}
		if outbound.Tag == "DIRECT" {
			return outbound.Tag
		}
		if tag == "" {
			tag = outbound.Tag
		}
	}
	return
}

// addServer ignores groups, direct and block outbounds: they have no server.
func (s *Service) addServer(targets map[string]*target, options any) {
	wrapper, isServer := options.(option.ServerOptionsWrapper)
	if !isServer {
		return
	}
	host := normalize(wrapper.TakeServerOptions().Server)
	if host == "" {
		return
	}
	var serverName string
	if wrapper, isTLS := options.(option.OutboundTLSOptionsWrapper); isTLS {
		if tls := wrapper.TakeOutboundTLSOptions(); tls != nil && tls.Enabled {
			serverName = normalize(tls.ServerName)
			if _, err := netip.ParseAddr(serverName); err == nil {
				serverName = ""
			}
		}
	}
	if address, err := netip.ParseAddr(strings.Trim(host, "[]")); err == nil {
		address = address.Unmap().WithZone("")
		s.static[address] = appendName(s.static[address], serverName)
		return
	}
	known, loaded := targets[host]
	if !loaded {
		known = &target{domain: host, names: []string{host}, addresses: make(map[netip.Addr]time.Time)}
		if wrapper, isDialer := options.(option.DialerOptionsWrapper); isDialer {
			known.resolver = wrapper.TakeDialerOptions().DomainResolver
		}
		targets[host] = known
		s.targets = append(s.targets, known)
	}
	known.names = appendName(known.names, serverName)
}

// addDirectDomains follows what the user lists in vpn_bypass.conf and the like: VPN
// gateways, and servers of clients this router does not use itself.
func (s *Service) addDirectDomains(targets map[string]*target, rules []option.Rule, directTag string) {
	count := 0
	for _, rule := range rules {
		options := rule.DefaultOptions
		if rule.Type != C.RuleTypeDefault || options.Action != C.RuleActionTypeRoute || options.RouteOptions.Outbound != directTag {
			continue
		}
		// Only rules that depend on the domain and nothing else.
		conditions := options.RawDefaultRule
		conditions.Domain, conditions.DomainSuffix, conditions.DomainKeyword, conditions.DomainRegex = nil, nil, nil, nil
		if !reflect.ValueOf(conditions).IsZero() {
			continue
		}
		for _, domain := range options.Domain {
			domain = normalize(domain)
			if _, known := targets[domain]; known || !strings.Contains(domain, ".") {
				continue
			}
			if count == maxDirectDomains {
				s.logger.Warn("more than ", maxDirectDomains, " DIRECT domains, following the addresses of the first ones only")
				return
			}
			count++
			targets[domain] = &target{domain: domain, names: []string{domain}, direct: true, addresses: make(map[netip.Addr]time.Time)}
			s.targets = append(s.targets, targets[domain])
		}
	}
}

func normalize(host string) string {
	return strings.ToLower(strings.TrimSuffix(strings.TrimSpace(host), "."))
}

func appendName(names []string, name string) []string {
	if name == "" || slices.Contains(names, name) {
		return names
	}
	return append(names, name)
}

func (s *Service) Name() string {
	return ruleName
}

func (s *Service) Start(stage adapter.StartStage, scope *adapter.Scope) error {
	if stage != adapter.StartStateStarted || len(s.targets) == 0 {
		return nil
	}
	ctx, done := scope.Context(), make(chan struct{})
	go func() {
		defer close(done)
		s.run(ctx)
	}()
	scope.Add(func() error { // the scope cancels its context first
		<-done
		return nil
	})
	return nil
}

func (s *Service) run(ctx context.Context) {
	retry := retryInterval
	for {
		wait := refreshInterval
		if s.refresh(ctx) > 0 {
			wait = min(retry, refreshInterval)
			retry = wait * 2
		} else {
			retry = retryInterval
		}
		timer := time.NewTimer(wait)
		select {
		case <-ctx.Done():
			timer.Stop()
			return
		case <-timer.C:
		}
	}
}

// refresh resolves every domain once and returns how many have never been resolved.
func (s *Service) refresh(ctx context.Context) (unresolved int) {
	type answer struct {
		target    *target
		addresses []netip.Addr
	}
	queue, answers := make(chan *target), make(chan answer)
	for range min(lookupWorkers, len(s.targets)) {
		go func() {
			for target := range queue {
				lookupContext, cancel := context.WithTimeout(ctx, lookupTimeout)
				addresses, err := s.lookup(lookupContext, target)
				cancel()
				if err != nil {
					addresses = nil
				}
				answers <- answer{target, addresses}
			}
		}()
	}
	go func() {
		defer close(queue)
		for _, target := range s.targets {
			queue <- target
		}
	}()
	// Every target gives exactly one answer, also after a cancel, so no goroutine is left behind.
	for range s.targets {
		answer := <-answers
		if s.update(answer.target, answer.addresses) {
			s.publish() // now: one dead domain must not hold up the others
		}
		if len(answer.target.addresses) == 0 {
			unresolved++
		}
	}
	return
}

// update keeps what is known when a lookup failed, for however long that lasts.
func (s *Service) update(target *target, addresses []netip.Addr) (changed bool) {
	now, answered := s.now(), false
	for _, address := range addresses {
		address = address.Unmap().WithZone("")
		if !s.usable(address) {
			continue
		}
		_, known := target.addresses[address]
		target.addresses[address] = now
		changed, answered = changed || !known, true
	}
	if !answered {
		return false
	}
	for address, seen := range target.addresses {
		if now.Sub(seen) > gracePeriod {
			delete(target.addresses, address)
			changed = true
		}
	}
	return
}

func (s *Service) publish() {
	table := make(map[netip.Addr]*server)
	add := func(address netip.Addr, names []string, direct bool) {
		known, loaded := table[address]
		if !loaded {
			known = &server{direct: direct}
			table[address] = known
		}
		known.direct = known.direct && direct
		for _, name := range names {
			known.names = appendName(known.names, name)
			known.sites = appendName(known.sites, site(name))
		}
	}
	for address, names := range s.static {
		add(address, names, false)
	}
	for _, target := range s.targets {
		for address := range target.addresses {
			add(address, target.names, target.direct)
		}
	}
	s.table.Store(&table)
}

// site returns the registrable domain, so that a.example.com and b.example.com are one
// site but a.workers.dev and b.workers.dev are not.
func site(name string) string {
	result, err := publicsuffix.EffectiveTLDPlusOne(name)
	if err != nil {
		return ""
	}
	return result
}

func (s *Service) lookupDNS(ctx context.Context, target *target) ([]netip.Addr, error) {
	options, err := dialer.NewDNSQueryOptions(s.ctx, target.resolver, false)
	if err != nil {
		return nil, err
	}
	// Both families, whichever the router prefers for itself: the client may use the other.
	options.Strategy, options.LookupStrategy = C.DomainStrategyPreferIPv4, C.DomainStrategyAsIS
	options.DisableOptimisticCache = true
	options.DisableReverseMapping = true
	return service.FromContext[adapter.DNSRouter](s.ctx).Lookup(log.ContextWithOverrideLevel(ctx, log.LevelDebug), target.domain, options)
}

// usableAddress refuses what a poisoned or blocked answer consists of, and FakeIP.
func (s *Service) usableAddress(address netip.Addr) bool {
	if !address.IsGlobalUnicast() || address.IsPrivate() {
		return false
	}
	fakeIP := service.FromContext[adapter.DNSTransportManager](s.ctx).FakeIP()
	return fakeIP == nil || !fakeIP.Store().Contains(address)
}
