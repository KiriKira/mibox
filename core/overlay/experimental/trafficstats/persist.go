package trafficstats

import (
	"bytes"
	"compress/gzip"
	"encoding/json"
	"os"
	"path/filepath"
	"time"
)

// The stats file is one JSON document written as a sequence of gzip members:
//
//	{"version":1,...,"days":{  |  "2026-12-01":{...}  |  ,  |  "2026-12-02":{...}  |  }}
//
// gzip readers join members transparently (RFC 1952 §2.2), so the format stays readable
// by older builds and by `zcat`. Past days never change, so their compressed member is
// kept and written verbatim; a flush only encodes and compresses today's bucket.

type gzipMembers struct {
	writer *gzip.Writer
}

func (g *gzipMembers) encode(prefix string, value any) ([]byte, error) {
	var buf bytes.Buffer
	if g.writer == nil {
		g.writer = gzip.NewWriter(&buf)
	} else {
		g.writer.Reset(&buf)
	}
	if _, err := g.writer.Write([]byte(prefix)); err != nil {
		return nil, err
	}
	if value != nil {
		if err := json.NewEncoder(g.writer).Encode(value); err != nil {
			return nil, err
		}
	}
	if err := g.writer.Close(); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

type dayToEncode struct {
	date    string
	source  *DayBucket
	copied  *DayBucket // nil when segment is reusable
	rev     uint64
	past    bool
	segment []byte
}

func copyBucket(b *DayBucket) *DayBucket {
	cb := &DayBucket{
		Date:    b.Date,
		Nodes:   make(map[string]*NodeRecord, len(b.Nodes)),
		Targets: make(map[string]*TargetRecord, len(b.Targets)),
		Clients: make(map[string]*ClientRecord, len(b.Clients)),
	}
	// One backing array per kind instead of one allocation per record.
	nodes := make([]NodeRecord, 0, len(b.Nodes))
	for k, v := range b.Nodes {
		nodes = append(nodes, *v)
		cb.Nodes[k] = &nodes[len(nodes)-1]
	}
	targets := make([]TargetRecord, 0, len(b.Targets))
	for k, v := range b.Targets {
		targets = append(targets, *v)
		cb.Targets[k] = &targets[len(targets)-1]
	}
	clients := make([]ClientRecord, 0, len(b.Clients))
	for k, v := range b.Clients {
		clients = append(clients, *v)
		cb.Clients[k] = &clients[len(clients)-1]
	}
	return cb
}

func (s *Service) Flush() error {
	if s.path == "" {
		return nil
	}
	// Serialize writers: an older snapshot must never replace a newer file.
	s.flushMu.Lock()
	defer s.flushMu.Unlock()

	s.mu.Lock()
	if !s.dirty {
		s.mu.Unlock()
		return nil
	}
	enabled := s.enabled.Load()
	now := s.nowFunc()
	today := now.Format("2006-01-02")
	s.pruneRetentionLocked(now)
	days := make([]*dayToEncode, 0, len(s.days))
	for date, b := range s.days {
		d := &dayToEncode{date: date, source: b, rev: b.rev, past: date < today}
		if b.segment != nil && b.segmentRev == b.rev {
			d.segment = b.segment
		} else {
			d.copied = copyBucket(b)
		}
		days = append(days, d)
	}
	s.dirty = false
	s.lastFlush = now
	s.mu.Unlock()

	if err := s.writeSnapshot(enabled, now, days); err != nil {
		s.markDirty()
		return err
	}

	s.mu.Lock()
	for _, d := range days {
		if d.past && d.copied != nil && s.days[d.date] == d.source && d.source.rev == d.rev {
			d.source.segment, d.source.segmentRev = d.segment, d.rev
		}
	}
	s.mu.Unlock()
	return nil
}

func (s *Service) writeSnapshot(enabled bool, now time.Time, days []*dayToEncode) (err error) {
	var members gzipMembers
	header, err := json.Marshal(struct {
		Version   int       `json:"version"`
		Enabled   bool      `json:"enabled"`
		UpdatedAt time.Time `json:"updated_at"`
	}{persistSchemaVersion, enabled, now})
	if err != nil {
		return err
	}
	comma, err := members.encode(",", nil)
	if err != nil {
		return err
	}

	dir := filepath.Dir(s.path)
	if err = os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(dir, ".traffic_stats-*.tmp")
	if err != nil {
		return err
	}
	defer func() {
		if err != nil {
			_ = tmp.Close()
			_ = os.Remove(tmp.Name())
		}
	}()

	writeMember := func(member []byte, encodeErr error) error {
		if encodeErr != nil {
			return encodeErr
		}
		_, writeErr := tmp.Write(member)
		return writeErr
	}
	if err = writeMember(members.encode(string(header[:len(header)-1])+`,"days":{`, nil)); err != nil {
		return err
	}
	for i, d := range days {
		if i > 0 {
			if err = writeMember(comma, nil); err != nil {
				return err
			}
		}
		if d.segment == nil {
			if d.segment, err = members.encode(`"`+d.date+`":`, d.copied); err != nil {
				return err
			}
		}
		if err = writeMember(d.segment, nil); err != nil {
			return err
		}
	}
	if err = writeMember(members.encode("}}\n", nil)); err != nil {
		return err
	}
	if err = tmp.Sync(); err != nil {
		return err
	}
	if err = tmp.Close(); err != nil {
		return err
	}
	return os.Rename(tmp.Name(), s.path)
}

func (s *Service) markDirty() {
	s.mu.Lock()
	s.dirty = true
	s.mu.Unlock()
}
