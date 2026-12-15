FROM oven/bun:1

WORKDIR /app

COPY package.json bun.lock ./
COPY src ./src
COPY bootloader.ts index.ts ./


RUN bun install --frozen-lockfile

EXPOSE 3000/tcp
ENV NODE_ENV=production

CMD ["bun", "run", "start"]
