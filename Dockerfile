FROM oven/bun:1-alpine
WORKDIR /app

COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production

COPY src ./src

ENV HOST=0.0.0.0
ENV PORT=8787
EXPOSE 8787

CMD ["bun", "src/server.ts"]
