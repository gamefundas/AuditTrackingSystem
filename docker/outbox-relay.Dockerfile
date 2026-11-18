# Standalone outbox relay (build context: repo root). Config: RELAY_CONFIG_FILE or RELAY_CONFIG, see docs/CLIENT-GUIDE.md.
FROM node:22-slim AS build
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
WORKDIR /repo
RUN corepack enable
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml tsconfig.base.json ./
COPY packages/audit-client/package.json packages/audit-client/
COPY packages/outbox-relay/package.json packages/outbox-relay/
RUN pnpm install --frozen-lockfile --filter "@auditservice/outbox-relay..."
COPY packages/audit-client ./packages/audit-client
COPY packages/outbox-relay ./packages/outbox-relay
RUN pnpm --filter "@auditservice/outbox-relay..." build \
 && pnpm --filter @auditservice/outbox-relay --prod deploy --legacy /out

FROM node:22-slim
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /out/node_modules ./node_modules
COPY --from=build /out/dist ./dist
COPY --from=build /out/package.json ./package.json
USER node
EXPOSE 8081
CMD ["node", "dist/main.js"]
