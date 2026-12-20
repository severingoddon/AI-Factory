// Pi extension: subagent. Lets the AI Factory agent act as orchestrator and hand tasks to
// subagents: separate, headless `pi` processes in the same sandbox, each with a fresh context.
// The orchestrator gets only their final reports back, never their transcripts.
//
// Rules enforced here, not left to the prompt:
//   - at most FACTORY_MAX_SUBAGENTS (default 10) subagents run at the same time. The value is read
//     once when the extension loads; no tool parameter can change it.
//   - one level only: subagents are started without this extension and with
//     FACTORY_SUBAGENT_DEPTH=1, and at depth >= 1 the tool is not registered at all.
//   - isolated tasks (the default) work in their own git worktree on their own local branch
//     <current branch>-<name>; afterwards leftovers are committed, the worktree is removed and the
//     branch stays for the orchestrator to merge. A non-isolated task works in the checkout
//     itself and must run alone.
//   - the model is whatever the orchestrator runs on (ctx.model); nothing is configured here.
//
// Every message of every subagent is appended to FACTORY_SUBAGENT_LOG
// (default $PI_CODING_AGENT_DIR/subagents.jsonl) for bin/factory-watch.
import { StringEnum, Type } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { execFile, spawn } from "node:child_process";
import { appendFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

const AGENT_DIR = process.env.PI_CODING_AGENT_DIR ?? "/tmp/pi-agent";
const SHARE = process.env.FACTORY_SHARE_DIR ?? "/usr/local/share/pi";
const DEPTH = Number(process.env.FACTORY_SUBAGENT_DEPTH ?? "0") || 0;
const MAX = Math.max(1, Math.min(64, Number.parseInt(process.env.FACTORY_MAX_SUBAGENTS ?? "10", 10) || 10));
const LOG = process.env.FACTORY_SUBAGENT_LOG ?? `${AGENT_DIR}/subagents.jsonl`;
const WORKTREES = process.env.FACTORY_WORKTREE_DIR ?? "/sandbox/.worktrees";
const CHILD_EXTENSIONS = (process.env.FACTORY_SUBAGENT_EXTENSIONS ?? "web")
  .split(",")
  .map((e) => e.trim())
  .filter((e) => e && e !== "subagent");
const REPORT_LIMIT = 6000; // characters of a subagent report passed back to the orchestrator

const EFFORTS = ["off", "low", "medium", "high"] as const;
type Effort = (typeof EFFORTS)[number];

let running = 0; // subagents running right now, across parallel tool calls

const git = async (cwd: string, ...args: string[]) => (await run("git", ["-C", cwd, ...args], { maxBuffer: 16 << 20 })).stdout.trim();

function writeLog(entry: object) {
  try {
    appendFileSync(LOG, `${JSON.stringify(entry)}\n`);
  } catch {
    /* logging must never break a run */
  }
}

function subagentPrompt(name: string, cwd: string, isolated: boolean, minutes: number) {
  return `
## You are a subagent of the AI Factory ("${name}")
An orchestrator gave you exactly one task. It reads only your final message, never your files or your transcript.
- Do only this task, nothing beyond it. Work only in ${cwd}; do not touch other directories or other projects.
- Smallest solution that does what the task says: no extra features, no new dependency unless the task needs one,
  no refactoring or reformatting of unrelated code.
- Write code directly into the files with your tools; do not draft whole files in your thinking first.
  Keep files small and focused; prefer editing over rewriting.
- Commit your work in ${cwd} with clear messages (git add + git commit), small commits as you go.
- Never push, never create or switch branches, never merge, rebase or reset${isolated ? "" : ", never amend existing commits"}.
- Do not use the GitLab API, do not comment on issues, do not create projects or merge requests: that is the orchestrator's job.
- You cannot start subagents.
- Time limit: ${minutes} minutes, then you are stopped. Uncommitted work is committed for you, but commit early anyway.
- Your final message is your report to the orchestrator, at most 20 lines: what you did, which files you changed,
  how you verified it (commands and their results), and anything that did not work or is still open. No code dumps.
`;
}

interface Result {
  name: string;
  effort: Effort;
  status: "done" | "failed" | "timeout" | "aborted";
  seconds: number;
  turns: number;
  report: string;
  branch?: string;
  commits?: string;
  warnings: string[];
}

async function runOne(
  ctxModel: { provider: string; id: string },
  task: { name: string; task: string; effort: Effort; isolated: boolean },
  repo: string,
  minutes: number,
  signal: AbortSignal | undefined,
): Promise<Result> {
  const started = Date.now();
  const result: Result = { name: task.name, effort: task.effort, status: "done", seconds: 0, turns: 0, report: "", warnings: [] };
  let cwd = repo;
  let base = "";

  if (task.isolated) {
    const current = await git(repo, "rev-parse", "--abbrev-ref", "HEAD");
    base = await git(repo, "rev-parse", "HEAD");
    let branch = `${current}-${task.name}`;
    for (let i = 2; (await git(repo, "branch", "--list", branch)) !== ""; i++) branch = `${current}-${task.name}-${i}`;
    cwd = path.join(WORKTREES, branch);
    mkdirSync(WORKTREES, { recursive: true });
    await git(repo, "worktree", "add", "-q", "-b", branch, cwd, base);
    result.branch = branch;
  }

  const promptFile = path.join(AGENT_DIR, `subagent-${task.name}-${started}.md`);
  writeFileSync(promptFile, subagentPrompt(task.name, cwd, task.isolated, minutes));

  const args = [
    "--no-extensions",
    ...CHILD_EXTENSIONS.flatMap((e) => ["-e", `${SHARE}/extensions/${e}`]),
    "--provider", ctxModel.provider,
    "--model", ctxModel.id,
    "--thinking", task.effort,
    "--mode", "json",
    "-p",
    "--no-session",
    "--append-system-prompt", promptFile,
    `Task: ${task.task}`,
  ];

  writeLog({ type: "subagent_start", agent: task.name, timestamp: new Date().toISOString(), effort: task.effort, cwd, task: task.task });

  let lastText = "";
  let errorMessage = "";
  let stderr = "";
  const exitCode = await new Promise<number>((resolve) => {
    const proc = spawn("pi", args, {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        FACTORY_SUBAGENT_DEPTH: String(DEPTH + 1),
        // identity for the telemetry extension (factory-view)
        FACTORY_AGENT: task.name,
        FACTORY_PARENT: process.env.FACTORY_AGENT || "orchestrator",
      },
    });
    let buffer = "";
    const onLine = (line: string) => {
      if (!line.trim()) return;
      let event: any;
      try {
        event = JSON.parse(line);
      } catch {
        return;
      }
      if (event.type !== "message_end" || !event.message || event.message.role === "user") return;
      const msg = event.message;
      writeLog({ type: "message", agent: task.name, timestamp: new Date().toISOString(), message: msg });
      if (msg.role === "assistant") {
        result.turns++;
        const text = (msg.content ?? []).filter((p: any) => p.type === "text").map((p: any) => p.text).join("\n").trim();
        if (text) lastText = text;
        if (msg.errorMessage) errorMessage = msg.errorMessage;
      }
    };
    proc.stdout.on("data", (d) => {
      buffer += d.toString();
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      lines.forEach(onLine);
    });
    proc.stderr.on("data", (d) => {
      stderr = (stderr + d.toString()).slice(-4000);
    });
    const kill = (status: Result["status"]) => {
      if (proc.exitCode !== null) return;
      result.status = status;
      proc.kill("SIGTERM");
      setTimeout(() => proc.exitCode === null && proc.kill("SIGKILL"), 5000).unref();
    };
    const timer = setTimeout(() => kill("timeout"), minutes * 60_000);
    const onAbort = () => kill("aborted");
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();
    proc.on("close", (code) => {
      if (buffer.trim()) onLine(buffer);
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve(code ?? 1);
    });
    proc.on("error", (err) => {
      stderr += String(err);
      resolve(1);
    });
  });
  rmSync(promptFile, { force: true });

  if (result.status === "done" && (exitCode !== 0 || errorMessage)) result.status = "failed";
  result.report = lastText || errorMessage || stderr.trim() || "(no report)";

  // Keep everything the subagent produced, also when it was stopped.
  if (task.isolated && result.branch) {
    try {
      await git(cwd, "add", "-A");
      const dirty = await run("git", ["-C", cwd, "diff", "--cached", "--quiet"]).then(() => false, () => true);
      if (dirty) {
        await git(cwd, "commit", "-q", "-m", `WIP(${task.name}): uncommitted changes left by subagent`);
        result.warnings.push("left uncommitted changes, committed them as WIP");
      }
      result.commits = await git(repo, "log", "--oneline", `${base}..${result.branch}`);
      await git(repo, "worktree", "remove", "--force", cwd);
    } catch (err: any) {
      result.warnings.push(`worktree cleanup: ${err.message?.split("\n")[0]}`);
    }
  }

  result.seconds = Math.round((Date.now() - started) / 1000);
  writeLog({ type: "subagent_end", agent: task.name, timestamp: new Date().toISOString(), status: result.status, seconds: result.seconds });
  return result;
}

async function remoteHeads(repo: string) {
  try {
    return (await run("git", ["-C", repo, "ls-remote", "--heads", "origin"], { timeout: 30_000 })).stdout;
  } catch {
    return undefined; // no remote or not reachable: nothing to compare
  }
}

function format(r: Result, repo: string) {
  const mmss = `${Math.floor(r.seconds / 60)}:${String(r.seconds % 60).padStart(2, "0")}`;
  const lines = [`### ${r.name}: ${r.status} (effort ${r.effort}, ${r.turns} turns, ${mmss})`];
  if (r.branch) {
    const commits = r.commits ? r.commits.split("\n") : [];
    lines.push(`Branch ${r.branch}: ${commits.length} commit(s)${commits.length ? "" : ", nothing to merge"}`);
    lines.push(...commits.map((c) => `  ${c}`));
    if (commits.length) lines.push(`Merge: git -C ${repo} merge --no-edit ${r.branch}`);
  }
  for (const w of r.warnings) lines.push(`Warning: ${w}`);
  const report = r.report.length > REPORT_LIMIT ? `${r.report.slice(0, REPORT_LIMIT)}\n[report cut off]` : r.report;
  lines.push("Report:", report);
  return lines.join("\n");
}

export default function (pi: ExtensionAPI) {
  if (DEPTH >= 1) return; // subagents never get this tool

  pi.registerTool({
    name: "subagent",
    label: "Subagent",
    description:
      `Hand tasks to subagents: separate agents with a fresh context that work in the same sandbox and return only a short report. ` +
      `Several tasks in one call run in parallel. At most ${MAX} subagents may run at the same time; a call that would exceed this fails. ` +
      `Isolated tasks (default) work in their own git worktree on a local branch "<current branch>-<name>" and commit there; ` +
      `afterwards you merge that branch yourself (the result shows the command). A non-isolated task works directly in the repo and must be the only task running. ` +
      `Subagents never push and never touch GitLab. effort sets how much the subagent thinks: off, low, medium, high.`,
    parameters: Type.Object({
      repo: Type.String({ description: "Absolute path of the git checkout the tasks work on, e.g. /sandbox/myapp" }),
      tasks: Type.Array(
        Type.Object({
          name: Type.String({ description: "Short id, lowercase letters, digits and dashes, used for branch and worktree, e.g. api or tests" }),
          task: Type.String({ description: "Complete, self-contained instructions: the subagent knows nothing else about the issue or the plan" }),
          effort: StringEnum(EFFORTS, { description: "Thinking effort: off for trivial edits, low for docs and config, medium for ordinary code, high for hard problems" }),
          isolated: Type.Optional(Type.Boolean({ description: "Own worktree and branch (default true). false: work directly in the repo, only allowed as the only running task" })),
        }),
        { minItems: 1 },
      ),
      minutes: Type.Optional(Type.Number({ description: "Time limit per subagent in minutes (default 20, at most 40)" })),
    }),

    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      if (!ctx.model) throw new Error("no model selected");
      const repo = path.resolve(params.repo);
      const tasks = params.tasks.map((t) => ({ ...t, isolated: t.isolated ?? true }));
      const minutes = Math.max(1, Math.min(40, params.minutes ?? 20));

      const names = new Set<string>();
      for (const t of tasks) {
        if (!/^[a-z0-9][a-z0-9-]{0,29}$/.test(t.name)) throw new Error(`invalid name "${t.name}": lowercase letters, digits, dashes, at most 30`);
        if (names.has(t.name)) throw new Error(`duplicate name "${t.name}"`);
        names.add(t.name);
      }
      if (tasks.some((t) => !t.isolated) && (tasks.length > 1 || running > 0)) {
        throw new Error("a non-isolated task works directly in the repo and must run alone; use isolated tasks for parallel work");
      }
      try {
        await git(repo, "rev-parse", "--git-dir");
      } catch {
        throw new Error(`${repo} is not a git checkout`);
      }
      if (running + tasks.length > MAX) {
        throw new Error(`limit: at most ${MAX} subagents at the same time; ${running} running, ${tasks.length} requested`);
      }

      running += tasks.length; // reserve synchronously, before any await, so parallel calls cannot overshoot
      try {
        const before = await remoteHeads(repo);
        const model = { provider: ctx.model.provider, id: ctx.model.id };
        const results = await Promise.all(tasks.map((t) => runOne(model, t, repo, minutes, signal)));
        const after = before === undefined ? undefined : await remoteHeads(repo);
        const text = results.map((r) => format(r, repo));
        if (before !== undefined && after !== undefined && before !== after) {
          text.push("Warning: branches on the remote changed while the subagents ran. Subagents must not push; check `git ls-remote --heads origin`.");
        }
        return {
          content: [{ type: "text", text: text.join("\n\n") }],
          details: { results: results.map(({ report, ...rest }) => rest) },
        };
      } finally {
        running -= tasks.length;
      }
    },
  });
}
