# AI Factory dispatcher: polls GitLab for ai::todo issues and runs Pi in OpenShell sandboxes.
# Build context is the repo root (the sandbox policy from policies/ is baked in).
FROM python:3.13-slim-bookworm

# The CLI attaches to a sandbox through the system ssh client (ProxyCommand: openshell ssh-proxy).
# Without it, `sandbox create -- <cmd>` fails with "No such file or directory (os error 2)".
RUN apt-get update \
    && apt-get install -y --no-install-recommends openssh-client \
    && rm -rf /var/lib/apt/lists/*

# OpenShell CLI, static musl build, same version as the gateway (chart 0.1.7)
ARG OPENSHELL_VERSION=0.1.7
ARG OPENSHELL_SHA256=5c1adfcae797eac9b2e8b9280c66c1f75e4e84d9e31ce6938c5b994314ef6098
ADD https://github.com/NVIDIA/OpenShell/releases/download/v${OPENSHELL_VERSION}/openshell-x86_64-unknown-linux-musl.tar.gz /tmp/openshell.tar.gz
RUN echo "${OPENSHELL_SHA256}  /tmp/openshell.tar.gz" | sha256sum -c - \
    && tar -xzf /tmp/openshell.tar.gz -C /tmp \
    && install -m 0755 "$(find /tmp -type f -name openshell | head -1)" /usr/local/bin/openshell \
    && rm -rf /tmp/openshell* \
    && openshell --version

RUN useradd --uid 10001 --create-home --home-dir /home/app app
WORKDIR /app
COPY policies /app/policies
COPY dispatcher/dispatcher.py /app/dispatcher.py

USER 10001
ENV HOME=/home/app PYTHONUNBUFFERED=1
CMD ["python", "/app/dispatcher.py"]
