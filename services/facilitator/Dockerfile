# Facilitator production image. Build from the repository root:
#   docker build -f services/facilitator/Dockerfile -t aeacus-facilitator .
FROM node:24-slim@sha256:01d566e8d94d8c619591d78652babfccd3c6992a3dffa9ed5ab39e11cf6c70e9 AS runner

WORKDIR /app

ENV NODE_ENV=production
ENV FACILITATOR_PORT=4020

# Every package build extends tsconfig.base.json; without it tsc fails (TS5083).
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.json tsconfig.base.json ./
COPY packages/ ./packages/
COPY services/ ./services/
COPY vendor/ ./vendor/

RUN corepack enable && pnpm install --frozen-lockfile \
 && pnpm --filter @witness/core run build \
 && pnpm build

# Never run as root.
USER node

EXPOSE 4020

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://localhost:' + (process.env.FACILITATOR_PORT || 4020) + '/health').then(r => r.json()).then(b => process.exit(b.ok ? 0 : 1)).catch(() => process.exit(1))"

# main.js refuses to start on incomplete configuration, a wrong chain, or a pact contract with no code.
CMD ["node", "services/facilitator/dist/main.js"]
