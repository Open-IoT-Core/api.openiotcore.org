FROM oven/bun:1

WORKDIR /app

COPY package.json ./
RUN bun install --production

COPY . .

EXPOSE 4000

CMD ["bun", "run", "src/app.ts"]
