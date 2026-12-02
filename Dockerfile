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
 && /opt/codexbar/codexbar --version

FROM node:22-alpine
ARG BUILD_SHA=dev
ENV NODE_ENV=production \
    BUILD_SHA=${BUILD_SHA} \
    HOST=0.0.0.0 \
    PORT=8080 \
    SERVICES_CONFIG=/app/config/services.local.yaml \
    EXAMPLE_CONFIG=/app/defaults/services.example.yaml \
    CODEXBAR_BIN=/opt/codexbar/codexbar
WORKDIR /app
# Before the app layers: unchanged CodexBar = cached layer, dashboard updates stay small to pull.
COPY --from=codexbar /opt/codexbar /opt/codexbar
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
CMD ["node", "src/server.js"]
