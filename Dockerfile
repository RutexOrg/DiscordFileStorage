FROM oven/bun:1

WORKDIR /app

COPY package.json bun.lock tsconfig.json ./
COPY src ./src
COPY out ./out
COPY .env ./

RUN bun install --frozen-lockfile
RUN bun run build

RUN mkdir -p certs
EXPOSE 3000/tcp

ENV NODE_ENV=production

CMD ["bun", "run", "start"]

VOLUME [ "/app/certs" ]