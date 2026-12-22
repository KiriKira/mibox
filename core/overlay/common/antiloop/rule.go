package antiloop

import (
	"slices"

	"github.com/sagernet/sing-box/adapter"
)

var _ adapter.Rule = (*rule)(nil)

type rule struct{ *Service }

// Rule sends connections to the known servers to the direct outbound. The router must run
// it after sniffing and before the mode rules, so that it also holds in the Global mode.
func (s *Service) Rule() adapter.Rule { return rule{s} }

func (r rule) Start() error               { return nil }
func (r rule) Close() error               { return nil }
func (r rule) Type() string               { return ruleName }
func (r rule) String() string             { return ruleName }
func (r rule) Action() adapter.RuleAction { return r.action }

func (r rule) Match(metadata *adapter.InboundContext) bool {
	// A FakeIP connection names its domain, the other rules can tell.
	if metadata.FakeIP || !metadata.Destination.IsIP() {
		return false
	}
	server, known := (*r.table.Load())[metadata.Destination.Addr.Unmap().WithZone("")]
	if !known {
		return false
	}
	switch metadata.Destination.Port {
	case 80, 443, 8080, 8443:
	default:
		return true
	}
	// A CDN serves other websites from the same address and port. When the domain was
	// sniffed it decides; without one, this is a protocol that hides it.
	if metadata.Domain == "" {
		return !server.direct
	}
	domain := normalize(metadata.Domain)
	return slices.Contains(server.names, domain) || slices.Contains(server.sites, site(domain))
}
