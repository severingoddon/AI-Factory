// Pi extension: telemetry. Sends a short summary of what this agent does to factory-view
// (homelab-apps/factory-view), the live view of the AI Factory. One event per agent start, turn,
// assistant message, tool start/end and agent end; texts are cut to a few hundred characters, tool
// outputs are never sent.
//
// Who is who comes from the environment:
//   FACTORY_RUN_ID   run = sandbox name (pi-factory --run-id, set by the dispatcher); without it the
//                    extension stays silent
//   FACTORY_AGENT    this agent's name, default "orchestrator" (the subagent extension sets the name
//                    of each subagent)
//   FACTORY_PARENT   the agent that started this one, if any
//   FACTORY_VIEW_URL collector, default http://10.96.250.12:8080 (fixed ClusterIP, allowed in the
//                    sandbox policy)
//
// Events are batched and sent once a second in the background. If the collector does not answer,
// the batch is dropped: telemetry never slows down or breaks a run.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const RUN = process.env.FACTORY_RUN_ID ?? "";
const AGENT = process.env.FACTORY_AGENT || "orchestrator";
const PARENT = process.env.FACTORY_PARENT || undefined;
const URL = `${(process.env.FACTORY_VIEW_URL ?? "http://10.96.250.12:8080").replace(/\/+$/, "")}/events`;
const MAX_QUEUE = 500;

type Ev = { type: string; tool?: string; id?: string; text?: string; ok?: boolean; ms?: number; data?: Record<string, unknown> };

const clip = (s: unknown, n: number) => {
  const t = (typeof s === "string" ? s : s == null ? "" : JSON.stringify(s)).replace(/\s+/g, " ").trim();
  return t.length > n ? `${t.slice(0, n)}…` : t;
};

// The one argument that says what a tool call does, for the ticker in the view.
function toolSummary(tool: string, args: any): string {
  if (!args || typeof args !== "object") return clip(args, 200);
  if (tool === "bash") return clip(args.command, 200);
  if (tool === "subagent") return clip((args.tasks ?? []).map((t: any) => `${t.name} (${t.effort ?? "?"})`).join(", "), 200);
  return clip(args.path ?? args.file_path ?? args.query ?? args.url ?? args.pattern ?? args, 200);
}

export default function telemetry(pi: ExtensionAPI) {
  if (!RUN) return;

  let queue: object[] = [];
  let timer: ReturnType<typeof setInterval> | undefined;
  let sending: Promise<void> = Promise.resolve();

  const emit = (e: Ev) => {
    if (queue.length >= MAX_QUEUE) queue.shift();
    queue.push({ run: RUN, agent: AGENT, parent: PARENT, ts: Date.now(), ...e });
  };

  const flush = () => {
    if (!queue.length) return sending;
    const batch = queue;
    queue = [];
    sending = sending.then(() =>
      fetch(URL, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(batch),
        signal: AbortSignal.timeout(2000),
      }).then(
        () => undefined,
        () => undefined, // collector down: drop the batch
      ),
    );
    return sending;
  };

  pi.on("session_start", async (_event, ctx) => {
    emit({ type: "agent_start", data: { model: ctx.model?.id, depth: Number(process.env.FACTORY_SUBAGENT_DEPTH ?? "0") || 0 } });
    timer ??= setInterval(flush, 1000);
    timer.unref?.();
  });

  pi.on("turn_start", async (event) => {
    emit({ type: "turn", data: { turn: event.turnIndex } });
  });

  pi.on("message_end", async (event) => {
    const m: any = event.message;
    if (m?.role !== "assistant") return;
    const parts: any[] = Array.isArray(m.content) ? m.content : [];
    const text = parts.filter((p) => p.type === "text").map((p) => p.text).join(" ");
    const thinking = parts.filter((p) => p.type === "thinking").map((p) => p.thinking).join(" ");
    if (thinking.trim()) emit({ type: "thinking", text: clip(thinking, 300) });
    emit({
      type: "message",
      text: clip(text, 500),
      data: {
        in: m.usage?.input ?? 0,
        out: m.usage?.output ?? 0,
        stop: m.stopReason,
        ...(m.errorMessage ? { error: clip(m.errorMessage, 200) } : {}),
      },
    });
  });

  pi.on("tool_execution_start", async (event) => {
    emit({ type: "tool_start", tool: event.toolName, id: event.toolCallId, text: toolSummary(event.toolName, event.args) });
  });

  pi.on("tool_execution_end", async (event) => {
    emit({ type: "tool_end", tool: event.toolName, id: event.toolCallId, ok: !event.isError, ms: event.durationMs });
  });

  pi.on("agent_settled", async (event) => {
    emit({ type: "agent_end", ok: !event.aborted });
    await flush();
  });

  pi.on("session_shutdown", async () => {
    if (timer) clearInterval(timer);
    timer = undefined;
    await flush();
  });
}
