#!/bin/sh
# Starts the server under Node's permission model: read the app, data and
# mounted secrets; write only /data; --allow-net for the HTTP server and
# outbound fetches (Node 26 needs one flag per path). Child processes are
# allowed only when IMAGE_PROCESSING=true (ImageMagick, #44) or
# INSTAGRAM_SOURCE=true (instaloader, #47).
set -eu
set -- --disable-warning=ExperimentalWarning --permission --allow-net \
  --allow-fs-read=/app --allow-fs-read=/data --allow-fs-read=/run/secrets \
  --allow-fs-write=/data
if [ "${IMAGE_PROCESSING:-false}" = "true" ] || [ "${INSTAGRAM_SOURCE:-false}" = "true" ]; then
  set -- "$@" --allow-child-process
fi
exec node "$@" src/main.ts
