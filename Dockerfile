FROM node:22-alpine AS deps
WORKDIR /app
COPY package*.json ./
RUN npm install --omit=dev

FROM node:22-alpine
ENV NODE_ENV=production \
    PORT=8080 \
    SERVICES_CONFIG=/app/config/services.yaml
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY package*.json ./
COPY src ./src
COPY config/services.example.yaml ./config/services.yaml
EXPOSE 8080
USER node
CMD ["node", "src/server.js"]
