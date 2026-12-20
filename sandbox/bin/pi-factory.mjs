#!/usr/bin/env node
// Starts Pi in an AI Factory sandbox. Nothing about the model is configured in advance: the
// inference server on the Spark changes engine (vLLM, Basalt, SGLang, ...) and model often, so
// every start asks the server what it serves and what it can do, writes Pi's models.json from
// that, then runs pi with the given arguments.
//
//   pi-factory -p "task"                       headless run, exits when done
//   pi-factory --max-subagents 10 -p "task"    limit for the subagent extension (read once at start)
//   pi-factory --run-id ai-11-6 -p "task"      run name for the telemetry extension (factory-view)
//   pi-factory --discover                      only print the detected model entry and exit
//
// What is detected, and from where:
//   model id        first loaded model in /v1/models (FACTORY_LLM_MODEL forces one)
//   context window  the length field the engine reports (max_model_len, context_length, meta.n_ctx, ...)
//   image input     reported input modalities, otherwise a probe request with a 1x1 image
//   reasoning       a probe request: does the answer carry reasoning (reasoning_content / reasoning)?
//   thinking off    which switch turns it off: chat_template_kwargs.enable_thinking or reasoning_effort
//
// Environment:
//   FACTORY_LLM_URL      OpenAI-compatible base URL (default http://192.0.2.28:8000/v1)
//   FACTORY_LLM_MODEL    force a model ID
//   FACTORY_MODEL_JSON   JSON merged over the detected entry, escape hatch if a detection is wrong
//   FACTORY_EXTENSIONS   comma-separated extensions from /usr/local/share/pi/extensions
import { mkdir, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";

const LLM = (process.env.FACTORY_LLM_URL ?? "http://192.0.2.28:8000/v1").replace(/\/+$/, "");
const AGENT_DIR = process.env.PI_CODING_AGENT_DIR ?? "/tmp/pi-agent";
const SHARE = process.env.FACTORY_SHARE_DIR ?? "/usr/local/share/pi";
const FALLBACK_CONTEXT = 131072;

const log = (msg) => console.error(`pi-factory: ${msg}`);
function fail(msg) {
  log(msg);
  process.exit(2);
}

async function api(path, body, timeoutMs = 60_000) {
  const res = await fetch(`${LLM}${path}`, {
    method: body ? "POST" : "GET",
    headers: body ? { "Content-Type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, data };
}

// ---- model and its reported properties ------------------------------------------------------

function pickModel(list) {
  if (process.env.FACTORY_LLM_MODEL) {
    return list.find((m) => m.id === process.env.FACTORY_LLM_MODEL) ?? { id: process.env.FACTORY_LLM_MODEL };
  }
  // Engines that manage several models report a status; skip the ones that are not loaded.
  const loaded = list.filter((m) => {
    const s = (m.status?.value ?? m.status ?? "").toString().toLowerCase();
    return !m.asleep && !["unloaded", "sleeping", "asleep", "error"].includes(s);
  });
  return loaded[0] ?? list[0];
}

function contextOf(m) {
  const candidates = [
    m.max_model_len, // vLLM, SGLang
    m.context_length, // SGLang, LM Studio, OpenRouter style
    m.context_window,
    m.max_context_length,
    m.meta?.n_ctx, // Basalt, llama.cpp
    m.meta?.n_ctx_train,
  ];
  return candidates.map(Number).find((n) => Number.isFinite(n) && n > 0);
}

function reportedImageInput(m) {
  const mods = m.architecture?.input_modalities ?? m.input_modalities ?? m.modalities?.input;
  return Array.isArray(mods) ? mods.includes("image") : undefined;
}

// ---- probes ---------------------------------------------------------------------------------

const PNG_1X1 =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

function hasReasoning(data) {
  const msg = data?.choices?.[0]?.message ?? {};
  const fromField = Boolean((msg.reasoning_content ?? msg.reasoning ?? "").toString().trim());
  const fromUsage = (data?.usage?.completion_tokens_details?.reasoning_tokens ?? 0) > 0;
  return fromField || fromUsage;
}

function inlineThink(data) {
  return /<think>/i.test(data?.choices?.[0]?.message?.content ?? "");
}

async function probeChat(id, extra = {}, content = "Reply with the single word OK.") {
  return api("/chat/completions", {
    model: id,
    max_tokens: 256,
    temperature: 0,
    messages: [{ role: "user", content }],
    ...extra,
  });
}

async function probeImage(id) {
  const r = await probeChat(id, { max_tokens: 16 }, [
    { type: "text", text: "Reply OK." },
    { type: "image_url", image_url: { url: PNG_1X1 } },
  ]);
  return r.ok;
}

async function detectThinking(id) {
  const base = await probeChat(id);
  if (!base.ok) fail(`probe request to ${LLM}/chat/completions answered ${base.status}: ${JSON.stringify(base.data).slice(0, 300)}`);
  if (!hasReasoning(base.data)) {
    if (inlineThink(base.data)) log("model thinks inline (<think> in content, no reasoning parser): treated as non-reasoning");
    return { reasoning: false };
  }
  // Which switch turns thinking off? Chat-template kwargs first (vLLM, SGLang, Basalt with Qwen-style
  // templates), then the OpenAI reasoning_effort field.
  const kw = await probeChat(id, { chat_template_kwargs: { enable_thinking: false } });
  if (kw.ok && !hasReasoning(kw.data)) {
    return {
      reasoning: true,
      // Both kwargs are sent; templates use the one they know and ignore the other.
      compat: {
        thinkingFormat: "chat-template",
        chatTemplateKwargs: {
          enable_thinking: { $var: "thinking.enabled" },
          reasoning_effort: { $var: "thinking.effort" },
        },
      },
      off: "chat_template_kwargs.enable_thinking",
    };
  }
  const eff = await probeChat(id, { reasoning_effort: "none" });
  if (eff.ok && !hasReasoning(eff.data)) {
    return {
      reasoning: true,
      compat: { thinkingFormat: "openai", supportsReasoningEffort: true },
      thinkingLevelMap: { off: "none" },
      off: "reasoning_effort",
    };
  }
  return { reasoning: true, thinkingLevelMap: { off: null }, off: "none found (always thinks)" };
}

// ---- main -----------------------------------------------------------------------------------

let args = process.argv.slice(2);
const discoverOnly = args.includes("--discover");
args = args.filter((a) => a !== "--discover");
const maxIdx = args.indexOf("--max-subagents");
if (maxIdx >= 0) {
  process.env.FACTORY_MAX_SUBAGENTS = args[maxIdx + 1];
  args.splice(maxIdx, 2);
}
const runIdx = args.indexOf("--run-id");
if (runIdx >= 0) {
  process.env.FACTORY_RUN_ID = args[runIdx + 1];
  args.splice(runIdx, 2);
}

let list;
try {
  const r = await api("/models", undefined, 10_000);
  if (!r.ok) fail(`${LLM}/models answered ${r.status}`);
  list = r.data?.data ?? [];
} catch (err) {
  fail(`LLM not reachable at ${LLM}/models: ${err.message}`);
}
const served = pickModel(list);
if (!served?.id) fail(`${LLM}/models reports no model`);
const id = served.id;

let contextWindow = contextOf(served);
if (!contextWindow) {
  contextWindow = FALLBACK_CONTEXT;
  log(`server reports no context length for ${id}, assuming ${FALLBACK_CONTEXT}`);
}
const image = reportedImageInput(served) ?? (await probeImage(id).catch(() => false));
const thinking = await detectThinking(id);

let model = {
  id,
  reasoning: thinking.reasoning,
  input: image ? ["text", "image"] : ["text"],
  contextWindow,
  maxTokens: Math.min(32768, Math.floor(contextWindow / 4)),
  ...(thinking.thinkingLevelMap ? { thinkingLevelMap: thinking.thinkingLevelMap } : {}),
  ...(thinking.compat ? { compat: thinking.compat } : {}),
};
if (process.env.FACTORY_MODEL_JSON) model = { ...model, ...JSON.parse(process.env.FACTORY_MODEL_JSON) };

log(
  `model ${id}: context ${contextWindow}, input ${model.input.join("+")}, ` +
    (model.reasoning ? `reasoning (off via ${thinking.off})` : "no reasoning"),
);
if (discoverOnly) {
  console.log(JSON.stringify(model, null, 2));
  process.exit(0);
}

await mkdir(AGENT_DIR, { recursive: true });
await writeFile(
  `${AGENT_DIR}/models.json`,
  JSON.stringify({ providers: { spark: { baseUrl: LLM, api: "openai-completions", apiKey: "unused", models: [model] } } }, null, 2),
);

const exts = (process.env.FACTORY_EXTENSIONS ?? "")
  .split(",")
  .map((e) => e.trim())
  .filter(Boolean)
  .flatMap((e) => ["-e", `${SHARE}/extensions/${e}`]);

// In print mode Pi reads stdin until EOF. `openshell sandbox create -- …` keeps stdin open,
// so Pi would wait forever without ever calling the LLM. Headless runs get no stdin.
const headless = args.includes("-p") || args.includes("--print");
const child = spawn("pi", [...exts, "--provider", "spark", "--model", id, ...args], {
  stdio: [headless ? "ignore" : "inherit", "inherit", "inherit"],
});
for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => child.kill(sig));
child.on("exit", (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
