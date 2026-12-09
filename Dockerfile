FROM oven/bun:1

WORKDIR /app

COPY package.json bun.lock ./
COPY src ./src
COPY bootloader.ts index.ts ./
COPY .env ./

RUN bun install --frozen-lockfile

RUN mkdir -p certs
EXPOSE 3000/tcp
ENV NODE_ENV=production

CMD ["bun", "run", "start"]

VOLUME [ "/app/certs" ]