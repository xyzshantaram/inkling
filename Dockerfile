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

# The tools the sandbox's skills run, pinned to a release and checked against a published sha256: bx, Brave's search
# CLI (brave/brave-search-cli, for the brave-search skill), and agent-browser (vercel-labs/agent-browser), which
# downloads its own Chrome from Chrome for Testing. They land in /opt/inkling-tools, which is not on the app's PATH:
# only sandboxed commands find them (see sandbox.ts).
FROM debian:bookworm-slim AS tools
ARG BX_VERSION=v1.8.0
ARG AGENT_BROWSER_VERSION=v0.45.1
ARG AGENT_BROWSER_SHA256=02a8212b11c45807eea77cee4dd3cd394f5b7574106d3b7f9d289fc23b934603
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl \
 && mkdir -p /tools/bin \
 && curl -fsSL -o /tools/bin/bx "https://github.com/brave/brave-search-cli/releases/download/${BX_VERSION}/bx-${BX_VERSION#v}-linux-amd64" \
 && curl -fsSL -o /bx.sha256 "https://github.com/brave/brave-search-cli/releases/download/${BX_VERSION}/bx-${BX_VERSION#v}-linux-amd64.sha256" \
 && echo "$(cut -d' ' -f1 /bx.sha256)  /tools/bin/bx" | sha256sum -c - \
 && curl -fsSL -o /tools/agent-browser "https://github.com/vercel-labs/agent-browser/releases/download/${AGENT_BROWSER_VERSION}/agent-browser-linux-x64" \
 && echo "${AGENT_BROWSER_SHA256}  /tools/agent-browser" | sha256sum -c - \
 && chmod 0755 /tools/bin/bx /tools/agent-browser \
 && HOME=/tools /tools/agent-browser install \
 && chmod -R a+rX /tools/.agent-browser \
 && ln -s "$(find /tools/.agent-browser -name chrome -type f -perm -u+x | head -1 | sed 's|^/tools/|../|')" /tools/bin/chrome \
 && printf '%s\n' '#!/bin/sh' \
      '# Chrome in the sandbox: its own sandbox cannot run inside landrun, and /dev/shm is not granted, so it uses /tmp.' \
      'exec /opt/inkling-tools/agent-browser --args "--no-sandbox --disable-dev-shm-usage" "$@"' \
      > /tools/bin/agent-browser \
 && chmod 0755 /tools/bin/agent-browser \
 && rm -rf /var/lib/apt/lists/*

FROM oven/bun:1
WORKDIR /app
COPY --from=landrun /landrun /usr/local/bin/landrun
COPY --from=tools /tools /opt/inkling-tools
# Chrome's shared libraries, installed by agent-browser's own installer so they match this distro. Its Chrome is
# already in /opt/inkling-tools, so this only adds the libraries.
RUN HOME=/opt/inkling-tools /opt/inkling-tools/bin/agent-browser install --with-deps \
 && rm -rf /var/lib/apt/lists/* /root/.cache
# Packages a sandboxed script can import, for the bun tool: docx writes Word files, xlsx (SheetJS) reads and writes
# spreadsheets, mammoth reads Word files. They are outside the app's own node_modules, which the sandbox can't read,
# and reach a script through NODE_PATH (sandbox.ts). npm's xlsx is 0.18.5: SheetJS publishes newer builds only from
# their own CDN, and those can't do readFile/writeFile under bun, so the plain API is the one that works here.
RUN mkdir -p /opt/inkling-tools/lib \
 && cd /opt/inkling-tools/lib \
 && bun add --exact docx@9.19.0 xlsx@0.18.5 mammoth@1.13.1 \
 && rm -rf /root/.bun/install/cache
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
