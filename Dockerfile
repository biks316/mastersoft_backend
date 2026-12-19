# syntax=docker/dockerfile:1
# Build context is the repo root (workspaces need the root lockfile).

FROM node:22-alpine AS build
WORKDIR /repo
COPY package.json package-lock.json tsconfig.base.json ./
COPY packages/shared/package.json packages/shared/
COPY apps/api/package.json apps/api/
RUN npm ci --workspace @architect/api --workspace @architect/shared --include-workspace-root=false --ignore-scripts
COPY packages/shared packages/shared
COPY apps/api apps/api
RUN npm run build --workspace @architect/api

FROM node:22-alpine AS runtime
ENV NODE_ENV=production \
    PORT=8080
WORKDIR /app
# The API has no runtime dependencies yet, so only the compiled output is shipped.
COPY --from=build /repo/apps/api/dist ./dist
COPY --from=build /repo/apps/api/package.json ./package.json
USER node
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD wget -qO- http://127.0.0.1:8080/health || exit 1
CMD ["node", "dist/server.js"]
