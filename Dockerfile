FROM node:22-alpine AS deps
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev

# CodexBar CLI (github.com/steipete/CodexBar) for the AI Usage window. Static musl build, pinned and checksum-verified.
# Upgrade = bump both ARGs (sha256 from the release's .tar.gz.sha256 asset); the dashboard only shells out to it.
FROM alpine:3.20 AS codexbar
ARG CODEXBAR_VERSION=0.85.0
ARG CODEXBAR_SHA256=65193fdc78f23d407592318b13b307782aea87721aa4eb25e525aaa7aefe19dc
RUN apk add --no-cache curl \
 && curl -fsSL -o /tmp/codexbar.tgz "https://github.com/steipete/CodexBar/releases/download/v${CODEXBAR_VERSION}/CodexBarCLI-v${CODEXBAR_VERSION}-linux-musl-x86_64.tar.gz" \
 && echo "${CODEXBAR_SHA256}  /tmp/codexbar.tgz" | sha256sum -c - \
 && mkdir -p /opt/codexbar && tar -xzf /tmp/codexbar.tgz -C /opt/codexbar \
 && /opt/codexbar/codexbar --version \
 && find /opt/codexbar -exec touch -h -d @0 {} +

# Official sign-in tools, used only to log accounts in (the same way the CodexBar app relies on them):
# Claude Code (`claude auth login`) and OpenAI Codex (`codex login --device-auth`). Native musl builds from npm,
# pinned and checksum-verified; mtimes normalised so the layer stays identical (cached) across dashboard builds.
FROM alpine:3.20 AS aitools
ARG CLAUDE_CODE_VERSION=2.1.334
ARG CLAUDE_CODE_SHA256=490c3b2171020671118d5d10e4aac5126ed8ddd9f7f02ada14fa949855367ef0
ARG CODEX_VERSION=0.173.0
ARG CODEX_SHA256=5e39afd7defd0a5b685fa2f44768a9d6df2ea758eb5e77a28acdf8e2cc465137
RUN apk add --no-cache curl \
 && curl -fsSL -o /tmp/claude.tgz "https://registry.npmjs.org/@anthropic-ai/claude-code-linux-x64-musl/-/claude-code-linux-x64-musl-${CLAUDE_CODE_VERSION}.tgz" \
 && echo "${CLAUDE_CODE_SHA256}  /tmp/claude.tgz" | sha256sum -c - \
 && curl -fsSL -o /tmp/codex.tgz "https://registry.npmjs.org/@openai/codex/-/codex-${CODEX_VERSION}-linux-x64.tgz" \
 && echo "${CODEX_SHA256}  /tmp/codex.tgz" | sha256sum -c - \
 && mkdir -p /tmp/x /opt/ai/bin && tar -xzf /tmp/claude.tgz -C /tmp/x package/claude && tar -xzf /tmp/codex.tgz -C /tmp/x package/vendor/x86_64-unknown-linux-musl/bin/codex \
 && install -m 0755 /tmp/x/package/claude /opt/ai/bin/claude \
 && install -m 0755 /tmp/x/package/vendor/x86_64-unknown-linux-musl/bin/codex /opt/ai/bin/codex \
 && touch -h -d @0 /opt/ai /opt/ai/bin /opt/ai/bin/*

FROM node:22-alpine
ARG BUILD_SHA=dev
ENV NODE_ENV=production \
    BUILD_SHA=${BUILD_SHA} \
    HOST=0.0.0.0 \
    PORT=8080 \
    SERVICES_CONFIG=/app/config/services.local.yaml \
    EXAMPLE_CONFIG=/app/defaults/services.example.yaml \
    CODEXBAR_BIN=/opt/codexbar/codexbar \
    CLAUDE_BIN=/opt/ai/bin/claude \
    CODEX_BIN=/opt/ai/bin/codex
WORKDIR /app
# Before the app layers: unchanged CodexBar = cached layer, dashboard updates stay small to pull.
COPY --from=codexbar /opt/codexbar /opt/codexbar
COPY --from=aitools /opt/ai /opt/ai
# `script` gives the sign-in tools the terminal they expect.
RUN apk add --no-cache util-linux-misc \
 && /opt/ai/bin/claude --version && /opt/ai/bin/codex --version >/dev/null && script --version
COPY --from=deps /app/node_modules ./node_modules
COPY package*.json ./
COPY src ./src
# Seed catalog: the app copies this to SERVICES_CONFIG on first start if the mounted config dir has none.
COPY config/services.example.yaml ./defaults/services.example.yaml
RUN mkdir -p /app/config && chown node:node /app/config
EXPOSE 8080
USER node
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
# No core dumps: a crashing sign-in tool would leave a 1.2 GB file in its account folder, inside the mounted config.
# The limit is inherited by every child process; exec keeps node as PID 1.
CMD ["sh", "-c", "ulimit -c 0; exec node src/server.js"]
