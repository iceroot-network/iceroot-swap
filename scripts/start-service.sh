#!/bin/sh
set -eu

# A managed mount can replace /data with a root-owned directory. Only the
# mount point needs a new owner. Always run the server as the node user.
if [ "$(id -u)" = 0 ]; then
  chmod 0700 /data
  chown node:node /data
  exec su -s /bin/sh node -c 'exec node server.mjs'
fi
exec node server.mjs
