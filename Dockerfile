# inkling in a container. `docker compose up -d` runs it (see docker-compose.yml and the README's Hosting section).

# landrun, the Landlock sandbox the bash tool runs commands in: a static binary from its own release, pinned and
# checked against the release's checksums. To build it yourself instead (it needs Go 1.26), mount your binary and
# point INKLING_SANDBOX_LANDRUN at it.
FROM alpine:3 AS landrun
ARG LANDRUN_VERSION=v0.2.0
ARG TARGETARCH=amd64
RUN apk add --no-cache curl \
 && curl -fsSL -o /landrun "https://github.com/Zouuup/landrun/releases/download/${LANDRUN_VERSION}/landrun-linux-${TARGETARCH}" \
 && curl -fsSL -o /SHA256SUMS "https://github.com/Zouuup/landrun/releases/download/${LANDRUN_VERSION}/SHA256SUMS" \
 && grep " landrun-linux-${TARGETARCH}$" /SHA256SUMS | sed "s|landrun-linux-${TARGETARCH}|/landrun|" | sha256sum -c - \
 && chmod 0755 /landrun

FROM oven/bun:1
WORKDIR /app
COPY --from=landrun /landrun /usr/local/bin/landrun
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile
COPY tsconfig.json ./
COPY src ./src
COPY assets ./assets
COPY skills ./skills
# Everything private (the WhatsApp session, people, history, tokens) lives on the /data volume.
# The bash tool's sandbox runs commands as uid 10001, which is not this process: inkling stays root here so it can
# switch to it, and that switch is what keeps a command out of the app directory. Off unless INKLING_SANDBOX is set.
ENV INKLING_HOST=0.0.0.0 INKLING_DATA_DIR=/data PORT=8787 \
    INKLING_SANDBOX_UID=10001 INKLING_SANDBOX_GID=10001
EXPOSE 8787
VOLUME /data
CMD ["bun", "run", "start"]
