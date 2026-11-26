#!/usr/bin/env node
// Starts Pi in an AI Factory sandbox. Counterpart of pidev's bin/pidev, reduced to what runs
// inside the sandbox: ask the LLM server which model it serves, pick the matching profile from
// /usr/local/share/pi/llm (by "id"), write Pi's models.json, then run pi with the given arguments.
//
//   pi-factory -p "task"            headless run, exits when done
//   pi-factory --mode json -p "…"   machine-readable event stream (for the dispatcher)
//
// Environment:
//   FACTORY_LLM_URL      OpenAI-compatible base URL (default http://192.0.2.28:8000/v1)
//   FACTORY_LLM_MODEL    force a model ID (default: first model the server reports)
//   FACTORY_EXTENSIONS   comma-separated extensions from /usr/local/share/pi/extensions (e.g. web,goddonimemory)
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";

const LLM = (process.env.FACTORY_LLM_URL ?? "http://192.0.2.28:8000/v1").replace(/\/+$/, "");
const AGENT_DIR = process.env.PI_CODING_AGENT_DIR ?? "/tmp/pi-agent";
const SHARE = "/usr/local/share/pi";

function fail(msg) {
  console.error(`pi-factory: ${msg}`);
  process.exit(2);
}

let served;
try {
  const res = await fetch(`${LLM}/models`, { signal: AbortSignal.timeout(10_000) });
  if (!res.ok) fail(`${LLM}/models answered ${res.status}`);
  served = await res.json();
} catch (err) {
  fail(`LLM not reachable at ${LLM}/models: ${err.message}`);
}

const id = process.env.FACTORY_LLM_MODEL || served?.data?.[0]?.id;
if (!id) fail(`${LLM}/models reports no model`);

// Same rule as pidev: a profile with a matching "id" wins, otherwise a generic text-only entry.
let model;
for (const f of (await readdir(`${SHARE}/llm`)).filter((f) => f.endsWith(".json"))) {
  const p = JSON.parse(await readFile(`${SHARE}/llm/${f}`, "utf8"));
  if (p.id === id) {
    model = p;
    console.error(`pi-factory: model ${id} (llm/${f})`);
    break;
  }
}
if (!model) {
  const len = served.data.find((m) => m.id === id)?.max_model_len ?? 131072;
  model = { id, reasoning: false, input: ["text"], contextWindow: len, maxTokens: 32768 };
  console.error(`pi-factory: model ${id} has no profile in llm/, using a generic entry`);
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
const args = process.argv.slice(2);
const headless = args.includes("-p") || args.includes("--print");
const child = spawn("pi", [...exts, "--provider", "spark", "--model", id, ...args], {
  stdio: [headless ? "ignore" : "inherit", "inherit", "inherit"],
});
for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => child.kill(sig));
child.on("exit", (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
