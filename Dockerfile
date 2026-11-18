# NOTE: not built in the session that created it - verify in your pipeline.
FROM node:22-slim AS build
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
WORKDIR /repo
RUN corepack enable
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml tsconfig.base.json ./
COPY packages/audit-service/package.json packages/audit-service/
COPY packages/audit-client/package.json packages/audit-client/
RUN pnpm install --frozen-lockfile
COPY packages ./packages
RUN pnpm --filter @auditservice/service build \
 && pnpm --filter @auditservice/service --prod deploy --legacy /out

FROM node:22-slim
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /out/node_modules ./node_modules
COPY --from=build /repo/packages/audit-service/dist ./dist
COPY --from=build /repo/packages/audit-service/migrations ./migrations
COPY --from=build /out/package.json ./package.json
USER node
EXPOSE 8080
CMD ["node", "dist/main.js"]
