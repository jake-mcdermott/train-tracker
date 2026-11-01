# One container: builds the map, then runs the Fastify server that polls
# Irish Rail and serves both the API and the built site under /trains.
FROM node:22-slim

WORKDIR /app

# Install dependencies first so they're cached between deploys.
COPY package.json package-lock.json ./
COPY shared/package.json shared/
COPY server/package.json server/
COPY web/package.json web/
RUN npm ci

COPY . .
# chmod: readable (not writable) by the unprivileged user the server runs as,
# whatever the permissions were on the machine it was built from.
RUN npm run build && npm prune --omit=dev && chmod -R a+rX /app

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8080
EXPOSE 8080
# The arrival recorder's database lives on a volume at /data (fly.toml [mounts]).
# Fly mounts it owned by root, so the container starts as root only to hand /data
# to the unprivileged "node" user, then runs the server as "node" (setpriv drops
# root for good). The server is started directly: npm would want to write
# logs/caches, and the rest of the container can be read-only.
CMD ["sh", "-c", "if [ -d /data ]; then chown node:node /data; fi; exec setpriv --reuid=node --regid=node --init-groups node --disable-warning=ExperimentalWarning --import tsx server/src/index.ts"]
