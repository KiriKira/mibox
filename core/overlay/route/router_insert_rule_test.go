package route

import (
	"slices"
	"testing"

	"github.com/sagernet/sing-box/adapter"
	R "github.com/sagernet/sing-box/route/rule"
)

type namedRule struct {
	adapter.Rule
	name   string
	action adapter.RuleAction
}

func (r namedRule) Action() adapter.RuleAction { return r.action }

func TestInsertRuleAfterSniff(t *testing.T) {
	dns := namedRule{name: "dns", action: &R.RuleActionHijackDNS{}}
	sniff := namedRule{name: "sniff", action: &R.RuleActionSniff{}}
	global := namedRule{name: "global", action: &R.RuleActionRoute{Outbound: "GLOBAL"}}
	inserted := namedRule{name: "new", action: &R.RuleActionRoute{Outbound: "DIRECT"}}
	for _, test := range []struct {
		rules []adapter.Rule
		want  []string
	}{
		{[]adapter.Rule{dns, sniff, dns, global, sniff}, []string{"dns", "sniff", "new", "dns", "global", "sniff"}},
		{[]adapter.Rule{dns, global}, []string{"dns", "new", "global"}},
		{[]adapter.Rule{dns}, []string{"dns", "new"}},
		{nil, []string{"new"}},
	} {
		router := &Router{rules: test.rules}
		router.InsertRuleAfterSniff(inserted)
		var got []string
		for _, rule := range router.rules {
			got = append(got, rule.(namedRule).name)
		}
		if !slices.Equal(got, test.want) {
			t.Errorf("got %v, want %v", got, test.want)
		}
	}
}
