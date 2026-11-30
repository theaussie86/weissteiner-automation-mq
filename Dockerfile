FROM node:24-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

# Agent-Worker (ADR-0012): eigenes Target fürs selbe Repo. Debian trixie statt Alpine, weil gws (braucht glibc >= 2.39),
# Claude Code und PyMuPDF glibc-Builds liefern. Steht vor runtime, damit `build: .` ohne
# target weiter das runtime-Image baut.
FROM node:24-trixie-slim AS agent
ARG CLAUDE_CODE_VERSION=2.1.332
ARG GWS_VERSION=0.22.5
ARG PYMUPDF_VERSION=1.28.2
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl python3 python3-venv \
 && rm -rf /var/lib/apt/lists/*
# gws als Release-Binary mit Prüfsumme (Werte aus den .sha256-Assets von v0.22.5).
RUN set -eu; \
    case "$(dpkg --print-architecture)" in \
      amd64) arch=x86_64;  sha=de78ecdbd2f1a84cca0063a7ecbc440240fc14b6ebccbb17f4646b792a8c5c1f ;; \
      arm64) arch=aarch64; sha=94490295d9580e1e88574e715a0a162991747d12d62f8c7b8dcc8268b6c1cea0 ;; \
      *) echo "unsupported arch" >&2; exit 1 ;; \
    esac; \
    f="google-workspace-cli-${arch}-unknown-linux-gnu.tar.gz"; \
    curl -fsSL -o "/tmp/$f" "https://github.com/googleworkspace/cli/releases/download/v${GWS_VERSION}/$f"; \
    echo "$sha  /tmp/$f" | sha256sum -c -; \
    tar -xzf "/tmp/$f" -C /usr/local/bin ./gws; \
    rm "/tmp/$f"; \
    gws --version
# PyMuPDF für pdftool.py (df-Fallback ohne poppler), gleiche Version wie auf Hermes.
RUN python3 -m venv /opt/df-venv \
 && /opt/df-venv/bin/pip install --no-cache-dir "pymupdf==${PYMUPDF_VERSION}"
RUN npm install -g "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" && npm cache clean --force
# Der Agent läuft unter eigener UID, damit er die Umgebung des Workers nicht lesen kann.
RUN groupadd --system --gid 10001 agent \
 && useradd --system --uid 10001 --gid 10001 --no-create-home --shell /usr/sbin/nologin agent
WORKDIR /app
ENV NODE_ENV=production \
    DF_PYTHON=/opt/df-venv/bin/python \
    AGENT_SKILLS_DIR=/opt/agent/skills \
    AGENT_RUN_UID=10001 \
    AGENT_RUN_GID=10001
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=build /app/dist ./dist
COPY agent/skills /opt/agent/skills
# Läuft als root, aber mit stark beschnittenen Capabilities (docker-compose.yml): nur, was
# zum Wechsel auf die Agent-UID, für chown des Lauf-HOME und zum Aufräumen nötig ist.
CMD ["node", "dist/worker/index.js"]

FROM node:24-alpine AS runtime
RUN apk add --no-cache ffmpeg
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=build /app/dist ./dist
COPY migrations ./migrations
# Shared Volume (ADR-0004) mountet hierhin — Ownership muss zum USER node passen,
# damit frische Named Volumes die Rechte aus dem Image übernehmen.
RUN mkdir -p /data/files && chown node:node /data/files
USER node
EXPOSE 3000
CMD ["node", "dist/api/index.js"]
