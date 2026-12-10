FROM node:24-alpine AS builder
WORKDIR /app

COPY package.json package-lock.json tsconfig.base.json ./
COPY packages/shared/package.json packages/shared/tsconfig.json ./packages/shared/
COPY apps/backend/package.json apps/backend/tsconfig.json ./apps/backend/

RUN npm ci --workspace=@byjoyce/shared --workspace=@byjoyce/backend

COPY packages/shared/src ./packages/shared/src
COPY apps/backend/src ./apps/backend/src

RUN npm --workspace=@byjoyce/shared run build && npm --workspace=@byjoyce/backend run build

FROM node:24-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production

COPY package.json package-lock.json ./
COPY packages/shared/package.json ./packages/shared/
COPY apps/backend/package.json ./apps/backend/

RUN npm ci --omit=dev --workspace=@byjoyce/shared --workspace=@byjoyce/backend

COPY --from=builder /app/packages/shared/dist ./packages/shared/dist
COPY --from=builder /app/apps/backend/dist ./apps/backend/dist
COPY --from=builder /app/apps/backend/src/storage/migrations ./apps/backend/dist/storage/migrations

RUN mkdir -p /app/data && chown -R node:node /app/data
USER node

EXPOSE 3001
CMD ["node", "apps/backend/dist/server.js"]
