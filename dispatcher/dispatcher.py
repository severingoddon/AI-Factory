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
    "registry": env("REGISTRY", "registry.homelab.lan:30500"),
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


def run_sandbox(name: str, prompt: str) -> tuple[int | None, str]:
    """Runs Pi headless in a fresh sandbox and returns (exit code or None on timeout, output)."""
    cmd = ["openshell", "-g", CONFIG["gateway"], "sandbox", "create", "--name", name, "--no-keep",
           "--from", CONFIG["sandbox_image"], "--policy", CONFIG["policy"]]
    for p in CONFIG["providers"]:
        cmd += ["--provider", p]
    cmd += ["--", "pi-factory", "--thinking", CONFIG["thinking"], "-p", prompt]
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


# --------------------------------------------------------------------------- prompt


NEW_APP_CI = """stages:
  - build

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
"""


def build_prompt(issue: dict, project: dict, notes: list[dict], new_app: bool) -> str:
    branch = f"ai-issue-{issue['iid']}"
    discussion = "\n\n".join(
        f"--- comment by {n['author']['username']} ({n['created_at'][:16].replace('T', ' ')}):\n{n['body']}"
        for n in notes if not n.get("system")
    ) or "(no comments)"

    common = f"""You are the AI Factory agent. You work alone and autonomously; nobody can answer during the run.

## Environment
- Homelab GitLab: http://gitlab.homelab.lan, you act as bot user "{CONFIG['bot_username']}" (Developer in group "{CONFIG['group']}").
- API: http://gitlab.homelab.lan/api/v4 with header "PRIVATE-TOKEN: $HOMELAB_GITLAB_TOKEN" (env var). git over HTTP has credentials already.
- Tools: bash, git, curl, jq, python3, node/npm, web_search and web_fetch for documentation.
- Work in /sandbox. The sandbox is deleted after this run; only what you push survives.

## Hard rules
- Address projects by numeric id in API URLs. Never put %2F (encoded slash) into a URL, it is blocked.
- Branch names must not contain a slash. Use the branch "{branch}".
- You cannot push to main (except the very first commit of an empty project) and you cannot merge. Every change goes through a merge request; the owner reviews and merges.
- If the branch "{branch}" already exists, check it out and continue there; update the existing merge request instead of opening a new one (find it via GET /projects/<id>/merge_requests?source_branch={branch}&state=opened).
- Build and test what you write before you push (run it, run its tests). Do not push secrets.
- Commit messages, merge request title and description in English. The MR description explains what was done and how to try it, and contains "Closes {issue['references']['full']}".
- Your final report (the last thing you write) is posted as a comment on the issue: write it in the language of the issue. If that is German, use Swiss spelling (ss, never ß) and real umlauts (ä, ö, ü).

## Result line
End your final report with exactly one line in one of these forms:
RESULT: MR <url of the merge request>
RESULT: QUESTION <the question you need answered, if the request is too unclear to build anything sensible>
RESULT: FAILED <short reason>
"""

    if new_app:
        task = f"""## Task: build a new app
The issue below, filed in the factory project, asks for a new application.
1. Choose a short, lowercase project path (letters, digits, dashes) that fits the app and does not exist yet in group "{CONFIG['group']}" (namespace id {project['namespace']['id']}).
   If a previous run already created the project (see the comments), reuse it.
2. Create the project via POST /projects with name, path, namespace_id, visibility=private, a one-line description. Do NOT use initialize_with_readme.
3. Clone it, push a first commit with only a README.md (title and one sentence) to main.
4. Create branch "{branch}", build the app there: source, README with usage, a Dockerfile, and a .gitlab-ci.yml in this homelab style:
```
{NEW_APP_CI.format(registry=CONFIG['registry'])}```
   Prefer a simple, dependency-light stack. If the app has a web UI, serve it on port 8080 from the container.
5. Push the branch and open a merge request into main.
Deployment to the cluster (homelab-deployments, ArgoCD) is not your job; mention in the MR description that it still needs a deployment.
"""
    else:
        task = f"""## Task: change an existing project
Project: {project['path_with_namespace']} (id {project['id']}), default branch "{project.get('default_branch') or 'main'}", clone URL {project['http_url_to_repo']}.
1. Clone it into /sandbox, read the code and its README first.
2. Create (or continue) the branch "{branch}" and implement what the issue asks for, following the existing style.
3. Push the branch and open (or update) the merge request into the default branch.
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

    gl.set_labels(issue, add=[LABEL_RUNNING], remove=[LABEL_TODO, LABEL_REVIEW, LABEL_QUESTION, LABEL_FAILED])
    gl.comment(issue, f"🤖 Übernommen. Der Agent arbeitet in der Sandbox `{name}` "
                      f"({'neue App' if new_app else 'Änderung an diesem Projekt'}, Branch `ai-issue-{issue['iid']}`).")

    notes = [n for n in gl.notes(issue) if n["author"]["username"] != CONFIG["bot_username"] or not n["body"].startswith("🤖 Übernommen")]
    prompt = build_prompt(issue, project, notes, new_app)

    started = time.monotonic()
    code, output = run_sandbox(name, prompt)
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

    label = {"MR": LABEL_REVIEW, "QUESTION": LABEL_QUESTION}.get(kind, LABEL_FAILED)
    footer = {
        "MR": "Bitte reviewen und mergen. Für Änderungen: kommentieren und wieder `ai::todo` setzen.",
        "QUESTION": "Bitte als Kommentar antworten und danach wieder `ai::todo` setzen.",
    }.get(kind, f"Fehlgeschlagen: {detail}. Zum erneuten Versuch wieder `ai::todo` setzen.")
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
