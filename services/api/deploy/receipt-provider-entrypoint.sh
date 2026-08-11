#!/bin/sh
set -eu

if [ "${CLAMAV_UPDATE_ON_START:-true}" = "true" ]; then
  if ! freshclam --quiet; then
    if ! find /var/lib/clamav -maxdepth 1 -type f \( -name '*.cvd' -o -name '*.cld' \) | grep -q .; then
      echo "ClamAV definitions are unavailable; refusing to start." >&2
      exit 1
    fi
    echo "ClamAV definition refresh failed; starting with the packaged database." >&2
  fi
fi

clamd --config-file=/etc/clamav/clamd-notebox.conf &

ready=false
attempt=0
while [ "$attempt" -lt 30 ]; do
  if clamdscan --config-file=/etc/clamav/clamd-notebox.conf --ping 1:1 >/dev/null 2>&1; then
    ready=true
    break
  fi
  attempt=$((attempt + 1))
  sleep 1
done

if [ "$ready" != "true" ]; then
  echo "ClamAV did not become ready; refusing to start the Receipt provider." >&2
  exit 1
fi

exec "$@"
