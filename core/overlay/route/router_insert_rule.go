package route

import (
	"slices"

	"github.com/sagernet/sing-box/adapter"
	C "github.com/sagernet/sing-box/constant"
)

// InsertRuleAfterSniff adds a rule that is not part of the configuration behind the first
// sniff action, or without one, behind the leading DNS hijack rules. Call it before the start.
func (r *Router) InsertRuleAfterSniff(rule adapter.Rule) {
	index := 1 + slices.IndexFunc(r.rules, func(it adapter.Rule) bool {
		return it.Action().Type() == C.RuleActionTypeSniff
	})
	if index == 0 {
		index = slices.IndexFunc(r.rules, func(it adapter.Rule) bool {
			return it.Action().Type() != C.RuleActionTypeHijackDNS
		})
		if index == -1 {
			index = len(r.rules)
		}
	}
	r.rules = slices.Insert(r.rules, index, rule)
}
