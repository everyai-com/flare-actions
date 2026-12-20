# Self-hosted Flare control plane. Build from the repo root:
#   docker build -f apps/server/Dockerfile -t flare-server:<sha> .
FROM node:22-slim AS build
WORKDIR /src
COPY package.json package-lock.json ./
COPY apps ./apps
COPY packages ./packages
RUN npm ci --ignore-scripts && node apps/server/build.mjs

# Docker CLI (client only, static) for seats: the server drives job
# containers through the docker-proxy service, never the raw socket.
FROM node:22-slim AS dockercli
ARG DOCKER_VERSION=27.5.1
RUN apt-get update && apt-get install -y --no-install-recommends curl ca-certificates \
  && curl -fsSL "https://download.docker.com/linux/static/stable/x86_64/docker-${DOCKER_VERSION}.tgz" \
     | tar -xz -C /tmp docker/docker

FROM node:22-slim
COPY --from=dockercli /tmp/docker/docker /usr/local/bin/docker
# git: the Artifacts store (bare repos + smart HTTP via git http-backend).
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=build /src/apps/server/dist ./
RUN mkdir -p /data && chown node:node /data
USER node
ENV PORT=8787 FLARE_DB_PATH=/data/flare.db FLARE_BLOB_DIR=/data/blobs NODE_ENV=production
VOLUME ["/data"]
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=3s CMD node -e "fetch('http://127.0.0.1:'+process.env.PORT+'/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node", "--enable-source-maps", "server.mjs"]
