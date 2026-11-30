FROM node:22-alpine AS deps
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev

FROM node:22-alpine
ARG BUILD_SHA=dev
ENV NODE_ENV=production \
    BUILD_SHA=${BUILD_SHA} \
    HOST=0.0.0.0 \
    PORT=8080 \
    SERVICES_CONFIG=/app/config/services.local.yaml \
    EXAMPLE_CONFIG=/app/defaults/services.example.yaml
WORKDIR /app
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
