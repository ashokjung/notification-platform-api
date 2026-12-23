# syntax=docker/dockerfile:1
# One image runs everything: the API (default), `node dist/worker.js` and `node dist/cli/migrate.js`.
# Pin the base image by digest once you have chosen a patch level (Dependabot keeps it current).
FROM node:26-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json prisma.config.ts ./
COPY prisma ./prisma
RUN npm ci --no-audit --no-fund
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
# The Prisma CLI is an optional peer of @prisma/client, so `--omit=dev` alone would keep it.
RUN npm run build && npm prune --omit=dev --omit=peer --omit=optional --ignore-scripts --no-audit --no-fund \
  && node -e "require('@prisma/client'); require('@prisma/adapter-pg')"

FROM node:26-bookworm-slim AS runtime
ENV NODE_ENV=production
# Pick up OS security fixes, and drop npm: it is unused here and a frequent source of findings.
RUN apt-get update && apt-get upgrade -y && rm -rf /var/lib/apt/lists/* \
  /usr/local/lib/node_modules /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /opt/yarn*
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY prisma/migrations ./prisma/migrations
COPY package.json ./
USER 1000
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=3s --start-period=15s \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/health/live').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
CMD ["node", "dist/main.js"]
