#!/bin/sh
# Railway (and some other hosts) mount volumes owned by root. Start as root, make sure the data folder is writable
# by the unprivileged app user, then drop privileges for the actual server.
set -e
if [ "$(id -u)" = "0" ]; then
  mkdir -p "${STUDIO_DATA_DIR:-/data/data}" "${STUDIO_OUTPUT_DIR:-/data/outputs}" /srv/studio/inputs
  chown -R pwuser:pwuser /data /srv/studio/inputs 2>/dev/null || true
  exec setpriv --reuid=pwuser --regid=pwuser --init-groups "$@"
fi
exec "$@"
