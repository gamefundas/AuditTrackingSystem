# Simulator + dashboard image for the local docker-compose stack (build context: repo root).
FROM node:22-slim
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
WORKDIR /repo
RUN corepack enable
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml tsconfig.base.json ./
COPY packages/audit-client/package.json packages/audit-client/
COPY packages/audit-service/package.json packages/audit-service/
COPY packages/simulator/package.json packages/simulator/
RUN pnpm install --frozen-lockfile
COPY packages ./packages
RUN pnpm --filter "@auditservice/simulator..." build
WORKDIR /repo/packages/simulator
EXPOSE 4000
CMD ["node", "scripts/docker-start.mjs"]
