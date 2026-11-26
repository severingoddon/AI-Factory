# AI Factory

Write a GitLab issue ("build me a small app that does X", "add feature Y to app Z"), and a Pi
coding agent picks it up, works in an OpenShell sandbox in the homelab cluster and opens a merge
request. Inference runs on the DGX Spark. It is a cluster version of
[pidev](../../pidev) without the virtual desktop.

## Status

OpenShell gateway with the Kubernetes driver runs in the cluster (app `openshell` in
`infrastructure/argocd-apps`). SearXNG and the fetch service run in namespace `ai-factory`
(`homelab-deployments/ai-factory`), the sandbox reaches them via the `web` extension. Memory is not
used in the cluster. This repo builds the sandbox and fetch images. The dispatcher (issue → sandbox)
does not exist yet.

## Layout

| Path | Purpose |
|---|---|
| `sandbox/` | Sandbox image: Pi, extensions `web` and `goddonimemory` from pidev, model profiles, `pi-factory` start script |
| `fetch/` | Page fetch service for the `web` extension (copied from pidev/web/fetch), deployed by `homelab-deployments/ai-factory` |
| `policies/` | OpenShell sandbox policy and provider profiles for the homelab gateway |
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
