# factory-view

Live view of the AI Factory: every run (one issue) as a graph of the orchestrator and the subagents
it starts. You see who is thinking, which tool runs, who is done, plus a timeline and an activity
feed. Finished runs can be replayed.

![factory-view](../docs/factory-view.png)

## Data flow

The agents report themselves; nothing reads into the sandboxes.

```
Sandbox (OpenShell)                          namespace ai-factory
 pi orchestrator ─┐ telemetry extension     ┌─────────────────────────────────┐
 pi subagent  …  ─┴─ POST /events ─────────▶│ :8080 ingest (fixed ClusterIP,  │
Dispatcher ── run_start / run_end ─────────▶│       internal only)            │
                                            │ /data/<run>.jsonl (volume)      │
                    browser ◀── SSE ────────│ :8081 UI + API (NodePort)       │
                                            └─────────────────────────────────┘
```

- **Telemetry extension** (`sandbox/extensions/telemetry`): one short event per agent start, turn,
  answer, tool start/end and agent end. Texts are cut short, tool output is never sent. Batched once
  a second; if the collector does not answer the batch is dropped and the run goes on.
- **Who is who**: `FACTORY_RUN_ID` (set by the dispatcher through `pi-factory --run-id`, unique per
  run), `FACTORY_AGENT` / `FACTORY_PARENT` (set by the subagent extension for each child).
- **Dispatcher**: `run_start` (issue, title, link) and `run_end` (`MR` / `QUESTION` / `FAILED`).
- **Sandbox policy**: only `node`, only `POST /events` to the collector. The agent can report, it
  cannot read other runs.

## Server

One Go binary without dependencies; the page (`web/`) is embedded and needs no libraries.

| Port | Path | Purpose |
|---|---|---|
| 8080 | `POST /events` | events as a JSON array or NDJSON, at most 1 MB per request |
| 8081 | `/` | UI |
| 8081 | `/api/runs` | run summaries |
| 8081 | `/api/runs/<run>` | all events of a run (NDJSON) |
| 8081 | `/api/stream` | live events (Server-Sent Events) |

Two ports, so a NetworkPolicy can keep the ingest internal while the UI is exposed.

| Variable | Default | |
|---|---|---|
| `DATA_DIR` | `/data` | one `<run>.jsonl` per run |
| `RETENTION_RUNS` | `200` | older runs are deleted |
| `INGEST_ADDR` / `UI_ADDR` | `:8080` / `:8081` | |

The server trims every event itself (texts to 600 characters, known fields only), so a faulty
sender cannot fill the volume with transcripts.

## UI

- Graph per run: subagents appear with a spark from the orchestrator, packets flow on active edges,
  a thinking agent glows, a running tool sends a light around the box, a finished agent ripples and
  sends its result back up. The orchestrator shows how many subagents are done.
- Finished subagents can be removed from the graph (× on the box, or "Hide finished"). Only the view
  changes, stored per browser; timeline and feed keep them.
- Timeline: one bar per agent, thinking and tool spans inside it.
- Replay: plays a finished run in about 30 seconds.

## Local

```sh
docker run --rm -p 8080:8080 -p 8081:8081 -v "$PWD":/src -w /src golang:1.25-alpine \
  sh -c 'DATA_DIR=/tmp/fv go run .'
```

A local agent run reports there with `FACTORY_VIEW_URL=http://localhost:8080`,
`FACTORY_EXTENSIONS=subagent,telemetry` and `pi-factory --run-id test-1 ...`.
