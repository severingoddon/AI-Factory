# Sandbox image for the AI Factory: Pi coding agent, headless, in an OpenShell sandbox on Kubernetes.
# Derived from pidev's Dockerfile.pi (same base, Pi version and tools). Not included: the computer
# extension (no virtual desktop in the cluster), sparkanalyzer (TUI footer only) and the clipboard shim.
FROM node:24-bookworm-slim

ARG PI_VERSION=1.4.0

RUN apt-get update \
    && apt-get install -y --no-install-recommends bash ca-certificates curl git jq ripgrep fd-find python3 python3-pip python3-venv \
    && ln -s /usr/bin/fdfind /usr/local/bin/fd \
    && rm -rf /var/lib/apt/lists/*

RUN npm install -g --ignore-scripts "@earendil-works/pi-coding-agent@${PI_VERSION}"

# Extensions (loaded via FACTORY_EXTENSIONS). No model profiles: pi-factory detects the served model at start.
COPY extensions /usr/local/share/pi/extensions
COPY bin/pi-factory.mjs /usr/local/bin/pi-factory
RUN chmod 755 /usr/local/bin/pi-factory

# Git: credential helper for the homelab GitLab (token via OpenShell provider placeholder)
COPY gitconfig /etc/gitconfig
COPY gitignore /etc/gitignore

# The Kubernetes driver runs the agent with its own UID (10001 by default), not as `node`.
# Only /sandbox and /tmp are writable, so everything that writes goes there.
ENV HOME=/tmp \
    PI_CODING_AGENT_DIR=/tmp/pi-agent \
    npm_config_cache=/tmp/.npm \
    PIP_CACHE_DIR=/tmp/.pip-cache \
    GIT_CONFIG_GLOBAL=/tmp/.gitconfig \
    PYTHONDONTWRITEBYTECODE=1

# Cluster services for the web extension (homelab-deployments/ai-factory, fixed ClusterIPs) and
# the telemetry extension (factory-view, homelab-deployments/factory-view), loaded by default.
# Memory is not used in the cluster.
# The orchestrator gets web + subagent + telemetry, subagents web + telemetry (no subagents).
ENV PIDEV_SEARXNG_URL=http://10.96.250.10:8080 \
    PIDEV_FETCH_URL=http://10.96.250.11:8080 \
    FACTORY_VIEW_URL=http://10.96.250.12:8080 \
    FACTORY_EXTENSIONS=web,subagent,telemetry \
    FACTORY_SUBAGENT_EXTENSIONS=web,telemetry

# Commits are made as the GitLab bot user "factory" (provider pi-homelab-gitlab)
ENV GIT_AUTHOR_NAME="AI Factory" \
    GIT_AUTHOR_EMAIL=factory@homelab.lan \
    GIT_COMMITTER_NAME="AI Factory" \
    GIT_COMMITTER_EMAIL=factory@homelab.lan

WORKDIR /sandbox
