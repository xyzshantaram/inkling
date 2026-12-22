# inkling in a container. `docker compose up -d` runs it (see docker-compose.yml and the README's Hosting section).
FROM oven/bun:1
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile
COPY tsconfig.json ./
COPY src ./src
COPY assets ./assets
# Everything private (the WhatsApp session, people, history, tokens) lives on the /data volume.
ENV INKLING_HOST=0.0.0.0 INKLING_DATA_DIR=/data PORT=8787
EXPOSE 8787
VOLUME /data
CMD ["bun", "run", "start"]
