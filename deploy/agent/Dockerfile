FROM node:24-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json .npmrc tsconfig.json ./
RUN npm ci --include=dev --ignore-scripts
COPY src ./src
RUN npm run build && npm prune --omit=dev --ignore-scripts

FROM node:24-bookworm-slim
RUN apt-get update \
  && apt-get install -y --no-install-recommends procps ca-certificates \
  && rm -rf /var/lib/apt/lists/*
ENV NODE_ENV=production \
    HOME=/home/node \
    RCM_AGENT_CONFIG=/state/agent.json \
    RCM_WORKSPACE=/workspace
WORKDIR /app
RUN install -d -m 0700 -o node -g node /state /home/node/.remote-command \
  && install -d -m 0755 -o node -g node /workspace
COPY --chown=node:node --from=build /app/package.json ./
COPY --chown=node:node --from=build /app/node_modules ./node_modules
COPY --chown=node:node --from=build /app/dist ./dist
COPY --chown=node:node vendor ./vendor
COPY --chown=node:node --chmod=0755 deploy/agent/entrypoint.sh /app/entrypoint.sh
USER node
ENTRYPOINT ["/app/entrypoint.sh"]
