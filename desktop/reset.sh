#!/bin/bash
# Back to a first run: removes what the desktop app keeps on this Mac (its settings, its accounts
# and watch state, its index, its cache). The media folder is never touched. Refuses while the app
# is running.
#
#   desktop/reset.sh          shows what would be removed and asks
#   desktop/reset.sh --yes    does not ask
set -euo pipefail

if [ -n "${MYTVIEW_DESKTOP_HOME:-}" ]; then
  DIRS=("$MYTVIEW_DESKTOP_HOME/data" "$MYTVIEW_DESKTOP_HOME/cache")
else
  DIRS=("$HOME/Library/Application Support/MytView" "$HOME/Library/Caches/MytView")
fi

# The app holds a copy of the server made when it was packaged. Starting over with an app that is
# older than the sources tests the old code, which is easy to do without noticing (2026-12-24).
stale_note() {
  local built newer
  . "$(dirname "$0")/layout.sh" # DESKTOP, SERVER
  built="$DESKTOP/dist/MytView Desktop.app/Contents/Resources/server/build/index.js"
  [ -f "$built" ] || return 0
  newer="$(find "$SERVER/src" "$SERVER/scripts" "$DESKTOP/src" -type f -newer "$built" 2>/dev/null | head -1)"
  [ -n "$newer" ] || return 0
  echo
  echo "Note: desktop/dist/MytView Desktop.app was packaged $(date -r "$built" '+%b %d at %H:%M'), before the"
  echo "last change to the sources. Run desktop/package.sh before opening it, or you will be"
  echo "looking at the old build."
}

if pgrep -f "Contents/MacOS/mytview-desktop" >/dev/null; then
  echo "MytView Desktop is running. Stop its server and quit it first." >&2
  exit 1
fi

found=0
for d in "${DIRS[@]}"; do
  if [ -d "$d" ]; then
    found=1
    echo "$(du -sh "$d" | awk '{print $1}')  $d"
  fi
done
[ "$found" = 1 ] || { echo "Nothing to remove: the app has no data on this Mac."; stale_note; exit 0; }

if [ "${1:-}" != "--yes" ]; then
  read -r -p "Remove these folders? The next start is a first run. [y/N] " answer
  [ "$answer" = "y" ] || [ "$answer" = "Y" ] || { echo "Left as it is."; exit 0; }
fi
for d in "${DIRS[@]}"; do
  [ -d "$d" ] && rm -rf "$d"
done
echo "Removed. Start the app again for a first run."
stale_note
