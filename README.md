# AI Factory: from GitLab issue to running app, fully self-hosted

**Describe an app in a GitLab issue. An autonomous coding agent builds it in a sandbox on a Kubernetes cluster, opens a merge request, and after one click on "Merge" the app is live. Model, code and data never leave the homelab.**

![Kubernetes](https://img.shields.io/badge/Kubernetes-Talos-326CE5?logo=kubernetes&logoColor=white)
![Sandbox](https://img.shields.io/badge/sandbox-NVIDIA%20OpenShell-76B900?logo=nvidia)
![LLM](https://img.shields.io/badge/LLM-local%20on%20DGX%20Spark-76B900)
![Agent](https://img.shields.io/badge/agent-Pi-6E56CF)
![GitLab](https://img.shields.io/badge/CI-GitLab-FC6D26?logo=gitlab&logoColor=white)
![ArgoCD](https://img.shields.io/badge/CD-Argo%20CD-EF7B4D?logo=argo&logoColor=white)
![Python](https://img.shields.io/badge/Python-stdlib-3776AB?logo=python&logoColor=white)
![License: MIT](https://img.shields.io/badge/license-MIT-blue)

AI Factory turns the issue tracker into the interface to a small AI software team: one orchestrating agent that plans the work and hands it to up to ten subagents. It is the cluster version of [pidev](https://github.com/severingoddon/coding-agent), a sandboxed, self-hosted coding agent: instead of running on a laptop, every task gets its own fresh sandbox in Kubernetes, and the result goes straight into the normal Git workflow.

```mermaid
flowchart LR
  A["📝 Issue<br/>'Build me a shopping list app'"] --> B["🤖 Agent<br/>writes, tests, pushes"]
  B --> C["🔀 Merge request<br/>with summary"]
  C --> D["👤 Human review<br/>Merge"]
  D --> E["🚀 Live app<br/>URL in GitLab"]
```

## In short

- **What it does.** A plain-language issue such as *"a small shopping list app where items can be added and checked off"* becomes a working web app with backend, database, container image and deployment within minutes (the example below took 5.5 minutes).
- **Who stays in control.** The agent can propose, never ship. Every change reaches production only through a merge request that a human merges.
- **Where it runs.** On own hardware: a five-node Kubernetes cluster on small office PCs and an NVIDIA DGX Spark for the language model. No cloud AI service, no per-token cost, no source code with a third party.
- **Why it is safe to let an agent loose.** The agent runs in an NVIDIA OpenShell sandbox with default-deny network and filesystem rules. It never sees the real GitLab token, cannot merge, cannot push to `main` and cannot delete anything.

## Example run

Issue in project `ai-factory`, label `ai::todo`:

> **Shopping list**
> A small web app for a shared shopping list: add items, check them off, delete them. The list must survive restarts.

What happened, without human involvement until the merge:

| Step | Event |
|---|---|
| 1 | The dispatcher picks up the issue, sets `ai::running` and starts a sandbox |
| 2 | The agent comments on the issue with a short plan: Node.js server, SQLite, one page to add, check off and delete items |
| 3 | It creates the GitLab project, writes server, UI, Dockerfile, CI file and deployment values, runs and tests the app inside the sandbox, pushes early and opens a draft merge request |
| 4 | After 5.5 minutes the merge request is ready (`ai::review`), the report is on the issue, the sandbox is deleted |
| 5 | *Merge.* CI builds the image, Argo CD deploys it with a persistent volume, the app URL appears in GitLab under *Environments* |

Follow-up work uses the same loop: comment on the issue (*"also show how many items are open"*), set `ai::todo` again, and the agent continues on the same branch and merge request. Features for an existing app are filed as issues in that app's own project.

## Highlights

| | |
|---|---|
| **Issue-driven** | GitLab issues with scoped labels are the whole user interface: `ai::todo` → `ai::running` → `ai::review` / `ai::question` / `ai::failed`. |
| **Local inference** | Whatever runs on the NVIDIA DGX Spark: engine (vLLM, Basalt, SGLang, ...) and model change often. Nothing about the model is configured: every run asks the OpenAI-compatible endpoint what it serves and probes context length, image input and how thinking is switched. |
| **Orchestrator and subagents** | The agent that picks up an issue only plans, delegates, merges and talks to GitLab. The work is done by subagents with a fresh context, at most 10 at the same time, each in its own git worktree, with a thinking effort chosen per task. |
| **One sandbox per task** | Every run gets a fresh NVIDIA OpenShell sandbox (two pods: policy proxy and agent), deleted afterwards. Nothing carries over between runs except what is in Git. |
| **Default-deny guardrails** | Landlock filesystem rules, per-binary network allowlist, HTTP method and path rules for the GitLab API, credential injection by the proxy. |
| **Human in the loop** | The agent opens merge requests; only a human can merge. |
| **Merge = deploy** | A merge to `main` builds the image and Argo CD deploys it. No deployment repo, no manual step. The live URL is shown in GitLab. |
| **Apps with state** | Apps that store data get SQLite on a replicated Longhorn volume that survives restarts and redeploys. |
| **Focused agent** | The prompt enforces the smallest solution that does exactly what was asked, early and frequent pushes, a draft MR first and a 45-minute budget. |
| **Live view** | **factory-view**, a small web app in the cluster, shows every run as a graph of the orchestrator and its subagents: who is thinking, which tool runs, who is done, with a timeline and replay. `bin/factory-watch` streams the full transcript to a terminal. |
| **Small footprint** | The dispatcher is ~500 lines of Python standard library. Everything else is configuration of existing open-source tools. |


![factory-view: an orchestrator with five subagents working in parallel](docs/factory-view.png)

*factory-view during a run: the orchestrator waits for five subagents, packets flow on active edges, `docs` is running a tool. Details in [`view/`](view/README.md).*

## How it works

1. **Issue.** An issue with label `ai::todo` is created:
   - in `homelab-apps/ai-factory` → **new app**,
   - in an existing project of the `homelab-apps` group → **change** to that app.
2. **Pickup.** The dispatcher polls GitLab every 60 s, takes the oldest `ai::todo` issue (one run at a time) and sets `ai::running`.
3. **Sandbox.** It asks the OpenShell gateway for a sandbox with the agent image, the sandbox policy and two providers (LLM endpoint, GitLab access), and passes the issue and the discussion as the task.
4. **Agent works.** Pi, as orchestrator, first comments on the issue what it is going to build. Then it creates the project (new app) or checks out the existing one, splits the work into tasks and hands them to subagents (parallel where independent, each on a local branch in its own worktree). It merges their branches, has them test and fix, and pushes to branch `ai-issue-<n>`. Web search and page fetch come from services in the cluster.
5. **Merge request.** Pi opens the merge request and ends with a machine-readable `RESULT:` line. The dispatcher posts the agent's report on the issue, sets `ai::review` (or `ai::question` / `ai::failed`) and deletes the sandbox.
6. **Review and merge.** A human reviews and merges. The bot account cannot.
7. **CI** builds the image `apps/<app>:<commit-sha>`, pushes it to the cluster registry and registers the app URL as GitLab environment `production`.
8. **Argo CD** discovers the new commit on `main` within 30 s through an ApplicationSet and deploys it.

```mermaid
sequenceDiagram
  actor Dev as Developer
  participant GL as GitLab
  participant D as Dispatcher
  participant OS as OpenShell gateway
  participant SB as Sandbox (Pi)
  participant SP as DGX Spark
  participant CI as GitLab CI
  participant AR as Argo CD

  Dev->>GL: issue with label ai::todo
  D->>GL: poll every 60 s
  D->>GL: label ai::running
  D->>OS: create sandbox (image, policy, providers)
  OS->>SB: start proxy + agent pod
  SB->>GL: comment "I am building …"
  loop until done (max. 45 min)
    SB->>SP: LLM requests
    SB->>SB: write code, run, test
    SB->>GL: push branch ai-issue-n, draft MR
  end
  SB-->>D: RESULT: MR <url>
  D->>GL: report, label ai::review
  D->>OS: delete sandbox
  Dev->>GL: review + merge
  GL->>CI: pipeline on main
  CI->>CI: build + push image apps/app:sha
  CI->>GL: environment production = app URL
  AR->>GL: poll: projects with deploy/values.yaml
  AR->>AR: sync Application app-name (image tag = sha)
```

## Architecture

```mermaid
flowchart LR
  DEV([Developer])

  subgraph GITLAB["GitLab CE (LXC on Proxmox)"]
    ISSUES["Issues<br/>ai::todo / running / review"]
    REPOS["homelab-apps/*<br/>code + deploy/values.yaml"]
    RUNNER["CI runner"]
  end

  subgraph CLUSTER["Kubernetes cluster (Talos)"]
    subgraph NSAF["ns ai-factory"]
      DISP["dispatcher"]
      SX["SearXNG"]
      FE["fetch"]
    end
    subgraph NSOS["ns openshell"]
      GW["OpenShell gateway"]
      SUP["sandbox supervisor<br/>policy proxy"]
      AG["sandbox agent<br/>Pi"]
    end
    subgraph NSARGO["ns argocd"]
      AS["ApplicationSet<br/>homelab-apps"]
    end
    REG["container registry"]
    APP["one namespace per app<br/>Deployment + Service<br/>(+ Longhorn volume)"]
  end

  SPARK["NVIDIA DGX Spark<br/>OpenAI-compatible LLM"]
  NET(("Internet"))

  DEV -- "issue / merge" --> ISSUES
  DISP -- "poll, labels, comments" --> ISSUES
  DISP -- "create / delete sandbox" --> GW
  GW --> SUP & AG
  AG -- "all traffic" --> SUP
  SUP -- "LLM" --> SPARK
  SUP -- "git + API, token injected" --> REPOS
  SUP -- "search / fetch" --> SX & FE
  SX & FE --> NET
  REPOS -- "merge to main" --> RUNNER
  RUNNER -- "image" --> REG
  AS -- "discover repos" --> REPOS
  AS -- "deploy" --> APP
  APP -- "pull" --> REG
```

### Components

| Component | Role | Code / config |
|---|---|---|
| **Dispatcher** | Polls `ai::todo`, builds the agent prompt from issue and discussion, runs the sandbox through the OpenShell CLI, parses the result, posts the report, sets labels, cleans up orphaned sandboxes after restarts | `dispatcher/dispatcher.py` (prompt: `build_prompt`) |
| **Sandbox image** | Pi coding agent, extensions `web` (search and fetch), `subagent` (orchestration, limit, worktrees) and `telemetry` (short events for factory-view), start script `pi-factory` that detects the served model and its capabilities and starts Pi headless | `sandbox/` |
| **Sandbox policy** | Filesystem (Landlock) and network allowlist per binary | `policies/sandbox-policy.yaml` |
| **Providers** | `pi-spark` (LLM endpoint), `pi-homelab-gitlab` (GitLab as bot user, token injected by the proxy, API rules per method and path) | `policies/pi-*.yaml` |
| **factory-view** | Live view: collects the telemetry events of all agents and the dispatcher's run start/end, keeps the last 200 runs, serves a web UI with graph, timeline and replay | `view/` |
| **SearXNG + fetch** | Private web search, and page → Markdown conversion with an SSRF guard | `fetch/` |
| **OpenShell gateway** | Creates sandboxes as pods (Kubernetes driver, agent-sandbox CRD) | Helm chart from NVIDIA |
| **ApplicationSet** | One Argo CD application per project that contains `deploy/values.yaml`, using a shared Helm chart | Argo CD config repo |

### Infrastructure

| Layer | What |
|---|---|
| Compute | 6 × HP EliteDesk 800 G2 mini PCs (i5-6500T) with Proxmox: Talos Kubernetes with 1 control plane and 4 workers, the sixth box runs GitLab and the CI runner |
| Inference | NVIDIA DGX Spark, any OpenAI-compatible engine on port 8000, at least 10 concurrent requests (`max_num_seqs` / `max-running`) |
| Storage | Longhorn, replicated across the workers |
| Networking | Flannel plus `kube-network-policies` to enforce NetworkPolicies |
| Delivery | GitLab CE with shell runner, in-cluster registry, Argo CD (app of apps + ApplicationSet) |

## Security model

An autonomous agent with shell access and Git credentials is only acceptable with hard limits that do not depend on the model behaving well.

| Layer | Limit |
|---|---|
| **GitLab account** | The bot user is Developer in one group only: it can create projects, push branches and open merge requests. It cannot merge and cannot push to `main` (except the first commit of a new, empty project). |
| **Sandbox network** | Default deny. Allowed: the LLM endpoint, GitLab (read, create project, merge requests and comments; no DELETE, no merge), the in-cluster search services, `POST /events` to factory-view (write-only), PyPI, npm and GitHub read-only. Each rule is bound to specific binaries. |
| **Sandbox filesystem** | Landlock: writable only `/sandbox` and `/tmp`, system paths read-only. Runs as an unprivileged user with seccomp. |
| **Secrets** | Inside the sandbox the GitLab token is a placeholder. The OpenShell proxy replaces it on the way out, so the agent cannot print, copy or exfiltrate it. |
| **Cluster** | NetworkPolicies are enforced. The search services can reach only the public internet, not the LAN. The dispatcher may talk only to DNS, GitLab and the OpenShell gateway. |
| **Deployment** | Argo CD project for generated apps: only Deployment, Service and PersistentVolumeClaim, no system namespaces. Containers run as non-root with a read-only root filesystem. |
| **Human review** | Every change goes through a merge. `Dockerfile` and `.gitlab-ci.yml` deserve the closest look, because they run on the CI runner after the merge. |

## Deploying an app

Every project in the `homelab-apps` group that contains `deploy/values.yaml` is deployed automatically. The file is the whole deployment configuration:

```yaml
port: 8080              # port in the container
healthPath: /healthz    # returns 200 when healthy
service:
  nodePort: 31019       # convention: 31000 + GitLab project id
persistence:            # optional: Longhorn volume at /data (e.g. SQLite),
  enabled: true         # survives restarts and redeploys
  size: 1Gi
```

- **Image tag** = 8-character commit SHA of `main`, exactly what CI pushes. Argo CD gets the SHA from the ApplicationSet generator, so no image updater and no deployment repo are needed.
- **Runtime contract:** UID 10001, read-only root filesystem, writable `/tmp` (wiped on restart) and `/data` (with persistence).
- **Removing** `deploy/values.yaml` removes the app. The data volume is kept.
- **Out of scope:** separate database servers, multiple containers, ingress, secrets. Such apps use a classic deployment repository.

The agent adds `deploy/values.yaml`, the CI file and the port convention to every new app on its own.

## Operations

| Task | How |
|---|---|
| Watch a run live | factory-view in the browser (all agents as a graph), or `bin/factory-watch` for the full transcript (`-a` for unshortened output) |
| Change the agent's behaviour | Edit `build_prompt` in `dispatcher/dispatcher.py`, push (CI builds the image), set the new tag in the deployment values. Roll out only while no run is active. |
| Stop a run | `openshell sandbox delete <sandbox>` from the dispatcher pod |
| Limits | One run at a time, 45 minutes per run, then the sandbox is deleted (pushed work survives in the MR). At most `MAX_SUBAGENTS` (10) subagents at the same time, 20 minutes each by default |
| Check the model detection | `pi-factory --discover` in a sandbox (or locally with `FACTORY_LLM_URL`) prints the detected model entry; `FACTORY_MODEL_JSON` overrides single fields if a detection is wrong |
| Publish this repository | `bin/publish-github` mirrors the internal GitLab repository to GitHub with host names, IPs and e-mail addresses replaced, and refuses to push if a denylist check or `gitleaks` finds anything |

## Lessons learned

- **The OpenShell proxy drops paths containing `%2F`.** The agent addresses GitLab projects by numeric ID and uses branch names without slashes.
- **A Developer cannot use `initialize_with_readme`.** The group allows Developers the first push into an empty project instead.
- **`pi -p` waits for stdin.** Headless runs need a closed stdin.
- **The OpenShell CLI needs an `ssh` client** to attach to a sandbox.
- **Scope has to be prompted explicitly.** The first versions built far more than asked and pushed nothing until the end. Time budget, early draft MR and "smallest solution" fixed both.

## Repository layout

| Path | Content |
|---|---|
| `dispatcher/` | Dispatcher (Python standard library) and its image (OpenShell CLI, ssh) |
| `sandbox/` | Agent image: Pi, extensions, `pi-factory` |
| `policies/` | OpenShell sandbox policy and provider profiles |
| `fetch/` | Page fetch service (from pidev) |
| `view/` | factory-view: live view of the runs (collector and web UI) |
| `bin/factory-watch` | Live view of a running agent |
| `bin/publish-github` | Scrubbed mirror to GitHub |
| `.gitlab-ci.yml` | Builds the dispatcher, sandbox, fetch and view images |

The Kubernetes manifests (Helm chart for dispatcher, SearXNG, fetch and factory-view, the OpenShell installation and the Argo CD ApplicationSet) live in separate infrastructure repositories.

## Related

- [pidev](https://github.com/severingoddon/coding-agent): the same agent setup for local use on a Mac, with long-term memory and computer use.
- [Pi coding agent](https://www.npmjs.com/package/@earendil-works/pi-coding-agent)
- [NVIDIA OpenShell](https://github.com/NVIDIA/OpenShell)

## License

[MIT](LICENSE)
