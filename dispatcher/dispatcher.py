"""AI Factory dispatcher: GitLab issues -> Pi in OpenShell sandboxes -> merge requests.

Polls the GitLab group for open issues labelled ai::todo, oldest first, and handles one at a
time (the cluster and the single DGX Spark are the bottleneck, not the queue):

  ai::todo -> ai::running -> ai::review   merge request opened or updated
                          -> ai::question the agent needs an answer (reply, then set ai::todo again)
                          -> ai::failed   no result, timeout, dispatcher restart

An issue in the factory project itself (homelab-apps/ai-factory) asks for a new app. An issue in
any other project of the group asks for a change to that project. A follow-up run (label set back
to ai::todo) sees all comments and continues on the same branch ai-issue-<iid>.

The dispatcher talks to GitLab with the bot token directly. The agent in the sandbox only gets a
placeholder; the OpenShell provider pi-homelab-gitlab injects the token and limits the API.

Standard library only. Configuration via environment variables, see CONFIG below.
"""

from __future__ import annotations

import json
import logging
import os
import re
import signal
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

log = logging.getLogger("dispatcher")


def env(name: str, default: str | None = None) -> str:
    value = os.environ.get(name, default)
    if value is None or value == "":
        sys.exit(f"missing environment variable {name}")
    return value


CONFIG = {
    "gitlab_url": env("GITLAB_URL", "http://gitlab.homelab.lan").rstrip("/"),
    "gitlab_token": env("GITLAB_TOKEN"),
    "group": env("GITLAB_GROUP", "homelab-apps"),
    "factory_project": env("FACTORY_PROJECT", "homelab-apps/ai-factory"),
    "bot_username": env("BOT_USERNAME", "factory"),
    "poll_seconds": int(env("POLL_SECONDS", "60")),
    "run_timeout": int(env("RUN_TIMEOUT_SECONDS", "2700")),
    "gateway": env("OPENSHELL_GATEWAY", "cluster"),
    "gateway_endpoint": env("OPENSHELL_GATEWAY_ENDPOINT", "https://openshell.openshell.svc.cluster.local:8080"),
    "sandbox_image": env("SANDBOX_IMAGE"),
    "policy": env("SANDBOX_POLICY", "/app/policies/sandbox-policy.yaml"),
    "providers": [p.strip() for p in env("SANDBOX_PROVIDERS", "pi-spark,pi-homelab-gitlab").split(",") if p.strip()],
    "thinking": env("PI_THINKING", "medium"),
    # Subagents running at the same time. Passed to the sandbox at start; the agent cannot change it.
    "max_subagents": int(env("MAX_SUBAGENTS", "10")),
    # Pi tool selection for the orchestrator: without edit/write it has to delegate file changes
    "orchestrator_tools": env("ORCHESTRATOR_TOOLS", "-edit,-write"),
    "registry": env("REGISTRY", "registry.homelab.lan:30500"),
    "worker_ip": env("WORKER_IP", "192.0.2.202"),  # any worker serves every NodePort
    # factory-view collector (homelab-deployments/factory-view); empty switches run events off
    "view_url": os.environ.get("FACTORY_VIEW_URL", "").rstrip("/"),
}

LABEL_TODO, LABEL_RUNNING = "ai::todo", "ai::running"
LABEL_REVIEW, LABEL_QUESTION, LABEL_FAILED = "ai::review", "ai::question", "ai::failed"
ALL_LABELS = [LABEL_TODO, LABEL_RUNNING, LABEL_REVIEW, LABEL_QUESTION, LABEL_FAILED]
SANDBOX_PREFIX = "ai-"
MAX_NOTE_CHARS = 60_000  # GitLab allows 1 MB, but a comment should stay readable

stopping = False


# --------------------------------------------------------------------------- GitLab


class GitLab:
    def __init__(self, url: str, token: str):
        self.api = f"{url}/api/v4"
        self.token = token

    def request(self, method: str, path: str, params: dict | None = None, body: dict | None = None):
        url = f"{self.api}{path}"
        if params:
            url += "?" + urllib.parse.urlencode(params, doseq=True)
        data = json.dumps(body).encode() if body is not None else None
        req = urllib.request.Request(url, data=data, method=method)
        req.add_header("PRIVATE-TOKEN", self.token)
        if data is not None:
            req.add_header("Content-Type", "application/json")
        with urllib.request.urlopen(req, timeout=30) as res:
            raw = res.read()
        return json.loads(raw) if raw else None

    def get(self, path: str, **params):
        return self.request("GET", path, params)

    def todo_issues(self, group: str) -> list[dict]:
        return self.get(
            f"/groups/{urllib.parse.quote(group, safe='')}/issues",
            labels=LABEL_TODO, state="opened", scope="all", order_by="created_at", sort="asc", per_page=20,
        )

    def issues_with_label(self, group: str, label: str) -> list[dict]:
        return self.get(
            f"/groups/{urllib.parse.quote(group, safe='')}/issues", labels=label, state="opened", scope="all", per_page=100,
        )

    def set_labels(self, issue: dict, add: list[str], remove: list[str]):
        self.request(
            "PUT", f"/projects/{issue['project_id']}/issues/{issue['iid']}",
            body={"add_labels": ",".join(add), "remove_labels": ",".join(remove)},
        )

    def comment(self, issue: dict, text: str):
        if len(text) > MAX_NOTE_CHARS:
            text = text[: MAX_NOTE_CHARS - 200] + "\n\n_(gekürzt, vollständige Ausgabe im Dispatcher-Log)_"
        self.request("POST", f"/projects/{issue['project_id']}/issues/{issue['iid']}/notes", body={"body": text})

    def notes(self, issue: dict) -> list[dict]:
        return self.get(
            f"/projects/{issue['project_id']}/issues/{issue['iid']}/notes", sort="asc", order_by="created_at", per_page=100,
        )

    def project(self, project_id: int) -> dict:
        return self.get(f"/projects/{project_id}")

    def find_mr(self, group: str, issue: dict) -> dict | None:
        """Open merge request of this issue's branch (draft or not), wherever the agent created it."""
        mrs = self.get(f"/groups/{urllib.parse.quote(group, safe='')}/merge_requests",
                       source_branch=f"ai-issue-{issue['iid']}", state="opened", per_page=50)
        ref = issue["references"]["full"]
        for mr in mrs:
            if ref in (mr.get("description") or "") or mr["project_id"] == issue["project_id"]:
                return mr
        return None

    def ensure_group_labels(self, group: str):
        existing = {l["name"] for l in self.get(f"/groups/{urllib.parse.quote(group, safe='')}/labels", per_page=100)}
        colors = {LABEL_TODO: "#1f78d1", LABEL_RUNNING: "#fc9403", LABEL_REVIEW: "#108548",
                  LABEL_QUESTION: "#9e5bd2", LABEL_FAILED: "#dd2b0e"}
        for name in ALL_LABELS:
            if name not in existing:
                try:
                    self.request("POST", f"/groups/{urllib.parse.quote(group, safe='')}/labels",
                                 body={"name": name, "color": colors[name]})
                    log.info("created group label %s", name)
                except urllib.error.HTTPError as err:
                    log.warning("could not create label %s: %s", name, err)


# --------------------------------------------------------------------------- OpenShell


def setup_openshell_cli():
    """Register the in-cluster gateway for the CLI. The mTLS bundle (ca.crt, tls.crt, tls.key) is
    mounted from a Secret at OPENSHELL_MTLS_DIR and copied to ~/.config/openshell/gateways/<name>/mtls
    (a Secret mounted there directly would leave root-owned parent folders the CLI config can't use)."""
    gw_dir = Path.home() / ".config" / "openshell" / "gateways" / CONFIG["gateway"]
    (gw_dir / "mtls").mkdir(parents=True, exist_ok=True)
    source = Path(os.environ.get("OPENSHELL_MTLS_DIR", "/etc/openshell-mtls"))
    for f in ("ca.crt", "tls.crt", "tls.key"):
        if not (source / f).exists():
            sys.exit(f"mTLS file missing: {source / f}")
        target = gw_dir / "mtls" / f
        target.write_bytes((source / f).read_bytes())
        target.chmod(0o600)
    (gw_dir / "metadata.json").write_text(json.dumps({
        "name": CONFIG["gateway"],
        "gateway_endpoint": CONFIG["gateway_endpoint"],
        "is_remote": False,
        "gateway_port": 0,
        "auth_mode": "mtls",
    }, indent=2))
    # No active_gateway: every call passes -g explicitly, so running this on a Mac never
    # switches the user's own (pidev) gateway.


def openshell(*args: str, timeout: int = 60) -> subprocess.CompletedProcess:
    return subprocess.run(["openshell", "-g", CONFIG["gateway"], *args],
                          capture_output=True, text=True, timeout=timeout)


def delete_stale_sandboxes():
    res = openshell("sandbox", "list")
    for line in res.stdout.splitlines():
        name = line.split()[0] if line.split() else ""
        if name.startswith(SANDBOX_PREFIX):
            log.info("deleting stale sandbox %s", name)
            openshell("sandbox", "delete", name)


# Progress lines of `openshell sandbox create`, not part of Pi's answer
NOISE = re.compile(r"^\s*(\[\d+(\.\d+)?s\]|Created sandbox:|✓ Deleted sandbox|pi-factory: )")


def run_sandbox(name: str, prompt: str, run_id: str) -> tuple[int | None, str]:
    """Runs Pi headless in a fresh sandbox and returns (exit code or None on timeout, output)."""
    cmd = ["openshell", "-g", CONFIG["gateway"], "sandbox", "create", "--name", name, "--no-keep",
           "--from", CONFIG["sandbox_image"], "--policy", CONFIG["policy"]]
    for p in CONFIG["providers"]:
        cmd += ["--provider", p]
    cmd += ["--", "pi-factory", "--run-id", run_id, "--max-subagents", str(CONFIG["max_subagents"]),
            "--thinking", CONFIG["thinking"]]
    if CONFIG["orchestrator_tools"]:
        cmd += ["--tools", CONFIG["orchestrator_tools"]]
    cmd += ["-p", prompt]
    proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL,
                            text=True, start_new_session=True)
    try:
        out, _ = proc.communicate(timeout=CONFIG["run_timeout"])
        code: int | None = proc.returncode
    except subprocess.TimeoutExpired:
        os.killpg(proc.pid, signal.SIGTERM)
        out, _ = proc.communicate()
        code = None
    # --no-keep only cleans up after a normal exit
    openshell("sandbox", "delete", name)
    return code, out or ""


# --------------------------------------------------------------------------- factory-view


def view_event(run: str, type_: str, text: str = "", **data):
    """Run start/end for the live view. Best effort: the view must never block or break a run."""
    if not CONFIG["view_url"]:
        return
    event = {"run": run, "agent": "dispatcher", "ts": int(time.time() * 1000), "type": type_,
             "text": text[:600], "data": data}
    req = urllib.request.Request(f"{CONFIG['view_url']}/events", data=json.dumps([event]).encode(),
                                 headers={"Content-Type": "application/json"}, method="POST")
    try:
        urllib.request.urlopen(req, timeout=3).close()
    except Exception as e:
        log.debug("factory-view: %s", e)


# --------------------------------------------------------------------------- prompt


NEW_APP_CI = """stages:
  - build
  - deploy

variables:
  IMAGE: {registry}/apps/<project-path>

build-image:
  stage: build
  tags:
    - docker
  script:
    - docker build -t "$IMAGE:$CI_COMMIT_SHORT_SHA" -t "$IMAGE:latest" .
    - docker push "$IMAGE:$CI_COMMIT_SHORT_SHA"
    - docker push "$IMAGE:latest"
  rules:
    - if: $CI_COMMIT_BRANCH == "main"

# ArgoCD deploys the app (ApplicationSet homelab-apps); this job only tells GitLab where it runs,
# so the MR shows "Deployed to production" with a link and Operate > Environments lists the URL.
environment-url:
  stage: deploy
  tags:
    - docker
  script:
    - PORT=$(sed -n 's/^[[:space:]]*nodePort:[[:space:]]*\\([0-9]*\\).*/\\1/p' deploy/values.yaml | head -1)
    - echo "APP_URL=http://{worker_ip}:$PORT" > deploy.env
    - cat deploy.env
  artifacts:
    reports:
      dotenv: deploy.env
  environment:
    name: production
    url: $APP_URL
  rules:
    - if: $CI_COMMIT_BRANCH == "main"
      exists:
        - deploy/values.yaml
"""


def build_prompt(issue: dict, project: dict, notes: list[dict], new_app: bool) -> str:
    branch = f"ai-issue-{issue['iid']}"
    discussion = "\n\n".join(
        f"--- comment by {n['author']['username']} ({n['created_at'][:16].replace('T', ' ')}):\n{n['body']}"
        for n in notes if not n.get("system")
    ) or "(no comments)"

    minutes = CONFIG["run_timeout"] // 60
    mr_list = f"GET /projects/<id>/merge_requests?source_branch={branch}&state=opened"

    max_sub = CONFIG["max_subagents"]
    common = f"""You are the AI Factory agent, the orchestrator of a run. Nobody can answer questions during the run.

## Your job in one sentence
Deliver exactly what the issue asks for, in the simplest way that works, as a merge request. Nothing more.

## You are the orchestrator
You plan, coordinate and check. You never write code, tests or docs yourself: every piece of work goes to a
subagent (tool `subagent`). Subagents are agents like you with a fresh context; you get only their reports back.
- Limit: at most {max_sub} subagents at the same time. It is fixed for this run; a call that exceeds it fails. Plan with it.
- Plan first: split the work into tasks, one subagent per task. Every task description must be self-contained,
  because the subagent knows nothing about the issue, the plan or the other tasks: what to build, which files,
  the conventions and constraints from this prompt that apply (ports, /data, runtime contract, scope), how to verify it.
- Tasks that do not depend on each other and touch different files run in parallel in one subagent call
  (isolated, the default). Tasks that build on each other run one after another.
- Effort per task by difficulty: off for trivial edits, low for docs, config and deploy files,
  medium for ordinary code and tests, high for hard bugs or tricky logic.
- Read the reports, not the files. Check results with cheap commands (git log, git diff --stat, running the tests
  or the app), not by reading code.
- Merging: isolated subagents commit on local branches "{branch}-<name>". Merge each into "{branch}" (the result
  shows the command). On a conflict run `git merge --abort` and give one non-isolated subagent the task to merge
  that branch and resolve the conflict.
- Only you push, and only "{branch}" (plus the first README commit of a new project). Only you talk to GitLab:
  the first comment, creating the project, the merge request.
- What you do yourself: git, the GitLab API calls, the one-line README of a new project, the MR description.
- If a subagent fails or its report shows a problem, give a follow-up task to a subagent with the report as context.
- Each subagent gets 20 minutes by default (parameter minutes, at most 40). Keep the overall time budget in mind.

## Scope: do exactly what is asked
- Implement only what the issue (and, in a follow-up run, the latest comments) explicitly asks for.
  No extra features, pages, endpoints, APIs, settings, presets, animations, themes or "nice to haves".
- Pick the smallest reasonable solution: few files, no framework and no dependency unless the issue needs one.
- If something is unspecified, choose the simplest sensible option and write that assumption into the MR description.
  Answer with RESULT: QUESTION only if you cannot build anything sensible without an answer.
- Ideas for later go into the MR description under "Possible next steps" (at most 3 bullets), never into the code.
- Tests: a few focused tests for the core logic, plus one quick run of the app (for a web app: start it, curl it).
  Do not simulate a browser or DOM, do not install extra test tools, do not aim for exhaustive coverage.
- Do not touch anything outside this task: no other projects, no refactoring or reformatting of unrelated code,
  no dependency upgrades, no CI or Dockerfile changes unless the task requires them.

## First action: tell the requester what you are working on
Before anything else (no exploring, no cloning), post one short comment on the issue so the requester
sees that you understood the request. 2 to 4 lines, in the language of the issue (German: Swiss spelling,
real umlauts), starting with "🤖 ":
- what you will deliver, in one sentence, in your own words (for a follow-up run: what you change now
  in response to the latest comments),
- the key assumptions you make where the issue is unspecific,
- the approach in a few words (e.g. stack).
No promises beyond the issue, no time estimates. Post it exactly like this (only replace the text):
  curl -s -X POST -H "PRIVATE-TOKEN: $HOMELAB_GITLAB_TOKEN" -H "Content-Type: application/json" \\
    --data "$(jq -n --arg b "🤖 <your text>" '{{body: $b}}')" \\
    http://gitlab.homelab.lan/api/v4/projects/{issue['project_id']}/issues/{issue['iid']}/notes
Post no further comments on the issue; your final report is posted for you.

## Time budget: {minutes} minutes, then the sandbox is deleted
Only what you have pushed survives. After the first comment, work in this order:
1. Understand the task. Read only what you need (for a change: the project's README and the list of files).
2. Plan the tasks and let subagents build a first working version quickly.
3. Merge, push, and open the merge request as a draft right away (title starting with "Draft: ").
4. Let subagents test and fix; merge and push after every meaningful step.
5. When done: update the MR (PUT /projects/<id>/merge_requests/<iid>) with the final description and the title without "Draft: ".
Aim to have a pushed, working draft within the first third of the time budget.

## How to work efficiently
- Keep your own context small: delegate, read reports, check with commands.
- Do not change the git identity (no git config user.name / user.email); it is preset.

## Environment
- Homelab GitLab: http://gitlab.homelab.lan, you act as bot user "{CONFIG['bot_username']}" (Developer in group "{CONFIG['group']}").
- API: http://gitlab.homelab.lan/api/v4 with header "PRIVATE-TOKEN: $HOMELAB_GITLAB_TOKEN" (env var). git over HTTP has credentials already.
- Tools: bash, git, curl, jq, python3, node/npm, and web_search / web_fetch for documentation. There is no docker in the sandbox.
- Work in /sandbox.

## GitLab rules (technically enforced)
- Address projects by numeric id in API URLs. Never put %2F (an encoded slash) into a URL, it is blocked.
- Use the branch "{branch}" (branch names must not contain a slash).
- You cannot push to main (except the very first commit of an empty project) and you cannot merge; the owner reviews and merges.
- If "{branch}" already exists, check it out and continue there, and update its open merge request ({mr_list}) instead of opening a new one.
- Never push secrets.

## Merge request
- Commit messages, MR title and description in English.
- The description says what was built, how to try it, the assumptions you made, "Possible next steps" (optional), and contains "Closes {issue['references']['full']}".

## Final report
The last thing you write is posted as a comment on the issue. Keep it short (at most 15 lines): what you built,
how to try it, assumptions, anything that did not work. Write it in the language of the issue; if that is German,
use Swiss spelling (ss, never ß) and real umlauts (ä, ö, ü).
End it with exactly one line in one of these forms:
RESULT: MR <url of the merge request>
RESULT: QUESTION <the one question you need answered>
RESULT: FAILED <short reason>
"""

    if new_app:
        task = f"""## Task: build a new app
The issue below, filed in the factory project, asks for a new application.
1. Choose a short, lowercase project path (letters, digits, dashes) that fits the app and does not exist yet in group "{CONFIG['group']}" (namespace id {project['namespace']['id']}).
   If a previous run already created the project (see the discussion), reuse it. Create exactly one project.
2. Create it via POST /projects with name, path, namespace_id, visibility=private and a one-line description. Do NOT use initialize_with_readme.
3. Clone it and push a first commit with only a README.md (title and one sentence) to main.
4. On branch "{branch}" build the app: source, a short README (what it is, how to run it), a Dockerfile, and exactly this .gitlab-ci.yml
   (replace <project-path>, change nothing else; no need to look at other projects for examples):
```
{NEW_APP_CI.format(registry=CONFIG['registry'], worker_ip=CONFIG['worker_ip'])}```
   If the app has a web UI, serve it on port 8080 inside the container and add a GET /healthz endpoint that returns 200.
   The container must run as any non-root user (it is started as UID 10001 with a read-only root filesystem;
   only /tmp is writable), so do not write into the app's own files at runtime.
   Add deploy/values.yaml, which makes ArgoCD deploy the app automatically after the merge:
```
port: 8080            # port the app listens on in the container
healthPath: /healthz  # returns 200 when the app is healthy
service:
  nodePort: <31000 + the new project's numeric id>   # e.g. project id 23 -> 31023
```
   Use exactly 31000 + project id unless the issue names a port (that keeps ports unique without checking).
   Data: if the app has to keep data on the server (anything users create or change that must survive a restart),
   keep frontend and backend in this one container, store the data in an SQLite file under /data, and add to
   deploy/values.yaml:
```
persistence:
  enabled: true
  size: 1Gi
```
   /data is the only place that survives restarts and deploys (/tmp is wiped, the rest is read-only).
   Use the built-in SQLite of the runtime (Node: node:sqlite, Python: sqlite3) instead of packages that need compiling.
   No separate database server and no second container. If the issue does not need server-side data, keep it in
   the browser (localStorage) or in memory and leave persistence off.
5. Follow the order from "Time budget": early draft MR into main, then iterate.
After the merge the app is deployed automatically (ArgoCD application app-<project-path>, namespace
<project-path>) and reachable at http://{CONFIG['worker_ip']}:<nodePort>. Put that URL into the MR description
and the final report.
"""
    else:
        task = f"""## Task: change an existing project
Project: {project['path_with_namespace']} (id {project['id']}), default branch "{project.get('default_branch') or 'main'}", clone URL {project['http_url_to_repo']}.
1. Clone it into /sandbox and read its README and the files relevant to the issue.
2. On branch "{branch}" make the smallest change that does what the issue asks, in the existing style.
   If the change makes the app keep data on the server for the first time and the project has deploy/values.yaml:
   store it in an SQLite file under /data and add "persistence: {{enabled: true, size: 1Gi}}" to deploy/values.yaml
   (only /data survives restarts and deploys).
3. Follow the order from "Time budget": early draft MR into the default branch, then iterate.
"""

    return f"""{common}
{task}
## Issue {issue['references']['full']}: {issue['title']}
{issue.get('description') or '(no description)'}

## Discussion so far
{discussion}
"""


RESULT_RE = re.compile(r"^RESULT:\s*(MR|QUESTION|FAILED)\b\s*(.*)$", re.MULTILINE)


def parse_result(output: str) -> tuple[str, str]:
    matches = RESULT_RE.findall(output)
    if not matches:
        return "FAILED", "no RESULT line in the agent output"
    kind, detail = matches[-1]
    return kind, detail.strip()


def clean_output(output: str) -> str:
    return "\n".join(l for l in output.splitlines() if not NOISE.match(l)).strip()


# --------------------------------------------------------------------------- main loop


def handle(gl: GitLab, issue: dict):
    ref = issue["references"]["full"]
    project = gl.project(issue["project_id"])
    new_app = project["path_with_namespace"] == CONFIG["factory_project"]
    name = f"{SANDBOX_PREFIX}{issue['project_id']}-{issue['iid']}"
    log.info("picked up %s (%s): %s", ref, "new app" if new_app else "change", issue["title"])

    # ai::running shows the pickup at once; the agent's own first comment says what it works on.
    gl.set_labels(issue, add=[LABEL_RUNNING], remove=[LABEL_TODO, LABEL_REVIEW, LABEL_QUESTION, LABEL_FAILED])

    # Status comments by the bot (agent's "working on", dispatcher notices) start with 🤖 and are left
    # out; the bot's final reports and every human comment are the discussion for the next run.
    notes = [n for n in gl.notes(issue)
             if n["author"]["username"] != CONFIG["bot_username"] or not n["body"].startswith("🤖")]
    prompt = build_prompt(issue, project, notes, new_app)

    # The sandbox name is the same for every run of an issue; the view needs one id per run.
    run_id = f"{name}-{time.strftime('%m%d-%H%M%S')}"
    view_event(run_id, "run_start", issue["title"], title=issue["title"], url=issue["web_url"], issue=ref,
               kind="new app" if new_app else "change", max_subagents=CONFIG["max_subagents"])
    started = time.monotonic()
    code, output = run_sandbox(name, prompt, run_id)
    minutes = (time.monotonic() - started) / 60
    report = clean_output(output)
    log.info("finished %s: exit=%s after %.1f min", ref, code, minutes)
    log.debug("agent output for %s:\n%s", ref, output)

    if code is None:
        kind, detail = "FAILED", f"Zeitlimit von {CONFIG['run_timeout'] // 60} Minuten überschritten"
    else:
        kind, detail = parse_result(output)
        if code != 0 and kind == "MR":
            kind = "FAILED"
            detail = f"Agent endete mit Exit-Code {code}"

    view_event(run_id, "run_end", detail, result=kind, minutes=round(minutes, 1))
    label = {"MR": LABEL_REVIEW, "QUESTION": LABEL_QUESTION}.get(kind, LABEL_FAILED)
    footer = {
        "MR": "Bitte reviewen und mergen. Für Änderungen: kommentieren und wieder `ai::todo` setzen.",
        "QUESTION": "Bitte als Kommentar antworten und danach wieder `ai::todo` setzen.",
    }.get(kind, f"Fehlgeschlagen: {detail}. Zum erneuten Versuch wieder `ai::todo` setzen.")
    if kind == "FAILED":
        # The agent pushes early, so there may be a draft MR with the work so far.
        try:
            mr = gl.find_mr(CONFIG["group"], issue)
        except Exception:
            mr = None
        if mr:
            footer += f" Der Zwischenstand liegt im MR {mr['web_url']}; ein neuer Lauf macht dort weiter."
    gl.comment(issue, f"{report or '(keine Ausgabe)'}\n\n---\n🤖 Laufzeit {minutes:.0f} Min · {footer}")
    gl.set_labels(issue, add=[label], remove=[LABEL_RUNNING])


def recover(gl: GitLab):
    """Runs that were in flight when the dispatcher stopped cannot be resumed."""
    delete_stale_sandboxes()
    for issue in gl.issues_with_label(CONFIG["group"], LABEL_RUNNING):
        log.warning("marking interrupted run %s as failed", issue["references"]["full"])
        gl.comment(issue, "🤖 Der Lauf wurde unterbrochen (Dispatcher neu gestartet). Zum erneuten Versuch wieder `ai::todo` setzen.")
        gl.set_labels(issue, add=[LABEL_FAILED], remove=[LABEL_RUNNING])


def main():
    logging.basicConfig(level=os.environ.get("LOG_LEVEL", "INFO"),
                        format="%(asctime)s %(levelname)s %(message)s", stream=sys.stdout)

    def stop(*_):
        global stopping
        stopping = True
        log.info("stopping after the current run")

    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)

    setup_openshell_cli()
    gl = GitLab(CONFIG["gitlab_url"], CONFIG["gitlab_token"])
    gl.ensure_group_labels(CONFIG["group"])
    recover(gl)
    log.info("watching group %s for %s every %ss, sandbox image %s",
             CONFIG["group"], LABEL_TODO, CONFIG["poll_seconds"], CONFIG["sandbox_image"])

    while not stopping:
        issue = None
        try:
            issues = gl.todo_issues(CONFIG["group"])
            if issues:
                issue = issues[0]
                handle(gl, issue)
                continue  # next issue right away
        except Exception as err:  # keep polling; one bad issue or a GitLab hiccup must not stop the factory
            log.exception("poll/run failed")
            if issue is not None:
                try:
                    gl.comment(issue, f"🤖 Interner Fehler im Dispatcher: `{err}`. Zum erneuten Versuch wieder `ai::todo` setzen.")
                    gl.set_labels(issue, add=[LABEL_FAILED], remove=[LABEL_RUNNING, LABEL_TODO])
                except Exception:
                    log.exception("could not mark %s as failed", issue.get("references", {}).get("full"))
        for _ in range(CONFIG["poll_seconds"]):
            if stopping:
                break
            time.sleep(1)


if __name__ == "__main__":
    main()
