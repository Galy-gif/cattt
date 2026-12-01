# Single-Tenant Cattt Household Pod (Tier 2 Cloud BYOK & Tier 3 Cloud Managed)
# Reuses 100% of host/ Bun + SQLite WAL business code with a persistent /data volume.
FROM oven/bun:1.4.5-slim AS runtime

WORKDIR /app/host
COPY host/package.json host/bun.lock ./
RUN bun install --frozen-lockfile --production
COPY host/src ./src
COPY host/drizzle ./drizzle

ENV NODE_ENV=production
ENV CATTT_DATA_DIR=/data
ENV PORT=8788
VOLUME ["/data"]
EXPOSE 8788

CMD ["bun", "run", "src/main.ts"]
