// Factory View UI. Plain JS, no build step. Data:
//   /api/runs          run summaries
//   /api/runs/{id}     NDJSON events of one run
//   /api/stream        live events (SSE)
// The view of a run is always recomputed from its event list (a few hundred events), so live mode
// and replay share one code path: replay just cuts the list at a moving clock.
"use strict";

const $ = (id) => document.getElementById(id);
const runs = new Map();        // run -> summary
const eventsByRun = new Map(); // run -> events (loaded for the selected run and all running runs)
let selected = null;
let replay = null;             // {t0, start, speed} while replaying
const nodeEls = new Map();     // agent -> element of the current graph
const seenAgents = new Set();  // agents already animated in (per selected run)
let dirty = true;

// Finished subagents can be taken out of the graph. Only the view changes; the data stays, the
// timeline and the feed keep showing them. Stored per browser.
const hiddenKey = (run) => `fv-hidden:${run}`;
const loadHidden = (run) => new Set(JSON.parse(localStorage.getItem(hiddenKey(run)) || "[]"));
let hidden = new Set();
let hideFinished = localStorage.getItem("fv-hide-finished") === "1";
function saveHidden() {
  if (hidden.size) localStorage.setItem(hiddenKey(selected), JSON.stringify([...hidden]));
  else localStorage.removeItem(hiddenKey(selected));
}

// --------------------------------------------------------------------------- helpers
const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
const fmtDur = (ms) => {
  const s = Math.max(0, Math.round(ms / 1000));
  return s >= 3600 ? `${Math.floor(s / 3600)}h ${String(Math.floor(s / 60) % 60).padStart(2, "0")}m`
    : `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};
const fmtTime = (ts) => new Date(ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
const ago = (ts) => {
  const m = Math.round((Date.now() - ts) / 60000);
  return m < 1 ? "just now" : m < 60 ? `${m} min ago` : m < 1440 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} d ago`;
};
const fmtTok = (n) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));
const STALE_MS = 10 * 60 * 1000; // a run without events for this long has lost its sandbox
const effStatus = (r) => (r.status === "running" && Date.now() - (r.last || r.started || 0) > STALE_MS ? "stale" : r.status ?? "running");
const agentHue = (name) => [...name].reduce((h, c) => (h * 31 + c.charCodeAt(0)) % 360, 7);

// --------------------------------------------------------------------------- state from events
function summarize(sum, e) {
  if (!sum.started || e.ts < sum.started) sum.started = e.ts;
  if (e.ts > (sum.last || 0)) sum.last = e.ts;
  sum.events = (sum.events || 0) + 1;
  sum.agents ??= [];
  if (e.agent !== "dispatcher" && !sum.agents.includes(e.agent)) sum.agents.push(e.agent);
  if (e.type === "run_start") { sum.title = e.data?.title; sum.url = e.data?.url; }
  if (e.type === "run_end") {
    sum.result = e.text;
    sum.status = { MR: "done", QUESTION: "question" }[e.data?.result] ?? "failed";
  }
  sum.status ??= "running";
}

function buildRun(events, until = Infinity) {
  const agents = new Map();
  let info = { title: "", url: "", issue: "", kind: "", start: null, end: null, result: null, resultText: "" };
  const get = (e) => {
    let a = agents.get(e.agent);
    if (!a) {
      a = { name: e.agent, parent: e.parent || null, start: e.ts, end: null, ok: null, state: "idle", activity: "", actKind: "",
            tools: 0, tokOut: 0, turns: 0, spans: [], thinkSpans: [], openTool: null, openThink: null, effort: "", model: "" };
      agents.set(e.agent, a);
    }
    return a;
  };
  for (const e of events) {
    if (e.ts > until) break;
    if (info.start == null || e.ts < info.start) info.start = e.ts;
    if (e.agent === "dispatcher") {
      if (e.type === "run_start") Object.assign(info, { title: e.data?.title ?? e.text, url: e.data?.url, issue: e.data?.issue, kind: e.data?.kind });
      if (e.type === "run_end") Object.assign(info, { end: e.ts, result: e.data?.result, resultText: e.text });
      continue;
    }
    const a = get(e);
    switch (e.type) {
      case "agent_start": a.start = e.ts; a.model = e.data?.model ?? ""; break;
      case "turn": a.state = "thinking"; a.turns++; a.openThink = e.ts; break;
      case "thinking": a.activity = e.text; a.actKind = "think"; break;
      case "message":
        if (a.openThink != null) { a.thinkSpans.push([a.openThink, e.ts]); a.openThink = null; }
        a.tokOut += e.data?.out ?? 0;
        if (e.text) { a.activity = e.text; a.actKind = "msg"; }
        a.state = "idle";
        break;
      case "tool_start":
        a.state = "tool"; a.tools++; a.openTool = { t0: e.ts, tool: e.tool };
        a.activity = `${e.tool}: ${e.text ?? ""}`; a.actKind = "tool";
        if (e.tool === "subagent") {
          // efforts of the subagents it is about to start, for their nodes
          for (const m of (e.text ?? "").matchAll(/([a-z0-9-]+) \((\w+)\)/g)) a.pendingEfforts = { ...(a.pendingEfforts || {}), [m[1]]: m[2] };
        }
        break;
      case "tool_end":
        if (a.openTool) { a.spans.push([a.openTool.t0, e.ts, a.openTool.tool]); a.openTool = null; }
        a.state = "idle";
        break;
      case "agent_end": a.end = e.ts; a.ok = e.ok !== false; a.state = a.ok ? "done" : "failed"; break;
    }
  }
  for (const a of agents.values()) {
    const p = a.parent && agents.get(a.parent);
    if (p?.pendingEfforts?.[a.name]) a.effort = p.pendingEfforts[a.name];
  }
  return { info, agents };
}

// --------------------------------------------------------------------------- data loading
async function loadRuns() {
  const list = await (await fetch("api/runs")).json();
  runs.clear();
  for (const r of list) runs.set(r.run, r);
  await Promise.all(list.filter((r) => effStatus(r) === "running").map((r) => loadEvents(r.run)));
  if (!selected && list.length) select((list.find((r) => effStatus(r) === "running") ?? list[0]).run);
  dirty = true;
}

async function loadEvents(run) {
  const text = await (await fetch(`api/runs/${encodeURIComponent(run)}`)).text();
  const evs = text.split("\n").filter(Boolean).map((l) => JSON.parse(l));
  evs.sort((a, b) => a.ts - b.ts);
  eventsByRun.set(run, evs);
  return evs;
}

function connect() {
  const es = new EventSource("api/stream");
  es.onopen = () => { $("live").className = "live on"; $("liveText").textContent = "Live"; };
  es.onerror = () => { $("live").className = "live off"; $("liveText").textContent = "Reconnecting …"; };
  es.onmessage = (m) => {
    const e = JSON.parse(m.data);
    let sum = runs.get(e.run);
    if (!sum) { sum = { run: e.run }; runs.set(e.run, sum); eventsByRun.set(e.run, []); }
    summarize(sum, e);
    const evs = eventsByRun.get(e.run);
    if (evs) evs.push(e);
    // a new run takes over the view unless the user is watching another live run or a replay
    if (!selected || (e.type === "run_start" && !replay && effStatus(runs.get(selected) ?? {}) !== "running")) select(e.run);
    dirty = true;
  };
}

async function select(run) {
  selected = run;
  hidden = loadHidden(run);
  replay = null;
  $("replayBtn").setAttribute("aria-pressed", "false");
  clearGraph();
  if (!eventsByRun.has(run)) await loadEvents(run);
  // agents already there when the run is opened appear without the spawn animation
  for (const e of eventsByRun.get(run) ?? []) seenAgents.add(e.agent);
  dirty = true;
}

// --------------------------------------------------------------------------- rendering
function renderRunList() {
  const list = [...runs.values()].sort((a, b) => b.started - a.started);
  $("runEmpty").hidden = list.length > 0;
  $("runList").innerHTML = list.map((r) => `
    <li><button type="button" data-run="${esc(r.run)}" aria-current="${r.run === selected}">
      <span class="t">${esc(r.title || r.run)}</span>
      <span class="m"><span class="chip ${esc(effStatus(r))}">${esc(effStatus(r) === "stale" ? "no signal" : effStatus(r))}</span>${esc(r.run)} · ${(r.agents || []).length} agents · ${ago(r.last || r.started)}</span>
    </button></li>`).join("");
}

function renderKpis() {
  let active = 0, working = 0, llm = 0;
  for (const [run, evs] of eventsByRun) {
    if (effStatus(runs.get(run) ?? {}) !== "running") continue;
    active++;
    for (const a of buildRun(evs).agents.values()) {
      if (!a.end) working++;
      if (a.state === "thinking") llm++;
    }
  }
  $("kRunning").textContent = active; $("kAgents").textContent = working; $("kLLM").textContent = llm;
}

function layout(agents, width) {
  const orch = [...agents.values()].find((a) => !a.parent) ?? [...agents.values()][0];
  const kids = [...agents.values()].filter((a) => a !== orch).sort((a, b) => a.start - b.start);
  const pos = new Map();
  if (orch) pos.set(orch.name, { x: width / 2, y: 8 });
  const cols = Math.max(1, Math.min(kids.length, Math.floor((width - 20) / 250)));
  kids.forEach((k, i) => {
    const row = Math.floor(i / cols), col = i % cols;
    const inRow = Math.min(cols, kids.length - row * cols);
    const step = width / inRow;
    pos.set(k.name, { x: step * (col + 0.5), y: 190 + row * 150 });
  });
  const rows = Math.ceil(kids.length / cols);
  return { orch, kids, pos, height: kids.length ? 190 + rows * 150 : 160 };
}

// --------------------------------------------------------------------------- graph nodes
// Nodes and edges are created once and then only updated, so CSS animations keep running.
const SVGNS = "http://www.w3.org/2000/svg";
const tweens = new Map(); // element -> {from, to, t0}

function makeNode(name, isOrch) {
  const el = document.createElement("div");
  el.className = "node";
  el.innerHTML = `
    <div class="ring" aria-hidden="true"></div>
    ${isOrch ? "" : `<button type="button" class="x" title="Remove from view" aria-label="Remove ${esc(name)} from view">×</button>`}
    <div class="nh"><i class="dot"></i><span class="nm"></span><span class="ef"></span></div>
    ${isOrch ? `<div class="prog" hidden><svg viewBox="0 0 36 36"><circle class="bg" cx="18" cy="18" r="15"/><circle class="fg" cx="18" cy="18" r="15" pathLength="100"/></svg><span></span></div>` : ""}
    <div class="act"><span></span></div>
    <div class="st"><span class="dur"></span><span class="turns"></span><span class="tools"></span><span class="tok"></span></div>`;
  el.querySelector(".nm").textContent = name;
  return el;
}

function setText(el, text) {
  if (el.textContent !== text) el.textContent = text;
}

function tweenNumber(el, to) {
  const cur = tweens.get(el);
  if (cur && cur.to === to) return;
  const from = cur ? cur.value ?? cur.to : to;
  tweens.set(el, { from, to, t0: performance.now(), value: from });
}
function runTweens(now) {
  for (const [el, t] of tweens) {
    const k = Math.min(1, (now - t.t0) / 700);
    t.value = Math.round(t.from + (t.to - t.from) * (1 - (1 - k) ** 3));
    setText(el, `${fmtTok(t.value)} tok`);
  }
}

function updateNode(el, a, now, isOrch, kids) {
  const cls = `node st-${a.state}${isOrch ? " orch" : ""}`;
  if (el.dataset.cls !== cls) {
    if (el.dataset.cls && (a.state === "done" || a.state === "failed")) {
      el.classList.add("burst");
      setTimeout(() => el.classList.remove("burst"), 1300);
    }
    el.className = cls + (el.classList.contains("burst") ? " burst" : "");
    el.dataset.cls = cls;
    el.querySelector(".dot").className = `dot st-${a.state}`;
  }
  setText(el.querySelector(".ef"), a.effort || (isOrch ? a.model : ""));

  let act = a.activity || (a.state === "thinking" ? "thinking …" : "starting …");
  const waiting = a.state === "tool" && a.openTool?.tool === "subagent";
  if (waiting) act = "waiting for subagents";
  const actEl = el.querySelector(".act");
  if (actEl.dataset.v !== act) {
    actEl.dataset.v = act;
    const span = document.createElement("span");
    span.textContent = act;
    span.className = a.actKind === "think" && !waiting ? "think enter" : "enter";
    actEl.replaceChildren(span);
  }

  setText(el.querySelector(".dur"), `⏱ ${fmtDur((a.end ?? now) - a.start)}`);
  setText(el.querySelector(".turns"), `${a.turns} turns`);
  setText(el.querySelector(".tools"), `${a.tools} tools`);
  tweenNumber(el.querySelector(".tok"), a.tokOut);

  if (isOrch) {
    const prog = el.querySelector(".prog");
    prog.hidden = kids.length === 0;
    if (kids.length) {
      const done = kids.filter((k) => k.end).length;
      prog.querySelector(".fg").style.strokeDasharray = `${(done / kids.length) * 100} 100`;
      setText(prog.querySelector("span"), `${done}/${kids.length} subagents done`);
    }
  }
}

function edgePath(p, c, orchH) {
  const x1 = p.x, y1 = p.y + orchH, x2 = c.x, y2 = c.y, my = (y1 + y2) / 2;
  return `M${x1},${y1} C${x1},${my} ${x2},${my} ${x2},${y2}`;
}

const edgeEls = new Map(); // child -> {path, packets}

function packet(id, i, reverse, color) {
  const c = document.createElementNS(SVGNS, "circle");
  c.setAttribute("r", reverse ? "6" : "3.5");
  c.setAttribute("class", reverse ? "pkt ret" : "pkt");
  if (color) c.style.fill = color;
  const m = document.createElementNS(SVGNS, "animateMotion");
  m.setAttribute("dur", reverse ? "1s" : "2.4s");
  m.setAttribute("begin", reverse ? "indefinite" : `${(-i * 0.8).toFixed(1)}s`);
  m.setAttribute("repeatCount", reverse ? "1" : "indefinite");
  m.setAttribute("fill", reverse ? "freeze" : "remove");
  m.setAttribute("rotate", "auto");
  if (reverse) { m.setAttribute("keyPoints", "1;0"); m.setAttribute("keyTimes", "0;1"); m.setAttribute("calcMode", "linear"); }
  const mp = document.createElementNS(SVGNS, "mpath");
  mp.setAttribute("href", `#${id}`);
  m.appendChild(mp);
  c.appendChild(m);
  return c;
}

function updateEdge(k, d, now) {
  const svg = $("edges");
  let e = edgeEls.get(k.name);
  const id = `edge-${k.name}`;
  if (!e) {
    const path = document.createElementNS(SVGNS, "path");
    path.id = id;
    path.setAttribute("class", "edge");
    const group = document.createElementNS(SVGNS, "g");
    svg.prepend(path);
    svg.appendChild(group);
    e = { path, group, state: "" };
    edgeEls.set(k.name, e);
    if (!seenAgents.has(k.name)) {
      // a fresh subagent: draw the edge in, then a bright spark runs down to it
      path.classList.add("draw");
      const s = packet(id, 0, false);
      s.setAttribute("r", "6");
      s.setAttribute("class", "pkt spawn");
      const m = s.firstChild;
      m.setAttribute("repeatCount", "1"); m.setAttribute("dur", "0.9s"); m.setAttribute("begin", "indefinite"); m.setAttribute("fill", "freeze");
      group.appendChild(s);
      requestAnimationFrame(() => m.beginElement?.());
      setTimeout(() => s.remove(), 950);
      seenAgents.add(k.name);
    }
  }
  if (e.path.getAttribute("d") !== d) e.path.setAttribute("d", d);
  const state = k.end ? (k.ok ? "done" : "failed") : "active";
  if (e.state !== state) {
    e.path.setAttribute("class", `edge ${state}${e.path.classList.contains("draw") ? " draw" : ""}`);
    e.group.querySelectorAll(".pkt:not(.spawn)").forEach((p) => p.remove());
    if (state === "active") {
      for (let i = 0; i < 3; i++) e.group.appendChild(packet(id, i, false));
    } else if (e.state === "active" || replay || now - k.end < 5000) {
      // result flows back up to the orchestrator
      const r = packet(id, 0, true, state === "done" ? "var(--ok)" : "var(--crit)");
      e.group.appendChild(r);
      requestAnimationFrame(() => r.firstChild.beginElement?.());
      setTimeout(() => r.remove(), 1100);
    }
    e.state = state;
  }
}

function clearGraph() {
  nodeEls.clear(); edgeEls.clear(); seenAgents.clear(); tweens.clear();
  $("nodes").innerHTML = ""; $("edges").innerHTML = "";
}

// --------------------------------------------------------------------------- run view
function renderRun() {
  const evs = eventsByRun.get(selected);
  const has = !!(selected && evs);
  for (const id of ["runHead", "graphPanel", "timelinePanel", "feedPanel"]) $(id).hidden = !has;
  $("noRun").hidden = has;
  if (!has) return;

  const sum = runs.get(selected) ?? {};
  const live = effStatus(sum);
  const clock = replay ? replay.start + (performance.now() - replay.t0) * replay.speed
    : live === "running" ? Date.now() : (sum.last ?? Date.now());
  const { info, agents } = buildRun(evs, replay ? clock : Infinity);
  const status = replay ? (info.result ? ({ MR: "done", QUESTION: "question" }[info.result] ?? "failed") : "running") : live;
  const runStart = info.start ?? sum.started ?? clock;
  const runEnd = info.end ?? clock;

  // header
  $("rhRef").innerHTML = `${esc(selected)}${info.issue ? ` · <a href="${esc(info.url)}" target="_blank" rel="noopener">${esc(info.issue)}</a>` : ""}${info.kind ? ` · ${esc(info.kind)}` : ""}`;
  setText($("rhTitle"), info.title || sum.title || selected);
  $("rhStatus").className = `chip ${status}`;
  setText($("rhStatus"), replay ? `replay · ${status}` : status === "stale" ? "no signal" : status);
  setText($("rhClock"), fmtDur(runEnd - runStart));
  $("rhResult").hidden = !info.result;
  setText($("rhResult"), info.result ? `RESULT: ${info.result} ${info.resultText}` : "");

  // graph
  const graph = $("graph");
  const width = graph.clientWidth || 800;
  const allKids = [...agents.values()].filter((a) => a.parent);
  const isHidden = (a) => !replay && a.parent && a.end && (hidden.has(a.name) || hideFinished);
  const shown = new Map([...agents].filter(([, a]) => !isHidden(a)));
  const { orch, pos, height } = layout(shown, width);
  const kids = [...shown.values()].filter((a) => a !== orch).sort((a, b) => a.start - b.start);
  graph.style.height = `${height}px`;
  for (const [name, el] of nodeEls) if (!shown.has(name)) { el.remove(); nodeEls.delete(name); }
  for (const a of shown.values()) {
    let el = nodeEls.get(a.name);
    if (!el) {
      el = makeNode(a.name, a === orch);
      $("nodes").appendChild(el);
      nodeEls.set(a.name, el);
      if (a === orch) seenAgents.add(a.name);
    }
    const p = pos.get(a.name);
    el.style.left = `${p.x}px`;
    el.style.top = `${p.y}px`;
    updateNode(el, a, clock, a === orch, allKids);
  }
  for (const [name, e] of edgeEls) if (!shown.has(name)) { e.path.remove(); e.group.remove(); edgeEls.delete(name); }
  const nHidden = allKids.filter(isHidden).length;
  $("showHidden").hidden = nHidden === 0 || hideFinished;
  setText($("showHidden"), `${nHidden} finished hidden · show`);
  $("hideFinished").setAttribute("aria-pressed", String(hideFinished));
  if (orch) {
    const orchH = nodeEls.get(orch.name)?.offsetHeight ?? 110;
    for (const k of kids) updateEdge(k, edgePath(pos.get(orch.name), pos.get(k.name), orchH), clock);
  }

  // timeline
  const span = Math.max(1000, runEnd - runStart);
  const pct = (t) => `${Math.max(0, ((t - runStart) / span) * 100).toFixed(3)}%`;
  const w = (d) => `${Math.max(0.15, (d / span) * 100).toFixed(3)}%`;
  const order = orch ? [orch, ...allKids.sort((a, b) => a.start - b.start)] : allKids;
  $("timeline").innerHTML = order.map((a) => {
    const end = a.end ?? runEnd;
    const ticks = [
      ...a.thinkSpans.map(([t0, t1]) => `<i class="tl-tick think" style="left:${pct(t0)};width:${w(t1 - t0)}"></i>`),
      ...(a.openThink != null ? [`<i class="tl-tick think live" style="left:${pct(a.openThink)};width:${w(end - a.openThink)}"></i>`] : []),
      ...a.spans.map(([t0, t1, tool]) => `<i class="tl-tick" title="${esc(tool)}" style="left:${pct(t0)};width:${w(t1 - t0)}"></i>`),
      ...(a.openTool ? [`<i class="tl-tick live" style="left:${pct(a.openTool.t0)};width:${w(end - a.openTool.t0)}"></i>`] : []),
    ].join("");
    return `<div class="tl-name" style="color:hsl(${agentHue(a.name)} 60% 62%)">${esc(a.name)}</div>
      <div class="tl-track"><div class="tl-bar ${a.end ? (a.ok ? "done" : "failed") : "live"}" style="left:${pct(a.start)};width:${w(end - a.start)}"></div>${ticks}</div>`;
  }).join("") + `<div class="tl-axis"><span>${fmtTime(runStart)}</span><span>${fmtDur(span / 2)}</span><span>${fmtDur(span)}</span></div>`
    + (status === "running" || replay ? `<div class="tl-now"></div>` : "");

  // feed
  const feedEvs = evs.filter((e) => e.ts <= clock && !["turn", "tool_end"].includes(e.type)).slice(-80).reverse();
  const feedKey = `${selected}:${feedEvs.length}:${feedEvs[0]?.ts}`;
  if ($("feed").dataset.key !== feedKey) {
    $("feed").dataset.key = feedKey;
    $("feed").innerHTML = feedEvs.map((e) => {
      let tx;
      switch (e.type) {
        case "tool_start": tx = `<span class="tx"><b>${esc(e.tool)}</b> ${esc(e.text)}</span>`; break;
        case "thinking": tx = `<span class="tx think">${esc(e.text)}</span>`; break;
        case "message": tx = `<span class="tx msg">${esc(e.text || "…")}</span>`; break;
        case "agent_start": tx = `<span class="tx sys">▶ started${e.parent ? ` by ${esc(e.parent)}` : ""}</span>`; break;
        case "agent_end": tx = `<span class="tx sys">${e.ok === false ? "✗ failed" : "✓ finished"}</span>`; break;
        case "run_start": tx = `<span class="tx sys">picked up ${esc(e.data?.issue ?? "")}: ${esc(e.text)}</span>`; break;
        case "run_end": tx = `<span class="tx sys">RESULT ${esc(e.data?.result ?? "")} ${esc(e.text)}</span>`; break;
        default: tx = `<span class="tx">${esc(e.type)} ${esc(e.text)}</span>`;
      }
      return `<li><span class="ts">${fmtTime(e.ts)}</span><span class="ag" style="color:hsl(${agentHue(e.agent)} 60% 62%)">${esc(e.agent)}</span>${tx}</li>`;
    }).join("");
  }

  if (replay && clock > Math.max(info.end ?? 0, evs.at(-1)?.ts ?? 0) + 1500) stopReplay();
}

function startReplay() {
  const evs = eventsByRun.get(selected);
  if (!evs?.length) return;
  const start = evs[0].ts, dur = evs.at(-1).ts - start;
  replay = { t0: performance.now(), start, speed: Math.max(1, dur / 30000) }; // whole run in about 30 s
  clearGraph();
  $("replayBtn").setAttribute("aria-pressed", "true");
  $("replayBtn").textContent = "Stop replay";
}
function stopReplay() {
  replay = null;
  $("replayBtn").setAttribute("aria-pressed", "false");
  $("replayBtn").textContent = "Replay";
  clearGraph();
  for (const e of eventsByRun.get(selected) ?? []) seenAgents.add(e.agent);
  dirty = true;
}

// --------------------------------------------------------------------------- wiring
$("runList").addEventListener("click", (ev) => {
  const b = ev.target.closest("button[data-run]");
  if (b) select(b.dataset.run);
});
$("replayBtn").addEventListener("click", () => (replay ? stopReplay() : startReplay()));
$("nodes").addEventListener("click", (ev) => {
  const x = ev.target.closest(".x");
  if (!x) return;
  const el = x.closest(".node");
  const name = [...nodeEls].find(([, n]) => n === el)?.[0];
  if (!name) return;
  el.classList.add("leaving"); // fade out, then the others slide into the gap
  setTimeout(() => { hidden.add(name); saveHidden(); dirty = true; }, 280);
});
$("showHidden").addEventListener("click", () => { hidden.clear(); saveHidden(); dirty = true; });
$("hideFinished").addEventListener("click", () => {
  hideFinished = !hideFinished;
  localStorage.setItem("fv-hide-finished", hideFinished ? "1" : "0");
  if (!hideFinished) { hidden.clear(); saveHidden(); }
  dirty = true;
});
window.addEventListener("resize", () => (dirty = true));

let lastList = 0;
function frame(now) {
  // live runs tick every 500 ms (durations), replays every frame; the run list once a second
  runTweens(now);
  if (dirty || replay || (now - (frame.last || 0) > 500 && effStatus(runs.get(selected) ?? {}) === "running")) {
    frame.last = now;
    renderRun();
    renderKpis();
  }
  if (dirty || now - lastList > 1000) { lastList = now; renderRunList(); }
  dirty = false;
  requestAnimationFrame(frame);
}

loadRuns().catch((e) => console.error(e)).finally(() => { connect(); requestAnimationFrame(frame); });
