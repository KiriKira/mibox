package trafficstats

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"runtime/debug"
	"sort"
	"strconv"
	"strings"
	"syscall"
	"time"
	"unicode/utf8"

	C "github.com/sagernet/sing-box/constant"

	"github.com/go-chi/chi/v5"
	"github.com/go-chi/render"
)

func (s *Service) StatsRouter() http.Handler {
	r := chi.NewRouter()
	r.Get("/config", s.handleGetConfig)
	r.Put("/config", s.handlePutConfig)
	r.Get("/summary", s.handleSummary)
	r.Get("/nodes", s.handleNodes)
	r.Get("/targets", s.handleTargets)
	r.Get("/clients", s.handleClients)
	r.Post("/reset", s.handleReset)
	r.Post("/flush", s.handleFlush)
	return r
}

func (s *Service) SystemRouter(modeGetter func() string, modeListGetter func() []string) http.Handler {
	r := chi.NewRouter()
	r.Get("/status", s.handleSystemStatus(modeGetter, modeListGetter))
	r.Post("/reload", s.handleSystemReload)
	r.Post("/update", s.handleSystemUpdate)
	r.Get("/rules", s.handleGetRules)
	r.Put("/rules", s.handlePutRules)
	r.Get("/rulesets", s.handleGetRulesets)
	return r
}

func (s *Service) handleGetConfig(w http.ResponseWriter, r *http.Request) {
	s.mu.RLock()
	retention := s.retentionDays
	lastFlush := s.lastFlush
	s.mu.RUnlock()

	render.JSON(w, r, render.M{
		"enabled":             s.Enabled(),
		"path":                s.path,
		"flush_interval_sec":  int(s.flushInterval.Seconds()),
		"retention_days":      retention,
		"max_targets_per_day": s.maxTargetsPerDay,
		"last_flush":          lastFlush,
	})
}

func (s *Service) handlePutConfig(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Enabled       *bool `json:"enabled"`
		RetentionDays *int  `json:"retention_days"`
	}
	if err := render.DecodeJSON(r.Body, &body); err != nil {
		render.Status(r, http.StatusBadRequest)
		render.JSON(w, r, render.M{"error": "invalid json"})
		return
	}
	if body.Enabled != nil {
		s.SetEnabled(*body.Enabled)
	}
	if body.RetentionDays != nil {
		s.SetRetentionDays(*body.RetentionDays)
	}
	s.handleGetConfig(w, r)
}

func (s *Service) handleSummary(w http.ResponseWriter, r *http.Request) {
	rangeParam := r.URL.Query().Get("range")
	view := s.aggregate(rangeParam)

	var totalUp, totalDown, proxiedUp, proxiedDown, directUp, directDown, totalConns int64
	for _, n := range view.nodes {
		totalUp += n.Upload
		totalDown += n.Download
		totalConns += n.Connections
		if n.Proxied {
			proxiedUp += n.Upload
			proxiedDown += n.Download
		} else {
			directUp += n.Upload
			directDown += n.Download
		}
	}
	proxiedTargets := 0
	for _, t := range view.targets {
		if t.Proxied {
			proxiedTargets++
		}
	}

	var activeConns int
	if s.trafficManager != nil {
		activeConns = s.trafficManager.ConnectionsLen()
	}

	render.JSON(w, r, render.M{
		"enabled":            s.Enabled(),
		"range":              rangeParam,
		"upload":             totalUp,
		"download":           totalDown,
		"proxied_upload":     proxiedUp,
		"proxied_download":   proxiedDown,
		"direct_upload":      directUp,
		"direct_download":    directDown,
		"connections":        totalConns,
		"active_connections": activeConns,
		"node_count":         len(view.nodes),
		"target_count":       len(view.targets),
		"proxied_targets":    proxiedTargets,
		"client_count":       len(view.clients),
		"daily":              view.daily,
	})
}

func (s *Service) handleNodes(w http.ResponseWriter, r *http.Request) {
	rangeParam := r.URL.Query().Get("range")
	scope := r.URL.Query().Get("scope") // proxied | direct | all
	view := s.aggregate(rangeParam)

	nodes := make([]*NodeRecord, 0, len(view.nodes))
	for _, n := range view.nodes {
		if scope == "proxied" && !n.Proxied {
			continue
		}
		if scope == "direct" && n.Proxied {
			continue
		}
		nodes = append(nodes, n)
	}
	sort.Slice(nodes, func(i, j int) bool {
		ti := nodes[i].Upload + nodes[i].Download
		tj := nodes[j].Upload + nodes[j].Download
		if ti != tj {
			return ti > tj
		}
		return nodes[i].Tag < nodes[j].Tag
	})
	render.JSON(w, r, render.M{
		"enabled": s.Enabled(),
		"range":   rangeParam,
		"nodes":   nodes,
	})
}

func (s *Service) handleTargets(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	rangeParam := q.Get("range")
	scope := q.Get("scope")
	if scope == "" {
		scope = "proxied"
	}
	search := strings.ToLower(strings.TrimSpace(q.Get("q")))
	sortBy := q.Get("sort")
	limit := 200
	if ls := q.Get("limit"); ls != "" {
		if v, err := strconv.Atoi(ls); err == nil && v > 0 && v <= 2000 {
			limit = v
		}
	}

	view := s.aggregate(rangeParam)
	targets := make([]*TargetRecord, 0, len(view.targets))
	for _, t := range view.targets {
		if scope == "proxied" && !t.Proxied {
			continue
		}
		if scope == "direct" && t.Proxied {
			continue
		}
		if search != "" &&
			!strings.Contains(strings.ToLower(t.Target), search) &&
			!strings.Contains(strings.ToLower(t.LastNode), search) {
			continue
		}
		targets = append(targets, t)
	}

	sort.Slice(targets, func(i, j int) bool {
		a, b := targets[i], targets[j]
		switch sortBy {
		case "up":
			if a.Upload != b.Upload {
				return a.Upload > b.Upload
			}
		case "down":
			if a.Download != b.Download {
				return a.Download > b.Download
			}
		case "conns":
			if a.Connections != b.Connections {
				return a.Connections > b.Connections
			}
		case "last_seen":
			if a.LastSeen != b.LastSeen {
				return a.LastSeen > b.LastSeen
			}
		default:
			ta, tb := a.Upload+a.Download, b.Upload+b.Download
			if ta != tb {
				return ta > tb
			}
		}
		return a.Target < b.Target
	})

	totalMatched := len(targets)
	if len(targets) > limit {
		targets = targets[:limit]
	}

	render.JSON(w, r, render.M{
		"enabled": s.Enabled(),
		"range":   rangeParam,
		"scope":   scope,
		"total":   totalMatched,
		"targets": targets,
	})
}

func (s *Service) handleClients(w http.ResponseWriter, r *http.Request) {
	rangeParam := r.URL.Query().Get("range")
	view := s.aggregate(rangeParam)

	clients := make([]*ClientRecord, 0, len(view.clients))
	for _, c := range view.clients {
		clients = append(clients, c)
	}
	sort.Slice(clients, func(i, j int) bool {
		ti := clients[i].ProxiedUpload + clients[i].ProxiedDownload
		tj := clients[j].ProxiedUpload + clients[j].ProxiedDownload
		if ti != tj {
			return ti > tj
		}
		return (clients[i].Upload + clients[i].Download) > (clients[j].Upload + clients[j].Download)
	})
	render.JSON(w, r, render.M{
		"enabled": s.Enabled(),
		"range":   rangeParam,
		"clients": clients,
	})
}

func (s *Service) handleReset(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Date string `json:"date"`
	}
	_ = render.DecodeJSON(r.Body, &body)
	s.Reset(body.Date)
	render.JSON(w, r, render.M{"ok": true})
}

func (s *Service) handleFlush(w http.ResponseWriter, r *http.Request) {
	if err := s.Flush(); err != nil {
		render.Status(r, http.StatusInternalServerError)
		render.JSON(w, r, render.M{"ok": false, "error": err.Error()})
		return
	}
	render.JSON(w, r, render.M{"ok": true})
}

func (s *Service) handleSystemStatus(modeGetter func() string, modeListGetter func() []string) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		var ms runtime.MemStats
		runtime.ReadMemStats(&ms)
		inuse := ms.StackInuse + ms.HeapInuse + ms.HeapIdle - ms.HeapReleased

		var tags string
		if info, ok := debug.ReadBuildInfo(); ok {
			for _, st := range info.Settings {
				if st.Key == "-tags" {
					tags = st.Value
					break
				}
			}
		}

		var configMtime int64
		if s.configPath != "" {
			if fi, err := os.Stat(s.configPath); err == nil {
				configMtime = fi.ModTime().Unix()
			}
		}

		var activeConns int
		if s.trafficManager != nil {
			activeConns = s.trafficManager.ConnectionsLen()
		}

		var mode string
		var modeList []string
		if modeGetter != nil {
			mode = modeGetter()
		}
		if modeListGetter != nil {
			modeList = modeListGetter()
		}

		s.mu.RLock()
		lastFlush := s.lastFlush
		s.mu.RUnlock()

		var bypassMACs, bypassIPs []string
		if s.bypassDir != "" {
			bypassMACs = readNonCommentLines(filepath.Join(s.bypassDir, "bypass.mac"))
			bypassIPs = readNonCommentLines(filepath.Join(s.bypassDir, "bypass.ip"))
		}

		updateAvail := false
		if s.updateScript != "" {
			if fi, err := os.Stat(s.updateScript); err == nil && !fi.IsDir() {
				updateAvail = true
			}
		}

		render.JSON(w, r, render.M{
			"version":            C.Version,
			"variant":            "mi-singbox",
			"go_version":         runtime.Version(),
			"arch":               runtime.GOOS + "/" + runtime.GOARCH,
			"tags":               tags,
			"uptime_seconds":     int64(time.Since(s.startedAt).Seconds()),
			"memory_inuse":       inuse,
			"memory_sys":         ms.Sys,
			"goroutines":         runtime.NumGoroutine(),
			"active_connections": activeConns,
			"mode":               mode,
			"mode_list":          modeList,
			"stats_enabled":      s.Enabled(),
			"stats_last_flush":   lastFlush,
			"config_mtime":       configMtime,
			"update_available":   updateAvail,
			"bypass_macs":        bypassMACs,
			"bypass_ips":         bypassIPs,
		})
	}
}

func readNonCommentLines(path string) []string {
	f, err := os.Open(path)
	if err != nil {
		return []string{}
	}
	defer f.Close()
	out := make([]string, 0)
	sc := bufio.NewScanner(f)
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		out = append(out, line)
	}
	return out
}

func (s *Service) handleSystemReload(w http.ResponseWriter, r *http.Request) {
	render.JSON(w, r, render.M{"ok": true, "message": "reload signal sent"})
	go func() {
		time.Sleep(150 * time.Millisecond)
		_ = syscall.Kill(os.Getpid(), syscall.SIGHUP)
	}()
}

func (s *Service) handleSystemUpdate(w http.ResponseWriter, r *http.Request) {
	if s.updateScript == "" {
		render.Status(r, http.StatusNotImplemented)
		render.JSON(w, r, render.M{"ok": false, "error": "update_script not configured"})
		return
	}
	if !s.updateMu.TryLock() {
		render.Status(r, http.StatusConflict)
		render.JSON(w, r, render.M{"ok": false, "error": "update already in progress"})
		return
	}
	defer s.updateMu.Unlock()

	start := time.Now()
	ctx, cancel := context.WithTimeout(r.Context(), 90*time.Second)
	defer cancel()

	cmd := exec.CommandContext(ctx, "/bin/sh", s.updateScript)
	out, err := cmd.CombinedOutput()
	durMs := time.Since(start).Milliseconds()

	if err != nil {
		render.Status(r, http.StatusInternalServerError)
		render.JSON(w, r, render.M{
			"ok":          false,
			"error":       err.Error(),
			"output":      string(out),
			"duration_ms": durMs,
		})
		return
	}
	render.JSON(w, r, render.M{
		"ok":          true,
		"output":      string(out),
		"duration_ms": durMs,
	})
}

const (
	maxCustomRuleLines   = 5000
	maxCustomRuleLineLen = 512
)

type ParsedRuleLine struct {
	LineNo   int    `json:"lineNo"`
	Raw      string `json:"raw"`
	Enabled  bool   `json:"enabled"`
	Type     string `json:"type"`
	Value    string `json:"value"`
	Outbound string `json:"outbound"`
}

var knownRuleTypes = map[string]struct{}{
	"RULE-SET":        {},
	"GEOSITE":         {},
	"GEOIP":           {},
	"DOMAIN":          {},
	"DOMAIN-SUFFIX":   {},
	"DOMAIN-KEYWORD":  {},
	"DOMAIN-REGEX":    {},
	"DOMAIN-WILDCARD": {},
	"WILDCARD":        {},
	"IP-CIDR":         {},
	"IP-CIDR6":        {},
	"IP":              {},
}

func parseRuleLine(lineNo int, raw string) ParsedRuleLine {
	res := ParsedRuleLine{
		LineNo: lineNo,
		Raw:    raw,
	}
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return res
	}

	commented := false
	body := trimmed
	if strings.HasPrefix(body, "#") {
		commented = true
		body = strings.TrimSpace(strings.TrimPrefix(body, "#"))
	} else {
		if idx := strings.Index(body, "#"); idx >= 0 {
			body = strings.TrimSpace(body[:idx])
		}
	}
	body = strings.TrimSpace(strings.TrimPrefix(body, "- "))
	if body == "" {
		return res
	}

	parts := strings.Split(body, ",")
	if len(parts) < 3 {
		return res
	}
	rType := strings.ToUpper(strings.TrimSpace(parts[0]))
	rVal := strings.TrimSpace(parts[1])
	rOut := strings.TrimSpace(parts[2])
	if rType == "" || rVal == "" || rOut == "" {
		return res
	}
	if commented {
		// Only mark commented lines as disabled rules if they start with a recognized rule directive.
		if _, ok := knownRuleTypes[rType]; !ok {
			return res
		}
		res.Enabled = false
	} else {
		res.Enabled = true
	}
	res.Type = rType
	res.Value = rVal
	res.Outbound = rOut
	return res
}

func parseRuleLines(lines []string) []ParsedRuleLine {
	out := make([]ParsedRuleLine, len(lines))
	for i, raw := range lines {
		out[i] = parseRuleLine(i+1, raw)
	}
	return out
}

func (s *Service) customRulesPath() string {
	if s.bypassDir == "" {
		return ""
	}
	return filepath.Join(s.bypassDir, "custom_rules.conf")
}

func (s *Service) rulesetsCatalogPath() string {
	if s.path != "" {
		return filepath.Join(filepath.Dir(s.path), "rulesets.json")
	}
	if s.bypassDir != "" {
		return filepath.Join(filepath.Dir(s.bypassDir), "data", "rulesets.json")
	}
	return filepath.Join("data", "rulesets.json")
}

func readRawLines(path string) ([]string, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		if os.IsNotExist(err) {
			return []string{}, nil
		}
		return nil, err
	}
	if len(data) == 0 {
		return []string{}, nil
	}
	text := strings.ReplaceAll(string(data), "\r\n", "\n")
	text = strings.TrimSuffix(text, "\n")
	if text == "" {
		return []string{}, nil
	}
	return strings.Split(text, "\n"), nil
}

func validateRuleLines(lines []string) error {
	if len(lines) > maxCustomRuleLines {
		return fmt.Errorf("too many lines: %d (max %d)", len(lines), maxCustomRuleLines)
	}
	for i, line := range lines {
		if !utf8.ValidString(line) {
			return fmt.Errorf("line %d: invalid UTF-8", i+1)
		}
		if len(line) > maxCustomRuleLineLen {
			return fmt.Errorf("line %d: exceeds max length %d", i+1, maxCustomRuleLineLen)
		}
		for _, r := range line {
			if (r < 0x20 && r != '\t') || r == 0x7f {
				return fmt.Errorf("line %d: contains control character 0x%02x", i+1, r)
			}
		}
	}
	return nil
}

func (s *Service) handleGetRules(w http.ResponseWriter, r *http.Request) {
	p := s.customRulesPath()
	if p == "" {
		render.Status(r, http.StatusNotImplemented)
		render.JSON(w, r, render.M{"error": "bypass_dir not configured"})
		return
	}
	s.rulesMu.Lock()
	lines, err := readRawLines(p)
	s.rulesMu.Unlock()
	if err != nil {
		render.Status(r, http.StatusInternalServerError)
		render.JSON(w, r, render.M{"error": err.Error()})
		return
	}
	render.JSON(w, r, render.M{
		"path":  p,
		"lines": lines,
		"rules": parseRuleLines(lines),
	})
}

func (s *Service) handlePutRules(w http.ResponseWriter, r *http.Request) {
	p := s.customRulesPath()
	if p == "" {
		render.Status(r, http.StatusNotImplemented)
		render.JSON(w, r, render.M{"error": "bypass_dir not configured"})
		return
	}
	var body struct {
		Lines []string `json:"lines"`
	}
	if err := render.DecodeJSON(r.Body, &body); err != nil {
		render.Status(r, http.StatusBadRequest)
		render.JSON(w, r, render.M{"error": "invalid json"})
		return
	}
	if body.Lines == nil {
		render.Status(r, http.StatusBadRequest)
		render.JSON(w, r, render.M{"error": "lines field is required"})
		return
	}
	if err := validateRuleLines(body.Lines); err != nil {
		render.Status(r, http.StatusBadRequest)
		render.JSON(w, r, render.M{"error": err.Error()})
		return
	}

	s.rulesMu.Lock()
	defer s.rulesMu.Unlock()

	if err := os.MkdirAll(s.bypassDir, 0o755); err != nil {
		render.Status(r, http.StatusInternalServerError)
		render.JSON(w, r, render.M{"error": err.Error()})
		return
	}
	tmp, err := os.CreateTemp(s.bypassDir, ".custom_rules-*.tmp")
	if err != nil {
		render.Status(r, http.StatusInternalServerError)
		render.JSON(w, r, render.M{"error": err.Error()})
		return
	}
	tmpPath := tmp.Name()
	var content string
	if len(body.Lines) > 0 {
		content = strings.Join(body.Lines, "\n") + "\n"
	}
	_, writeErr := tmp.WriteString(content)
	syncErr := tmp.Sync()
	closeErr := tmp.Close()
	if writeErr != nil || syncErr != nil || closeErr != nil {
		_ = os.Remove(tmpPath)
		err := writeErr
		if err == nil {
			err = syncErr
		}
		if err == nil {
			err = closeErr
		}
		render.Status(r, http.StatusInternalServerError)
		render.JSON(w, r, render.M{"error": err.Error()})
		return
	}
	_ = os.Chmod(tmpPath, 0o644)
	if err := os.Rename(tmpPath, p); err != nil {
		_ = os.Remove(tmpPath)
		render.Status(r, http.StatusInternalServerError)
		render.JSON(w, r, render.M{"error": err.Error()})
		return
	}

	render.JSON(w, r, render.M{
		"ok":    true,
		"path":  p,
		"lines": body.Lines,
		"rules": parseRuleLines(body.Lines),
	})
}

func (s *Service) handleGetRulesets(w http.ResponseWriter, r *http.Request) {
	p := s.rulesetsCatalogPath()
	data, err := os.ReadFile(p)
	if err != nil || len(data) == 0 || !json.Valid(data) {
		render.JSON(w, r, render.M{"sets": []any{}})
		return
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(data)
}
