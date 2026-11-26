# AI Factory

Write a GitLab issue ("build me a small app that does X", "add feature Y to app Z"), and a Pi
coding agent picks it up, works in an OpenShell sandbox in the homelab cluster and opens a merge
request. Inference runs on the DGX Spark. It is a cluster version of
[pidev](../../pidev) without the virtual desktop.

## Status

OpenShell gateway with the Kubernetes driver runs in the cluster (app `openshell` in
`infrastructure/argocd-apps`). SearXNG and the fetch service run in namespace `ai-factory`
(`homelab-deployments/ai-factory`), the sandbox reaches them via the `web` extension. Memory is not
used in the cluster. This repo builds the sandbox, fetch and dispatcher images.

## How to use it

1. Open an issue with label `ai::todo`:
   - in **this project** (`homelab-apps/ai-factory`) to get a **new app**,
   - in **an app project** of `homelab-apps` to get a **change** to that app.
2. The dispatcher sets `ai::running`, the agent works, then the issue gets a comment and:
   - `ai::review`: merge request is open (branch `ai-issue-<iid>`), review and merge it,
   - `ai::question`: the agent needs an answer; reply and set `ai::todo` again,
   - `ai::failed`: no result; read the comment, set `ai::todo` to retry.
3. Follow-ups: comment on the issue and set `ai::todo` again. The next run reads the whole
   discussion and continues on the same branch and merge request.

One run at a time, time limit 45 minutes.

**Watch a run live** (from the Mac, needs `kubectl`): `bin/factory-watch` shows Pi's thinking,
tool calls and results as they happen, `-a` without shortening. Read-only; Ctrl+C only stops
watching. It follows Pi's session file inside the sandbox.

## Layout

| Path | Purpose |
|---|---|
| `sandbox/` | Sandbox image: Pi, extensions `web` and `goddonimemory` from pidev, model profiles, `pi-factory` start script |
| `fetch/` | Page fetch service for the `web` extension (copied from pidev/web/fetch), deployed by `homelab-deployments/ai-factory` |
| `dispatcher/` | Dispatcher: polls GitLab for `ai::todo` issues, runs Pi in a sandbox per issue, comments the result |
| `bin/factory-watch` | Watch a running agent live (thinking, tool calls, results) |
| `policies/` | OpenShell sandbox policy and provider profiles for the homelab gateway: `pi-spark` (LLM), `pi-homelab-gitlab` (GitLab as bot user `factory`) |
| `.gitlab-ci.yml` | Builds `apps/ai-factory-sandbox:<sha>` and `apps/ai-factory-fetch:<sha>` in `registry.homelab.lan:30500` |

## Try it by hand

```bash
kubectl -n openshell port-forward svc/openshell 18080:8080 &
openshell -g homelab provider profile import -f policies/pi-spark.yaml
openshell -g homelab provider create --name pi-spark --type pi-spark
openshell -g homelab sandbox create --no-keep \
  --from registry.homelab.lan:30500/apps/ai-factory-sandbox:latest \
  --policy policies/sandbox-policy.yaml --provider pi-spark \
  -- pi-factory -p "Write hello.py that prints the current date, run it, show the output."
```

## GitLab access

Pi works in GitLab as bot user `factory`, Developer in `homelab-apps`: it can create projects,
push branches and open merge requests, but not push to `main` or merge. You merge.
The PAT (scopes `api`, `write_repository`, expires 2027-11-26) lives in the OpenShell provider
`pi-homelab-gitlab` and in Secret `ai-factory/factory-gitlab`; the sandbox only sees a
placeholder. The provider profile additionally limits the API to read, create project,
create/update MR and comment (no DELETE, no merge).

Rules the agent prompt must state (found in the first end-to-end test):

- **No `%2F` in URLs.** The OpenShell proxy drops connections whose path contains an encoded
  slash instead of answering 403. So: address projects by numeric ID in API URLs, and use branch
  names without a slash (`ai-issue-42`, not `ai/issue-42`).
- **New projects:** create them empty via the API, then push the first commit (README only) to
  `main`. Group `homelab-apps` allows Developers exactly this initial push
  (`developer_can_initial_push`); `initialize_with_readme` does not work for a Developer.
  Everything after that goes through a merge request.

Verified on 2026-11-26 with `homelab-apps/factory-playground` (MR !1): merge via API → 403 from
the sandbox policy, push to `main` → rejected by GitLab branch protection.
