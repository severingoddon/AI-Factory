# AI Factory

GitLab issue in, running app out, on my own hardware.

I write an issue with the label `ai::todo`. A dispatcher in my Kubernetes cluster picks it up and
starts an OpenShell sandbox with the Pi coding agent (the [pidev](../../pidev) setup, without the
virtual desktop). The agent builds the app with a model on my DGX Spark, comments on the issue and
opens a merge request. I merge, and ArgoCD deploys the app to the cluster.

## Hardware

| What | Where |
|---|---|
| Kubernetes (Talos) | 6× HP EliteDesk 800 G2 DM with Proxmox: 1 control plane + 4 workers (VMs), 6th box runs GitLab and the CI runner (LXC) |
| Inference | NVIDIA DGX Spark, vLLM, `nvidia/Qwen3.8-Flash-Next-FP4-Local` (262k context), OpenAI-compatible API on `192.0.2.28:8000` |
| Git, CI, registry | GitLab CE (`gitlab.homelab.lan`), shell runner with Docker, registry `registry.homelab.lan:30500` in the cluster |

## Flow

1. **Issue.** I create an issue with label `ai::todo`:
   - in `homelab-apps/ai-factory` → **new app**,
   - in an app project of `homelab-apps` → **change** to that app.
2. **Pickup.** The dispatcher polls GitLab every 60 s, takes the oldest `ai::todo` issue (one at a time) and sets `ai::running`.
3. **Sandbox.** It starts an OpenShell sandbox in the cluster (two pods: supervisor with the policy proxy, agent with Pi) and gives Pi the issue as its task.
4. **Agent works.** Pi first comments on the issue what it is going to build. Then it creates the project (new app), writes the code, tests it and pushes to branch `ai-issue-<n>`. The model runs on the Spark; web search and page fetch come from services in the cluster.
5. **Merge request.** Pi opens the MR. The dispatcher posts Pi's report on the issue and sets `ai::review` (or `ai::question` / `ai::failed`). The sandbox is deleted.
6. **I merge.** Only I can merge; the bot cannot push to `main`.
7. **CI** builds the image `apps/<app>:<commit-sha>` and registers the URL as GitLab environment `production` (link in the MR and under *Operate → Environments*).
8. **ArgoCD** (ApplicationSet `homelab-apps`) sees the new commit on `main` within 30 s and deploys it. The app runs at `http://192.0.2.202:<nodePort>`.

Follow-up: comment on the issue and set `ai::todo` again. The next run reads the discussion and continues on the same branch and MR.

```mermaid
sequenceDiagram
  actor Me
  participant GL as GitLab
  participant D as Dispatcher
  participant OS as OpenShell gateway
  participant SB as Sandbox (Pi)
  participant SP as DGX Spark
  participant CI as GitLab CI
  participant REG as Registry
  participant AR as ArgoCD

  Me->>GL: issue with label ai::todo
  D->>GL: poll (60 s): ai::todo issues?
  D->>GL: label ai::running
  D->>OS: sandbox create (image, policy, providers)
  OS->>SB: supervisor + agent pod
  SB->>GL: comment "I am building …"
  loop until done
    SB->>SP: LLM requests
    SB->>SB: write code, run tests
  end
  SB->>GL: create project, push branch ai-issue-n, open MR
  D->>GL: post report, label ai::review
  D->>OS: delete sandbox
  Me->>GL: merge MR
  GL->>CI: pipeline on main
  CI->>REG: push apps/app:sha
  CI->>GL: environment production = URL
  AR->>GL: poll (30 s): projects with deploy/values.yaml, latest commit
  AR->>AR: Application app-name, image tag = sha
  AR->>REG: pod pulls image, app runs
```

## Architecture

```mermaid
flowchart LR
  ME([Me])

  subgraph GITLAB["GitLab (LXC on Proxmox)"]
    ISSUES["Issues<br/>ai::todo / running / review"]
    REPOS["homelab-apps/*<br/>code + deploy/values.yaml"]
    RUNNER["CI runner (Docker)"]
  end

  subgraph CLUSTER["Talos Kubernetes cluster"]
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
    REG["registry"]
    APP["ns of the app<br/>Deployment + Service<br/>(+ volume /data)"]
  end

  SPARK["DGX Spark<br/>vLLM Qwen3.8"]
  NET(("Internet"))

  ME -- "issue / merge" --> ISSUES
  DISP -- "poll, labels, comments" --> ISSUES
  DISP -- "create / delete sandbox" --> GW
  GW --> SUP & AG
  AG -- "all traffic" --> SUP
  SUP -- "LLM" --> SPARK
  SUP -- "git, API (token injected)" --> REPOS
  SUP -- "web_search / web_fetch" --> SX & FE
  SX & FE --> NET
  REPOS -- "merge to main" --> RUNNER
  RUNNER -- "image" --> REG
  AS -- "poll repos" --> REPOS
  AS -- "deploy" --> APP
  APP -- "pull image" --> REG
```

## Components

| Component | What it does | Code / config | Runs in |
|---|---|---|---|
| Dispatcher | Polls `ai::todo`, builds the agent prompt, runs the sandbox, posts the report, sets labels | `dispatcher/dispatcher.py` (prompt: `build_prompt`) | ns `ai-factory` |
| Sandbox image | Pi 1.4.0, extension `web`, model profiles, start script `pi-factory` | `sandbox/` | ns `openshell` (per run) |
| Sandbox policy | Filesystem (Landlock) and network allowlist per binary | `policies/sandbox-policy.yaml` | OpenShell |
| Providers | `pi-spark` (LLM endpoint), `pi-homelab-gitlab` (GitLab as bot `factory`, token injected by the proxy) | `policies/pi-*.yaml` | OpenShell gateway |
| SearXNG, fetch | Web search and page → Markdown for the agent | `fetch/`, chart `homelab-deployments/ai-factory` | ns `ai-factory` |
| OpenShell gateway | Creates sandboxes as pods (Kubernetes driver) | app `openshell` in `infrastructure/argocd-apps` | ns `openshell` |
| ApplicationSet `homelab-apps` | One ArgoCD app per project with `deploy/values.yaml` | `infrastructure/argocd-apps`: `helm/argocd-apps/templates/appsets/`, chart `charts/homelab-app` | ns `argocd` |

## Deploying an app

A project in `homelab-apps` is deployed automatically when it contains `deploy/values.yaml`:

```yaml
port: 8080              # port in the container
healthPath: /healthz    # returns 200 when healthy
service:
  nodePort: 31019       # convention: 31000 + GitLab project id → http://192.0.2.202:31019
persistence:            # optional: Longhorn volume at /data (e.g. SQLite), survives restarts and deploys
  enabled: true
  size: 1Gi
```

- Image tag = 8-char commit SHA of `main` (= what CI pushes). No deployment repo, no image updater.
- The container runs as UID 10001 with a read-only root filesystem; writable are `/tmp` (wiped) and `/data` (with persistence).
- Removing `deploy/values.yaml` removes the app; the data volume is kept.
- Not covered: separate databases (Postgres), several containers, ingress, secrets. Such apps use the classic way (own repo in `homelab-deployments`).

The agent adds `deploy/values.yaml`, the CI file with the `environment-url` job and the port convention to every new app.

## Guardrails

| Layer | Limit |
|---|---|
| GitLab | Bot `factory` is Developer in `homelab-apps` only: can create projects, push branches, open MRs; cannot push to `main` (except the first commit of an empty project) or merge |
| Sandbox network | Default deny. Allowed: Spark, GitLab (API limited to read, create project, MR, comments; no DELETE, no merge), SearXNG/fetch, PyPI, npm, GitHub read |
| Sandbox secrets | GitLab token is a placeholder inside the sandbox; the OpenShell proxy injects it |
| Cluster | NetworkPolicies enforced (`kube-network-policies`); fetch/SearXNG reach only the public internet |
| Deployment | AppProject `homelab-apps`: only Deployment, Service, PVC; no system or infra namespaces |
| Me | Every change goes through my merge. Review `.gitlab-ci.yml` and `Dockerfile`: they run on the CI runner after the merge |

## Operations

| Task | How |
|---|---|
| Watch a run live | `bin/factory-watch` (thinking, tool calls, results; `-a` unshortened) |
| Change the agent's behaviour | `dispatcher/dispatcher.py` → push (CI builds the image) → set the tag in `homelab-deployments/ai-factory/settings/dev/home/home-ai-factory-helm-values.yaml`. Only when no agent is running: a dispatcher restart aborts the run |
| Stop a run | `kubectl -n ai-factory exec deploy/dispatcher -- openshell -g cluster sandbox delete <sandbox>` |
| Limits | One run at a time, 45 min per run, then the sandbox is deleted (pushed work survives in the MR) |

Secrets created by hand (not in git): `ai-factory/factory-gitlab` (bot PAT), `ai-factory/openshell-client-tls` (copy from `openshell`), `ai-factory/searxng`, `openshell/openshell-kek`, `argocd/gitlab-scm-token` (read-only group token for the ApplicationSet).

Known pitfalls:

- The OpenShell proxy drops requests whose path contains `%2F`. The agent uses numeric project IDs and branch names without a slash.
- A Developer cannot use `initialize_with_readme`; group `homelab-apps` allows Developers the first push to an empty project (`developer_can_initial_push`).
- The OpenShell CLI in the dispatcher needs `ssh`; `pi -p` needs a closed stdin.

## Repository layout

| Path | Content |
|---|---|
| `dispatcher/` | Dispatcher (Python, stdlib) and its Dockerfile (OpenShell CLI, ssh) |
| `sandbox/` | Sandbox image: Pi, extensions, model profiles, `pi-factory` |
| `policies/` | OpenShell sandbox policy and provider profiles |
| `fetch/` | Page fetch service (from pidev) |
| `bin/factory-watch` | Live view of a running agent |
| `.gitlab-ci.yml` | Builds the dispatcher, sandbox and fetch images |
