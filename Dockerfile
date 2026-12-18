# ---- build stage ----
FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY scripts ./scripts
COPY src ./src
# Build-time only: the panel's Client tab inlines clients/roblox/GameApiClient.lua with Vite's
# ?raw import, so the file must exist when `vite build` runs. It never ships to the runtime stage.
COPY clients ./clients
RUN npm run build && npm prune --omit=dev

# ---- runtime stage ----
FROM node:22-bookworm-slim AS runtime
ENV NODE_ENV=production
WORKDIR /app
# non-root
RUN groupadd --system app && useradd --system --gid app --home /app app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
USER app
EXPOSE 3000
# API server. Other entrypoints in the same image:
#   node dist/migrate.js                     apply migrations
#   node dist/cli/create-admin.js --email …  bootstrap the first super admin
CMD ["node", "dist/server.js"]
