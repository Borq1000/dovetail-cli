FROM node:24-bookworm@sha256:94e2ee3f505eff24c7ce2b866a6df9285f9652c42c9beefd1070ec3effc13e1f AS js
WORKDIR /deps
RUN npm install --ignore-scripts --omit=optional --no-fund --no-audit --fetch-retries=1 --fetch-timeout=20000 next@16.5.3 react@19.3.1 react-dom@19.3.1
FROM python:3.11-slim@sha256:d53230baf257e695b3d3096b8bfe47bb24ebde171eb74b9d3c5164cf017849cf
RUN python -m pip install --retries 1 --only-binary=:all: --no-cache-dir Django==5.2.20
COPY --from=js /usr/local/bin/node /usr/local/bin/node
COPY --from=js /deps/node_modules /node_modules
ENV PYTHONDONTWRITEBYTECODE=1 NEXT_TELEMETRY_DISABLED=1
RUN node --version && python -m django --version
