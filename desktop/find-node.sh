# Sourced by `test.sh --dev`: sets NODE to a Node runtime that can run the server from server/.
# (package.sh no longer uses it: the app bundles a pinned runtime that it downloads itself.)
#
# The server's one native module (better-sqlite3) is compiled for one Node version, so a candidate
# counts only if it can load that module. Tried in this order: MYTVIEW_NODE, the `node` on PATH,
# nvm's installs (newest first), Homebrew's. A terminal where nvm is not loaded has no `node` on
# PATH, which is why PATH alone is not enough.
#
# Needs SERVER (the server/ folder) to be set. Returns 1 with a message when nothing fits.
find_node() {
  local candidate
  local loads='require("better-sqlite3")'
  if [ -n "${MYTVIEW_NODE:-}" ]; then
    if [ -x "$MYTVIEW_NODE" ] && (cd "$SERVER" && "$MYTVIEW_NODE" -e "$loads") >/dev/null 2>&1; then
      NODE="$MYTVIEW_NODE"
      return 0
    fi
    echo "MYTVIEW_NODE ($MYTVIEW_NODE) cannot load the server's database module." >&2
    echo "It must be the Node version that 'npm install' in server/ was run with." >&2
    return 1
  fi
  while read -r candidate; do
    [ -n "$candidate" ] && [ -x "$candidate" ] || continue
    if (cd "$SERVER" && "$candidate" -e "$loads") >/dev/null 2>&1; then
      NODE="$candidate"
      return 0
    fi
  done <<LIST
$(command -v node 2>/dev/null || true)
$(ls -d "$HOME"/.nvm/versions/node/*/bin/node 2>/dev/null | sort -rV)
/opt/homebrew/bin/node
/usr/local/bin/node
LIST
  echo "No Node runtime found that can load the server's database module." >&2
  echo "Looked at: the node on PATH, ~/.nvm/versions/node, /opt/homebrew/bin, /usr/local/bin." >&2
  echo "Install Node, run 'npm install' in server/ with it, or name one with MYTVIEW_NODE=<path>." >&2
  return 1
}
