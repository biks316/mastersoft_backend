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
# Design rules and feature flags are read at startup from <repo>/rules and <repo>/config.
COPY rules rules
COPY config config
# The API imports @architect/shared at runtime, so shared must be compiled first.
RUN npm run build --workspace @architect/shared && npm run build --workspace @architect/api

FROM node:22-alpine AS runtime
ENV NODE_ENV=production \
    PORT=8080
WORKDIR /repo
COPY --from=build /repo/package.json /repo/package-lock.json ./
COPY --from=build /repo/packages/shared/package.json packages/shared/
COPY --from=build /repo/packages/shared/dist packages/shared/dist
COPY --from=build /repo/apps/api/package.json apps/api/
COPY --from=build /repo/apps/api/dist apps/api/dist
COPY --from=build /repo/rules rules
COPY --from=build /repo/config config
# Runtime dependencies only (zod, Bedrock SDK). Dev tools stay out of the image.
RUN npm ci --omit=dev --workspace @architect/api --workspace @architect/shared --include-workspace-root=false --ignore-scripts \
    && npm cache clean --force
WORKDIR /repo/apps/api
USER node
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD wget -qO- http://127.0.0.1:8080/health || exit 1
CMD ["node", "dist/server.js"]
