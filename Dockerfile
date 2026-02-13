# ── Stage 1: Build ────────────────────────────────────────────────────
FROM node:20-alpine AS builder

WORKDIR /build

COPY package*.json ./
RUN npm ci

COPY tsconfig.json ./
COPY src/ ./src/

RUN npm run build

# ── Stage 2: Production ──────────────────────────────────────────────
FROM node:20-alpine

# Install opencode CLI globally
RUN npm install -g opencode@latest

# Security: run as non-root
RUN addgroup -S appgroup && adduser -S appuser -G appgroup

WORKDIR /app

# Install production deps only
COPY package*.json ./
RUN npm ci --omit=dev && npm cache clean --force

# Copy compiled JS from builder
COPY --from=builder /build/dist ./dist

# Data directory for keys + persistence
RUN mkdir -p /data && chown appuser:appgroup /data

# Workspace directory where opencode will operate
RUN mkdir -p /workspace && chown appuser:appgroup /workspace

USER appuser

ENV NODE_ENV=production
ENV PORT=3000
ENV KEYS_FILE=/data/keys.json
ENV WORKSPACE_DIR=/workspace

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --retries=3 \
  CMD wget -qO- http://localhost:3000/health || exit 1

CMD ["node", "dist/index.js"]
