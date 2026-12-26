#!/bin/bash
# End-to-end check of the desktop shell, without the menu bar icon (`--headless`): first run, the
# sign-in link, the app's own ffmpeg doing real work (a resized picture, an encoded and a copied HLS
# segment), stop, a second run, and recovery from a shell that was killed. Everything happens in
# a temporary folder; the real settings in ~/Library/Application Support/MytView are not touched.
#
#   desktop/test.sh          tests the assembled app (run desktop/package.sh first)
#   MYTVIEW_APP=<path to a .app> desktop/test.sh    tests an app assembled somewhere else
#   desktop/test.sh --dev    tests target/debug against server/ (needs MYTVIEW_NODE or node on PATH,
#                            and a current server/build)
set -u
. "$(dirname "$0")/layout.sh" # ROOT, DESKTOP, SERVER
T="$(mktemp -d)"
trap 'kill -9 "${SHELL_PID:-}" 2>/dev/null; pkill -9 -g "$(cat "$T/home/data/server.pid" 2>/dev/null)" 2>/dev/null; rm -rf "$T"' EXIT

if [ "${1:-}" = "--dev" ]; then
  BIN="$DESKTOP/target/debug/mytview-desktop"
  . "$DESKTOP/find-node.sh"
  find_node || exit 1
  export MYTVIEW_NODE="$NODE" MYTVIEW_SERVER_DIR="$SERVER"
else
  APP="${MYTVIEW_APP:-$DESKTOP/dist/MytView Desktop.app}"
  BIN="$APP/Contents/MacOS/mytview-desktop"
  unset MYTVIEW_NODE MYTVIEW_SERVER_DIR MYTVIEW_FFMPEG_DIR # the app must find its own runtime, server and ffmpeg
fi
[ -x "$BIN" ] || { echo "Not built: $BIN" >&2; exit 1; }

mkdir -p "$T/home" "$T/media" "$T/out"
# A small media folder: two channels of two videos each, so the first run has something to suggest.
for c in "Channel A" "Channel B"; do
  mkdir -p "$T/media/videos/$c"
  for v in one two; do
    : > "$T/media/videos/$c/$v.mp4"
    printf '{"id":"%s-%s","title":"%s","duration":60}' "$c" "$v" "$v" > "$T/media/videos/$c/$v.info.json"
  done
done
# With an assembled app, one real video and its picture, made by the app's own ffmpeg: what
# section 3 plays and resizes. (A signed app's ffmpeg runs under the hardened runtime, started by
# a Node that does too: this is the check that the whole chain still works once signed.)
FF="${APP:-}/Contents/Helpers/ffmpeg"
if [ -x "$FF" ]; then
  "$FF" -nostdin -v error -f lavfi -i "testsrc=size=640x360:rate=25:duration=6" \
      -f lavfi -i "sine=frequency=440:duration=6" -c:v libx264 -pix_fmt yuv420p -g 25 -c:a aac -shortest \
      "$T/media/videos/Channel A/clip.mp4" \
    && "$FF" -nostdin -v error -f lavfi -i "testsrc=size=1280x720:rate=1:duration=1" -frames:v 1 \
      "$T/media/videos/Channel A/clip.jpg" \
    && printf '{"id":"clip1","title":"clip","duration":6}' > "$T/media/videos/Channel A/clip.info.json" \
    || { echo "The app's ffmpeg could not make the test clip." >&2; exit 1; }
fi
export MYTVIEW_DESKTOP_HOME="$T/home" MYTVIEW_MEDIA_ROOT="$T/media"
pass=0; fail=0
ok()    { echo "  ok    $1"; pass=$((pass + 1)); }
bad()   { echo "  FAIL  $1"; fail=$((fail + 1)); }
check() { if eval "$2"; then ok "$1"; else bad "$1"; fi; }
alive() { [ -n "${1:-}" ] && kill -0 "$1" 2>/dev/null; }
server_pid() { cat "$T/home/data/server.pid" 2>/dev/null; }
seconds() { perl -MTime::HiRes=time -e 'printf "%.2f", time'; }
get() { curl -s -o /dev/null -w '%{http_code}' "$@"; }

start_shell() { # $1 = where its output goes; returns once it has printed a sign-in link
  "$BIN" --headless > "$1" 2> "$1.err" &
  SHELL_PID=$!
  for _ in $(seq 1 150); do
    grep -q '^URL ' "$1" 2>/dev/null && return 0
    kill -0 $SHELL_PID 2>/dev/null || return 1
    sleep 0.2
  done
  return 1
}

echo "== 1. first run"
t0=$(seconds)
start_shell "$T/out/run1" && ok "started and printed a sign-in link" || { bad "did not start"; cat "$T/out/run1.err"; exit 1; }
echo "        start to ready: $(echo "$(seconds) - $t0" | bc) s"
PORT=$(awk '/^READY/{print $2}' "$T/out/run1"); URL=$(awk '/^URL/{print $2}' "$T/out/run1")
BASE="http://127.0.0.1:$PORT"
SP=$(server_pid)
check "the server process is running" 'alive "$SP"'
check "it listens on 127.0.0.1 only" '[ "$(lsof -nP -a -p "$SP" -iTCP -sTCP:LISTEN 2>/dev/null | awk "NR>1{print \$9}" | sort -u)" = "127.0.0.1:$PORT" ]'
check "it is in its own process group" '[ "$(ps -o pgid= -p "$SP" | tr -d " ")" = "$SP" ]'
check "the settings file is private (0600)" '[ "$(stat -f %Lp "$T/home/data/settings.json")" = "600" ]'
check "the settings hold a generated password and a token" 'grep -q "\"password\": \"[0-9a-f]\{48\}\"" "$T/home/data/settings.json" && grep -q "\"token\": \"..*\"" "$T/home/data/settings.json"'

echo "== 2. the sign-in link"
JAR="$T/out/jar"
landed=$(curl -s -o /dev/null -c "$JAR" -w '%{http_code} %{redirect_url}' "$URL")
check "the link answers with a redirect (303)" '[ "${landed%% *}" = "303" ]'
check "it sets a session cookie" 'grep -q "session" "$JAR"'
check "with no library yet it lands where libraries are added" '[ "${landed##*/admin/}" = "libraries" ]'
check "that page loads signed in (200)" '[ "$(get -b "$JAR" "$BASE/admin/libraries")" = "200" ]'
found=$(curl -s -b "$JAR" "$BASE/admin/libraries/suggest")
check "it suggests the folder of channels as a channels library" 'echo "$found" | grep -q "\"path\":\"videos\",\"name\":\"Videos\",\"format\":\"channels\",\"confident\":true,\"items\":2"'
check "the home page loads signed in (200)" '[ "$(get -b "$JAR" "$BASE/")" = "200" ]'
me=$(curl -s -b "$JAR" "$BASE/api/v1/me")
check "the signed-in user is the local owner" 'echo "$me" | grep -q "\"username\":\"local\"" && echo "$me" | grep -q "\"isOwner\":true"'
check "the same link does not work twice (401)" '[ "$(get "$URL")" = "401" ]'
check "without the link a visitor is sent to the login page" '[ "$(get "$BASE/")" = "303" ]'
check "nobody else can sign up (the first-account rule is used up)" '[ "$(get -H "Accept: text/html" --data "username=intruder&password=hunter22" "$BASE/signup")" = "403" ]'

if [ -x "$FF" ]; then
  echo "== 3. the app's own ffmpeg and ffprobe"
  added=$(curl -s -b "$JAR" -H 'x-sveltekit-action: true' -H "Origin: $BASE" "$BASE/admin/libraries?/add" \
    --data-urlencode name=Videos --data-urlencode path=videos --data-urlencode format=channels --data-urlencode showInRecent=on)
  check "a library is added" 'echo "$added" | grep -q "\"type\":\"success\""'
  for _ in $(seq 1 50); do curl -s -b "$JAR" "$BASE/api/videos?watched=1" | grep -q '"id":"clip1"' && break; sleep 0.2; done
  check "the real clip is indexed" 'curl -s -b "$JAR" "$BASE/api/videos?watched=1" | grep -q "\"id\":\"clip1\""'
  # The picture is 1280 wide. A 480 one back means ffmpeg resized it; without ffmpeg the server
  # sends the original. (A few tries: the first answer can be the original while the copy is made.)
  width=""
  for _ in $(seq 1 25); do
    curl -s -b "$JAR" -o "$T/out/thumb" "$BASE/thumb/clip1?w=480"
    width=$(sips -g pixelWidth "$T/out/thumb" 2>/dev/null | awk '/pixelWidth/{print $2}')
    [ "$width" = "480" ] && break; sleep 0.2
  done
  check "a picture comes back resized to 480 (ffmpeg, the image cache)" '[ "$width" = "480" ]'
  segment() { # $1 = query; fetches the playlist's first segment into $T/out/seg, prints the status
    local line
    line=$(curl -s -b "$JAR" "$BASE/hls/v/clip1/index.m3u8$1" | grep -v '^#' | head -1)
    case "$line" in
      "") echo "no playlist"; return ;;
      http*) ;;
      /*) line="$BASE$line" ;;
      *) line="$BASE/hls/v/clip1/$line" ;;
    esac
    curl -s -o "$T/out/seg" -w '%{http_code}' --max-time 60 "$line"
  }
  first_byte() { head -c 1 "$T/out/seg" 2>/dev/null | xxd -p; } # 47 = an MPEG-TS segment
  check "live HLS: a segment is encoded (ffmpeg, libx264 and aac)" '[ "$(segment "")" = "200" ] && [ "$(first_byte)" = "47" ]'
  check "stream copy: a segment is cut from the file (ffprobe finds the keyframes)" '[ "$(segment "?mode=copy")" = "200" ] && [ "$(first_byte)" = "47" ]'
fi

echo "== 4. stop"
t0=$(seconds); kill -TERM $SHELL_PID; wait $SHELL_PID; rc=$?
echo "        stop took $(echo "$(seconds) - $t0" | bc) s"
check "the shell exits cleanly (code 0)" '[ "$rc" = "0" ]'
check "the server is gone" '! alive "$SP"'
check "the port is free again" '! lsof -nP -iTCP:$PORT -sTCP:LISTEN >/dev/null 2>&1'
check "the pid file is removed" '[ ! -e "$T/home/data/server.pid" ]'

echo "== 5. second run"
start_shell "$T/out/run2" && ok "started again" || { bad "the second start failed"; cat "$T/out/run2.err"; }
check "a new sign-in link works" '[ "$(get "$(awk "/^URL/{print \$2}" "$T/out/run2")")" = "303" ]'
check "still exactly one account" '[ "$(sqlite3 "$T/home/data/state.db" "select count(*) from users")" = "1" ]'
check "the same port as before" '[ "$(awk "/^READY/{print \$2}" "$T/out/run2")" = "$PORT" ]'

echo "== 6. the shell is killed; the next start cleans up"
SP2=$(server_pid); kill -9 $SHELL_PID; wait $SHELL_PID 2>/dev/null; sleep 0.5
check "the server outlives a killed shell (the case to recover from)" 'alive "$SP2"'
start_shell "$T/out/run3" && ok "started over the leftover" || { bad "the third start failed"; cat "$T/out/run3.err"; }
check "the leftover server was stopped" '! alive "$SP2"'
check "it took the same port back" '[ "$(awk "/^READY/{print \$2}" "$T/out/run3")" = "$PORT" ]'
kill -TERM $SHELL_PID; wait $SHELL_PID
check "nothing is left running" '! alive "$(server_pid)" && ! lsof -nP -iTCP:$PORT -sTCP:LISTEN >/dev/null 2>&1'

echo; echo "passed $pass, failed $fail"
[ "$fail" = "0" ]
