package trafficstats

import (
	"container/heap"
	"sort"
	"strings"
	"time"

	C "github.com/sagernet/sing-box/constant"
)

const pastViewIdleTimeout = 5 * time.Minute

type DailyPoint struct {
	Date            string `json:"date"`
	Upload          int64  `json:"upload"`
	Download        int64  `json:"download"`
	ProxiedUpload   int64  `json:"proxied_upload"`
	ProxiedDownload int64  `json:"proxied_download"`
	DirectUpload    int64  `json:"direct_upload"`
	DirectDownload  int64  `json:"direct_download"`
	Connections     int64  `json:"connections"`
}

func (d *DailyPoint) add(proxied bool, up, down, connections int64) {
	d.Upload += up
	d.Download += down
	d.Connections += connections
	if proxied {
		d.ProxiedUpload += up
		d.ProxiedDownload += down
	} else {
		d.DirectUpload += up
		d.DirectDownload += down
	}
}

func (n *NodeRecord) merge(o *NodeRecord) {
	n.Upload += o.Upload
	n.Download += o.Download
	n.Connections += o.Connections
	n.LastSeen = max(n.LastSeen, o.LastSeen)
}

func (t *TargetRecord) merge(o *TargetRecord) {
	t.Upload += o.Upload
	t.Download += o.Download
	t.Connections += o.Connections
	if o.LastSeen >= t.LastSeen {
		t.LastSeen = o.LastSeen
		t.LastNode = o.LastNode
	}
}

func (c *ClientRecord) merge(o *ClientRecord) {
	c.Upload += o.Upload
	c.Download += o.Download
	c.ProxiedUpload += o.ProxiedUpload
	c.ProxiedDownload += o.ProxiedDownload
	c.Connections += o.Connections
	c.LastSeen = max(c.LastSeen, o.LastSeen)
}

func (s *Service) dateCutoff(rangeParam string, now time.Time) string {
	switch rangeParam {
	case "7d":
		return now.AddDate(0, 0, -6).Format("2006-01-02")
	case "30d":
		return now.AddDate(0, 0, -29).Format("2006-01-02")
	case "all":
		return ""
	default:
		return now.Format("2006-01-02")
	}
}

// pastView is the merged result of every finished day in a range. Finished days do not
// change, so it is built once and shared by all requests until pastRev moves. Records
// seen on a single day are referenced, not copied. A pastView is immutable once built.
type pastView struct {
	cutoff, today  string
	rev            uint64
	lastUsed       time.Time
	nodes          map[string]*NodeRecord
	targets        map[string]*TargetRecord
	clients        map[string]*ClientRecord
	proxiedTargets int
	daily          []DailyPoint
}

func mergeShared[R any](dst map[string]*R, owned map[string]struct{}, src map[string]*R, merge func(dst, src *R)) {
	for k, v := range src {
		cur, ok := dst[k]
		if !ok {
			dst[k] = v
			continue
		}
		if _, mine := owned[k]; !mine {
			cp := *cur
			cur = &cp
			dst[k] = cur
			owned[k] = struct{}{}
		}
		merge(cur, v)
	}
}

func (s *Service) pastViewLocked(rangeParam, cutoff, today string) *pastView {
	if v := s.pastViews[rangeParam]; v != nil && v.rev == s.pastRev && v.today == today && v.cutoff == cutoff {
		v.lastUsed = time.Now()
		return v
	}
	// Only ever forward: after the clock steps back (no RTC, first NTP sync) an older view may
	// still be read without a lock, so the records it shares must stay copy on write.
	s.frozenBefore = max(s.frozenBefore, today)
	v := &pastView{
		cutoff: cutoff, today: today, rev: s.pastRev, lastUsed: time.Now(),
		nodes:   make(map[string]*NodeRecord),
		targets: make(map[string]*TargetRecord),
		clients: make(map[string]*ClientRecord),
	}
	dates := make([]string, 0, len(s.days))
	for date := range s.days {
		if date >= cutoff && date < today {
			dates = append(dates, date)
		}
	}
	sort.Strings(dates)
	ownedNodes, ownedTargets, ownedClients := make(map[string]struct{}), make(map[string]struct{}), make(map[string]struct{})
	for _, date := range dates {
		b := s.days[date]
		point := DailyPoint{Date: date}
		for _, n := range b.Nodes {
			point.add(n.Proxied, n.Upload, n.Download, n.Connections)
		}
		v.daily = append(v.daily, point)
		mergeShared(v.nodes, ownedNodes, b.Nodes, (*NodeRecord).merge)
		mergeShared(v.targets, ownedTargets, b.Targets, (*TargetRecord).merge)
		mergeShared(v.clients, ownedClients, b.Clients, (*ClientRecord).merge)
	}
	for _, t := range v.targets {
		if t.Proxied {
			v.proxiedTargets++
		}
	}
	s.pastViews[rangeParam] = v
	return v
}

func (s *Service) dropIdleViews() {
	s.mu.Lock()
	for k, v := range s.pastViews {
		if time.Since(v.lastUsed) > pastViewIdleTimeout {
			delete(s.pastViews, k)
		}
	}
	s.mu.Unlock()
}

// aggregatedView layers today's records (including in-flight connections) over the
// shared pastView. The current maps are private to the request.
type aggregatedView struct {
	past    *pastView
	current *DayBucket
	daily   []DailyPoint
}

func (s *Service) aggregate(rangeParam string) *aggregatedView {
	now := s.nowFunc()
	switch rangeParam {
	case "7d", "30d", "all":
	default:
		rangeParam = "today"
	}
	today := now.Format("2006-01-02")
	view := &aggregatedView{}

	s.mu.Lock()
	view.past = s.pastViewLocked(rangeParam, s.dateCutoff(rangeParam, now), today)
	if bucket := s.days[today]; bucket != nil {
		view.current = copyBucket(bucket)
	} else {
		view.current = newDayBucket(today)
	}
	s.mu.Unlock()

	point := DailyPoint{Date: today}
	for _, n := range view.current.Nodes {
		point.add(n.Proxied, n.Upload, n.Download, n.Connections)
	}

	// Overlay live in-flight connections when enabled
	if s.enabled.Load() && s.trafficManager != nil {
		since := s.enabledSince.Load()
		ts := now.Unix()
		for _, meta := range s.trafficManager.Connections() {
			if meta == nil || meta.OutboundType == C.TypeDNS {
				continue
			}
			if since > 0 && meta.CreatedAt.UnixNano() < since {
				continue
			}
			up := meta.Upload.Load()
			down := meta.Download.Load()
			if up == 0 && down == 0 {
				continue
			}
			point.add(isProxiedOutbound(meta.OutboundType), up, down, 1)
			view.current.record(ts, meta, up, down)
		}
	}

	// Always ends with today, even at zero: the dashboard must not take the last day that
	// saw traffic for today, and only the router knows which date that is.
	view.daily = append(make([]DailyPoint, 0, len(view.past.daily)+1), view.past.daily...)
	view.daily = append(view.daily, point)
	return view
}

// layered visits every record of past and current, merged by key.
func layered[R any](past, current map[string]*R, merge func(dst, src *R), visit func(*R)) {
	for k, v := range current {
		if p, ok := past[k]; ok {
			cp := *p
			merge(&cp, v)
			visit(&cp)
		} else {
			visit(v)
		}
	}
	for k, v := range past {
		if _, ok := current[k]; !ok {
			visit(v)
		}
	}
}

type viewTotals struct {
	proxiedUp, proxiedDown, directUp, directDown, connections int64
}

func (v *aggregatedView) totals() (t viewTotals) {
	for i := range v.daily {
		d := &v.daily[i]
		t.proxiedUp += d.ProxiedUpload
		t.proxiedDown += d.ProxiedDownload
		t.directUp += d.DirectUpload
		t.directDown += d.DirectDownload
		t.connections += d.Connections
	}
	return
}

func countUnion[R any](past, current map[string]*R) int {
	n := len(past)
	for k := range current {
		if _, ok := past[k]; !ok {
			n++
		}
	}
	return n
}

func (v *aggregatedView) proxiedTargets() int {
	n := v.past.proxiedTargets
	for k, t := range v.current.Targets {
		if _, ok := v.past.targets[k]; !ok && t.Proxied {
			n++
		}
	}
	return n
}

func inScope(scope string, proxied bool) bool {
	return !(scope == "proxied" && !proxied || scope == "direct" && proxied)
}

func (v *aggregatedView) nodeList(scope string) []*NodeRecord {
	nodes := make([]*NodeRecord, 0, len(v.past.nodes)+len(v.current.Nodes))
	layered(v.past.nodes, v.current.Nodes, (*NodeRecord).merge, func(n *NodeRecord) {
		if inScope(scope, n.Proxied) {
			nodes = append(nodes, n)
		}
	})
	sort.Slice(nodes, func(i, j int) bool {
		ti := nodes[i].Upload + nodes[i].Download
		tj := nodes[j].Upload + nodes[j].Download
		if ti != tj {
			return ti > tj
		}
		return nodes[i].Tag < nodes[j].Tag
	})
	return nodes
}

func (v *aggregatedView) clientList() []*ClientRecord {
	clients := make([]*ClientRecord, 0, len(v.past.clients)+len(v.current.Clients))
	layered(v.past.clients, v.current.Clients, (*ClientRecord).merge, func(c *ClientRecord) {
		clients = append(clients, c)
	})
	sort.Slice(clients, func(i, j int) bool {
		a, b := clients[i], clients[j]
		if ta, tb := a.ProxiedUpload+a.ProxiedDownload, b.ProxiedUpload+b.ProxiedDownload; ta != tb {
			return ta > tb
		}
		if ta, tb := a.Upload+a.Download, b.Upload+b.Download; ta != tb {
			return ta > tb
		}
		return a.IP < b.IP
	})
	return clients
}

type targetQuery struct {
	scope, search, sortBy string
	limit                 int
}

func (q *targetQuery) before(a, b *TargetRecord) bool {
	var ka, kb int64
	switch q.sortBy {
	case "up":
		ka, kb = a.Upload, b.Upload
	case "down":
		ka, kb = a.Download, b.Download
	case "conns":
		ka, kb = a.Connections, b.Connections
	case "last_seen":
		ka, kb = a.LastSeen, b.LastSeen
	default:
		ka, kb = a.Upload+a.Download, b.Upload+b.Download
	}
	if ka != kb {
		return ka > kb
	}
	if a.Target != b.Target {
		return a.Target < b.Target
	}
	return a.Proxied && !b.Proxied
}

// targetHeap keeps the best `limit` targets with the worst one on top.
type targetHeap struct {
	query *targetQuery
	items []*TargetRecord
}

func (h *targetHeap) Len() int           { return len(h.items) }
func (h *targetHeap) Less(i, j int) bool { return h.query.before(h.items[j], h.items[i]) }
func (h *targetHeap) Swap(i, j int)      { h.items[i], h.items[j] = h.items[j], h.items[i] }
func (h *targetHeap) Push(x any)         { h.items = append(h.items, x.(*TargetRecord)) }
func (h *targetHeap) Pop() any {
	last := h.items[len(h.items)-1]
	h.items = h.items[:len(h.items)-1]
	return last
}

// topTargets selects the first q.limit targets without sorting all of them, and reports
// how many matched in total.
func (v *aggregatedView) topTargets(q targetQuery) (total int, targets []*TargetRecord) {
	h := &targetHeap{query: &q, items: make([]*TargetRecord, 0, q.limit)}
	nodeMatches := make(map[string]bool)
	layered(v.past.targets, v.current.Targets, (*TargetRecord).merge, func(t *TargetRecord) {
		if !inScope(q.scope, t.Proxied) {
			return
		}
		if q.search != "" && !strings.Contains(t.Target, q.search) { // targets are stored lowercase
			match, known := nodeMatches[t.LastNode]
			if !known {
				match = strings.Contains(strings.ToLower(t.LastNode), q.search)
				nodeMatches[t.LastNode] = match
			}
			if !match {
				return
			}
		}
		total++
		if len(h.items) < q.limit {
			heap.Push(h, t)
		} else if q.before(t, h.items[0]) {
			h.items[0] = t
			heap.Fix(h, 0)
		}
	})
	sort.Slice(h.items, func(i, j int) bool { return q.before(h.items[i], h.items[j]) })
	return total, h.items
}
