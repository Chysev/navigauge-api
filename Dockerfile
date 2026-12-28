# NaviGauge API image. Build: docker compose build   Run: docker compose up -d
FROM node:24-alpine AS build
# Prisma's migration engine needs OpenSSL.
RUN apk add --no-cache openssl
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY prisma ./prisma
COPY prisma.config.ts tsconfig.json ./
COPY src ./src
# prisma.config.ts needs a DATABASE_URL to load; generating the client does not connect.
RUN DATABASE_URL=postgresql://build@localhost/build npx prisma generate && npx tsc -p tsconfig.json
RUN npm prune --omit=dev

FROM node:24-alpine
RUN apk add --no-cache openssl
WORKDIR /app
ENV NODE_ENV=production PORT=3000
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
COPY --chown=node:node package.json prisma.config.ts ./
COPY --chown=node:node prisma ./prisma
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD wget -qO- http://127.0.0.1:3000/health || exit 1
# Apply any new database migrations, then start the server.
CMD ["sh", "-c", "npx prisma migrate deploy && exec node dist/server.js"]
