// factory-view: live view of the AI Factory. Agents in the sandboxes (telemetry extension) and the
// dispatcher POST small events; this server stores them per run as JSONL and streams them to
// browsers. Two listeners, so a NetworkPolicy can keep ingest internal while the UI is a NodePort:
//
//	INGEST_ADDR (:8080)  POST /events   NDJSON or a JSON array of events
//	UI_ADDR     (:8081)  GET  /         UI (embedded web/)
//	                     GET  /api/runs            run summaries, newest first
//	                     GET  /api/runs/{id}       all events of one run
//	                     GET  /api/stream          live events (Server-Sent Events)
//
// DATA_DIR (default /data) holds one <run>.jsonl per run; RETENTION_RUNS (default 200) caps how many
// are kept. No database, no dependencies.
package main

import (
	"bufio"
	"bytes"
	"embed"
	"encoding/json"
	"io"
	"io/fs"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

//go:embed web
var webFS embed.FS

var runID = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,62}$`)

// Event is what agents and the dispatcher send. Only known fields are kept, and text is cut short,
// so a misbehaving sender cannot fill the volume with transcripts.
type Event struct {
	Run    string         `json:"run"`
	Agent  string         `json:"agent"`
	Parent string         `json:"parent,omitempty"`
	TS     int64          `json:"ts"` // milliseconds since epoch
	Type   string         `json:"type"`
	Tool   string         `json:"tool,omitempty"`
	ID     string         `json:"id,omitempty"`
	Text   string         `json:"text,omitempty"`
	OK     *bool          `json:"ok,omitempty"`
	MS     int64          `json:"ms,omitempty"`
	Data   map[string]any `json:"data,omitempty"`
}

type Summary struct {
	Run      string            `json:"run"`
	Title    string            `json:"title,omitempty"`
	URL      string            `json:"url,omitempty"`
	Started  int64             `json:"started"`
	Last     int64             `json:"last"`
	Status   string            `json:"status"` // running | done | failed | question
	Result   string            `json:"result,omitempty"`
	Agents   []string          `json:"agents"`
	Events   int               `json:"events"`
	parents  map[string]string // agent -> parent
	agentSet map[string]bool
}

type Store struct {
	dir       string
	retention int
	mu        sync.Mutex
	runs      map[string]*Summary
	subs      map[chan []byte]bool
}

func clip(s string, n int) string {
	if len(s) <= n {
		return s
	}
	return s[:n] + "…"
}

func (e *Event) sanitize() bool {
	if !runID.MatchString(e.Run) || e.Agent == "" || e.Type == "" {
		return false
	}
	e.Agent, e.Parent, e.Type, e.Tool, e.ID = clip(e.Agent, 40), clip(e.Parent, 40), clip(e.Type, 30), clip(e.Tool, 40), clip(e.ID, 80)
	e.Text = clip(e.Text, 600)
	if e.TS == 0 {
		e.TS = time.Now().UnixMilli()
	}
	if len(e.Data) > 12 {
		e.Data = nil
	}
	for k, v := range e.Data {
		if s, ok := v.(string); ok {
			e.Data[k] = clip(s, 300)
		}
	}
	return true
}

func (s *Store) summary(run string) *Summary {
	sum := s.runs[run]
	if sum == nil {
		sum = &Summary{Run: run, Status: "running", parents: map[string]string{}, agentSet: map[string]bool{}}
		s.runs[run] = sum
	}
	return sum
}

// apply updates the in-memory summary; called with s.mu held.
func (s *Store) apply(e *Event) {
	sum := s.summary(e.Run)
	if sum.Started == 0 || e.TS < sum.Started {
		sum.Started = e.TS
	}
	if e.TS > sum.Last {
		sum.Last = e.TS
	}
	sum.Events++
	if !sum.agentSet[e.Agent] && e.Agent != "dispatcher" {
		sum.agentSet[e.Agent] = true
		sum.Agents = append(sum.Agents, e.Agent)
	}
	switch e.Type {
	case "run_start":
		if t, ok := e.Data["title"].(string); ok {
			sum.Title = t
		}
		if u, ok := e.Data["url"].(string); ok {
			sum.URL = u
		}
	case "run_end":
		kind, _ := e.Data["result"].(string)
		sum.Result = e.Text
		switch kind {
		case "MR":
			sum.Status = "done"
		case "QUESTION":
			sum.Status = "question"
		default:
			sum.Status = "failed"
		}
	}
}

func (s *Store) load() {
	files, _ := filepath.Glob(filepath.Join(s.dir, "*.jsonl"))
	for _, f := range files {
		fh, err := os.Open(f)
		if err != nil {
			continue
		}
		sc := bufio.NewScanner(fh)
		sc.Buffer(make([]byte, 64<<10), 1<<20)
		for sc.Scan() {
			var e Event
			if json.Unmarshal(sc.Bytes(), &e) == nil && e.sanitize() {
				s.apply(&e)
			}
		}
		fh.Close()
	}
	// A run without run_end from before a restart is not running anymore.
	for _, sum := range s.runs {
		if sum.Status == "running" && time.Since(time.UnixMilli(sum.Last)) > time.Hour {
			sum.Status = "unknown"
		}
	}
	log.Printf("loaded %d runs from %s", len(s.runs), s.dir)
}

func (s *Store) prune() {
	if len(s.runs) <= s.retention {
		return
	}
	list := make([]*Summary, 0, len(s.runs))
	for _, r := range s.runs {
		list = append(list, r)
	}
	sort.Slice(list, func(i, j int) bool { return list[i].Last < list[j].Last })
	for _, r := range list[:len(list)-s.retention] {
		os.Remove(filepath.Join(s.dir, r.Run+".jsonl"))
		delete(s.runs, r.Run)
	}
}

func (s *Store) ingest(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "POST only", http.StatusMethodNotAllowed)
		return
	}
	body, err := io.ReadAll(io.LimitReader(r.Body, 1<<20))
	if err != nil {
		http.Error(w, "read error", http.StatusBadRequest)
		return
	}
	var events []Event
	if trimmed := bytes.TrimSpace(body); len(trimmed) > 0 && trimmed[0] == '[' {
		if err := json.Unmarshal(trimmed, &events); err != nil {
			http.Error(w, "bad JSON", http.StatusBadRequest)
			return
		}
	} else {
		for _, line := range bytes.Split(body, []byte("\n")) {
			var e Event
			if len(bytes.TrimSpace(line)) > 0 && json.Unmarshal(line, &e) == nil {
				events = append(events, e)
			}
		}
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	accepted := 0
	files := map[string]*os.File{}
	for i := range events {
		e := &events[i]
		if !e.sanitize() {
			continue
		}
		line, _ := json.Marshal(e)
		f := files[e.Run]
		if f == nil {
			if f, err = os.OpenFile(filepath.Join(s.dir, e.Run+".jsonl"), os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o644); err != nil {
				log.Printf("open %s: %v", e.Run, err)
				continue
			}
			files[e.Run] = f
		}
		f.Write(append(line, '\n'))
		s.apply(e)
		for ch := range s.subs {
			select {
			case ch <- line:
			default: // slow browser: drop rather than block ingest
			}
		}
		accepted++
	}
	for _, f := range files {
		f.Close()
	}
	s.prune()
	w.Write([]byte(strconv.Itoa(accepted)))
}

func (s *Store) listRuns(w http.ResponseWriter, _ *http.Request) {
	s.mu.Lock()
	list := make([]Summary, 0, len(s.runs))
	for _, r := range s.runs {
		list = append(list, *r)
	}
	s.mu.Unlock()
	sort.Slice(list, func(i, j int) bool { return list[i].Started > list[j].Started })
	writeJSON(w, list)
}

func (s *Store) runEvents(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimPrefix(r.URL.Path, "/api/runs/")
	if !runID.MatchString(id) {
		http.NotFound(w, r)
		return
	}
	data, err := os.ReadFile(filepath.Join(s.dir, id+".jsonl"))
	if err != nil {
		http.NotFound(w, r)
		return
	}
	w.Header().Set("Content-Type", "application/x-ndjson")
	w.Write(data)
}

func (s *Store) stream(w http.ResponseWriter, r *http.Request) {
	fl, ok := w.(http.Flusher)
	if !ok {
		http.Error(w, "no streaming", http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	ch := make(chan []byte, 256)
	s.mu.Lock()
	s.subs[ch] = true
	s.mu.Unlock()
	defer func() {
		s.mu.Lock()
		delete(s.subs, ch)
		s.mu.Unlock()
	}()
	io.WriteString(w, ": connected\n\n")
	fl.Flush()
	ping := time.NewTicker(20 * time.Second)
	defer ping.Stop()
	for {
		select {
		case <-r.Context().Done():
			return
		case line := <-ch:
			w.Write([]byte("data: "))
			w.Write(line)
			w.Write([]byte("\n\n"))
			fl.Flush()
		case <-ping.C:
			io.WriteString(w, ": ping\n\n")
			fl.Flush()
		}
	}
}

func writeJSON(w http.ResponseWriter, v any) {
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(v)
}

func env(k, d string) string {
	if v := os.Getenv(k); v != "" {
		return v
	}
	return d
}

func main() {
	retention, _ := strconv.Atoi(env("RETENTION_RUNS", "200"))
	if retention < 1 {
		retention = 200
	}
	s := &Store{dir: env("DATA_DIR", "/data"), retention: retention, runs: map[string]*Summary{}, subs: map[chan []byte]bool{}}
	if err := os.MkdirAll(s.dir, 0o755); err != nil {
		log.Fatal(err)
	}
	s.load()

	health := func(w http.ResponseWriter, _ *http.Request) { w.Write([]byte("ok")) }

	ingest := http.NewServeMux()
	ingest.HandleFunc("/events", s.ingest)
	ingest.HandleFunc("/healthz", health)

	ui := http.NewServeMux()
	sub, _ := fs.Sub(webFS, "web")
	ui.Handle("/", http.FileServer(http.FS(sub)))
	ui.HandleFunc("/api/runs", s.listRuns)
	ui.HandleFunc("/api/runs/", s.runEvents)
	ui.HandleFunc("/api/stream", s.stream)
	ui.HandleFunc("/healthz", health)

	go func() {
		addr := env("INGEST_ADDR", ":8080")
		log.Printf("ingest on %s", addr)
		srv := &http.Server{Addr: addr, Handler: ingest, ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 15 * time.Second}
		log.Fatal(srv.ListenAndServe())
	}()
	addr := env("UI_ADDR", ":8081")
	log.Printf("ui on %s, data in %s, keeping %d runs", addr, s.dir, s.retention)
	srv := &http.Server{Addr: addr, Handler: ui, ReadHeaderTimeout: 5 * time.Second}
	log.Fatal(srv.ListenAndServe())
}
