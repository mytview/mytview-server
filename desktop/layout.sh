# Sourced by the scripts in this folder: sets DESKTOP (this folder), ROOT (the folder that holds
# it) and SERVER (the MytView server's source).
#
# Two layouts hold this folder. Where it is developed, the server is the folder server/ beside
# it. In the public repository (github.com/mytview/mytview-server) the repository IS the server
# and this folder sits inside it.
DESKTOP="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(dirname "$DESKTOP")"
if [ -f "$ROOT/server/package.json" ]; then
  SERVER="$ROOT/server"
else
  SERVER="$ROOT"
fi
