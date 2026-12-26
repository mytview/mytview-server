#!/bin/bash
# An update, end to end, on this Mac only (the spike in desktop/src/updates.rs). Two versions of a
# test copy of the app are built and signed, a feed for them is made and served from this Mac, the
# older one is opened and told to look for updates, and Sparkle is taken through its own windows
# until the newer one is running. Checked on the way: the server stops and starts again, the data
# is all there afterwards, and what was downloaded. Then twice more from the older version: with
# the whole disk image when the feed has no file of differences, and with another disk image
# put in the update's place, which has to be refused. Last, the app is asked to quit while its
# folder dialog is open, which is what an update does to an app that happens to be showing it.
#
# Nothing here reaches the installed app or its data. The test copy has a name and an identifier
# of its own ("MytView Desktop Test"), keeps everything in a temporary folder, and refuses to
# start without it. The update key is made here and thrown away with the folder. Nothing leaves
# this Mac except what signing asks of Apple's timestamp server.
#
# The test copy's window and Sparkle's windows DO appear on screen while this runs. Its buttons
# are pressed from inside the app (the test hook, desktop/src/probe.rs), so no permission to
# control the computer is needed and it runs the same with the screen locked. It takes about
# nine minutes, most of it building, signing and comparing two apps of 170 MB.
#
#   desktop/package.sh        once before, so that the Node runtime and ffmpeg are there
#   desktop/test-update.sh    needs the Developer ID certificate in the keychain
#   desktop/test-update.sh --try    to see it yourself: builds the two versions WITHOUT the test
#                             hook, serves the feed, opens the older one in front and waits. Choose
#                             "Check for Updates…" in its menu and go through Sparkle's windows by
#                             hand; press Return in the terminal when done and everything is
#                             stopped and removed.
#   KEEP=1 ...                leave the temporary folder behind
#   MYTVIEW_UPDATE_WORK=<folder> ...   work there instead (an empty or new folder; it is kept)
set -u
TRY=0; HOOK=--probe
[ "${1:-}" = "--try" ] && TRY=1 && HOOK=
. "$(dirname "$0")/layout.sh" # ROOT, DESKTOP, SERVER
NAME="MytView Desktop Test"
ID="com.mytview.desktop.test"
if [ -n "${MYTVIEW_UPDATE_WORK:-}" ]; then
  mkdir -p "$MYTVIEW_UPDATE_WORK" && T="$(cd "$MYTVIEW_UPDATE_WORK" && pwd)" && KEEP=1
else
  T="$(mktemp -d)"
fi
RUN="$T/run/$NAME.app"
BIN="$RUN/Contents/MacOS/mytview-desktop"
HOME_DIR="$T/home"

UNPACKED="$HOME/Library/Caches/Sparkle_generate_appcast"

shell_pid() { pgrep -f "$BIN" | head -1; }
cleanup() {
  for pid in $(pgrep -f "$BIN"); do kill -TERM "$pid" 2>/dev/null; done
  sleep 1.5
  for pid in $(pgrep -f "$BIN"); do kill -9 "$pid" 2>/dev/null; done
  pkill -9 -g "$(cat "$HOME_DIR/data/server.pid" 2>/dev/null)" 2>/dev/null
  [ -n "${FEED_PID:-}" ] && kill "$FEED_PID" 2>/dev/null
  # What Sparkle keeps for an app, under the test copy's identifier only.
  defaults delete "$ID" >/dev/null 2>&1
  rm -rf "$HOME/Library/Caches/$ID" "$HOME/Library/HTTPStorages/$ID"
  # What its feed tool unpacked to compare the two apps (170 MB each): only what this run added.
  if [ -f "$T/out/unpacked.before" ]; then
    for entry in $(ls "$UNPACKED" 2>/dev/null); do
      grep -qx "$entry" "$T/out/unpacked.before" || rm -rf "$UNPACKED/$entry"
    done
    rmdir "$UNPACKED" 2>/dev/null
  fi
  [ "${KEEP:-0}" = 1 ] && echo "kept: $T" || rm -rf "$T"
}
trap cleanup EXIT

pass=0; fail=0
ok()    { echo "  ok    $1"; pass=$((pass + 1)); }
bad()   { echo "  FAIL  $1${2:+   ($2)}"; fail=$((fail + 1)); }
check() { if eval "$2"; then ok "$1"; else bad "$1"; fi; }
alive() { [ -n "${1:-}" ] && kill -0 "$1" 2>/dev/null; }
seconds() { perl -MTime::HiRes=time -e 'printf "%.1f", time'; }
size() { stat -f %z "$1"; }
mb() { echo "$1" | awk '{printf "%.1f MB", $1 / 1000000}'; }
die() { echo "$*" >&2; exit 1; }

# --- what it needs ------------------------------------------------------------------------------------
NODE="$(ls -d "$DESKTOP"/vendor/node-v*-darwin-arm64/bin/node 2>/dev/null | sort -V | tail -1)"
FF="$(ls -d "$DESKTOP"/vendor/ffmpeg-*/bin/ffmpeg 2>/dev/null | sort -V | tail -1)"
[ -x "$NODE" ] && [ -x "$FF" ] || die "Run desktop/package.sh once first: this uses the Node runtime and the ffmpeg it fetches and builds."
[ -f "$SERVER/build/index.js" ] || die "The server's build is missing: run desktop/package.sh once first."
security find-identity -v -p codesigning | grep -q "Developer ID Application" \
  || die "No Developer ID Application certificate in the keychain: both versions have to be signed."
pgrep -f "/$NAME.app/Contents/MacOS/mytview-desktop" >/dev/null && die "$NAME is already running: quit it first."

OLD="$(sed -n 's/^[[:space:]]*"version": "\(.*\)",$/\1/p' "$SERVER/package.json" | head -1)"
NEW="${OLD%.*}.$(( ${OLD##*.} + 1 ))"
FEED_PORT="$(python3 -c 'import socket; s = socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1])')"
FEED="http://127.0.0.1:$FEED_PORT"
mkdir -p "$T/out" "$T/feed" "$T/run" "$HOME_DIR/data" "$T/media/videos/Channel A" "$T/empty-home"

# The update key: 32 random bytes are the whole private key (what Sparkle's key file holds); the
# public key that goes into the app is worked out from them.
"$NODE" -e '
const c = require("crypto"), fs = require("fs"), dir = process.argv[1];
const seed = c.randomBytes(32);
const der = Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), seed]);
const pub = c.createPublicKey(c.createPrivateKey({ key: der, format: "der", type: "pkcs8" }))
  .export({ format: "der", type: "spki" }).subarray(-32);
fs.writeFileSync(dir + "/key", seed.toString("base64"), { mode: 0o600 });
fs.writeFileSync(dir + "/key.pub", pub.toString("base64"));' "$T/out" || die "Could not make an update key."
export MYTVIEW_UPDATE_FEED="$FEED/appcast.xml" MYTVIEW_UPDATE_KEY="$(cat "$T/out/key.pub")"

echo "== 1. two versions of a test copy, signed, with the updater ($OLD and $NEW)"
for v in "$OLD" "$NEW"; do
  "$DESKTOP/package.sh" --keep-server --sign --dmg $HOOK --scratch "$HOME_DIR" --as-version "$v" --out "$T/$v" \
    > "$T/out/package-$v.log" 2>&1 || { tail -20 "$T/out/package-$v.log"; die "Could not build version $v."; }
done
A="$T/$OLD/$NAME.app"; B="$T/$NEW/$NAME.app"
SPARKLE_BIN="$(ls -d "$DESKTOP"/vendor/Sparkle-*/bin | sort -V | tail -1)"
team() { codesign -dv "$1" 2>&1 | sed -n 's/^TeamIdentifier=//p'; }
check "both are signed and verify, Sparkle included" 'codesign --verify --deep --strict "$A" && codesign --verify --deep --strict "$B"'
check "Sparkle's installer carries the app's own signature (macOS lets it replace the app for that)" \
  '[ -n "$(team "$A")" ] && [ "$(team "$A/Contents/Frameworks/Sparkle.framework/Versions/B/Autoupdate")" = "$(team "$A")" ]'
check "the feed address and the public key are in the app" \
  '[ "$(/usr/libexec/PlistBuddy -c "Print :SUFeedURL" "$A/Contents/Info.plist")" = "$MYTVIEW_UPDATE_FEED" ] && [ "$(/usr/libexec/PlistBuddy -c "Print :SUPublicEDKey" "$A/Contents/Info.plist")" = "$MYTVIEW_UPDATE_KEY" ]'
# Started with no folder given, and with HOME pointing at an empty folder so that even a copy
# that did start could not find the installed app's data.
said="$(HOME="$T/empty-home" env -u MYTVIEW_DESKTOP_HOME -u MYTVIEW_PROBE_DIR "$A/Contents/MacOS/mytview-desktop" --headless 2>&1)"; code=$?
check "started without its folder, the test copy refuses and makes nothing" \
  '[ "$code" = 1 ] && echo "$said" | grep -q "is a test copy" && [ -z "$(ls -A "$T/empty-home")" ]'

echo "== 2. the feed"
ls "$UNPACKED" 2>/dev/null > "$T/out/unpacked.before"
cp "$T/$OLD/${NAME// /-}-$OLD.dmg" "$T/$NEW/${NAME// /-}-$NEW.dmg" "$T/feed/"
"$SPARKLE_BIN/generate_appcast" --ed-key-file "$T/out/key" --download-url-prefix "$FEED/" "$T/feed" > "$T/out/appcast.log" 2>&1 \
  || { tail -20 "$T/out/appcast.log"; die "Could not make the feed."; }
DELTA="$(ls "$T/feed"/*.delta 2>/dev/null | head -1)"
check "the feed offers $NEW, signed with the key" 'grep -q "<sparkle:version>$NEW</sparkle:version>" "$T/feed/appcast.xml" && grep -q "sparkle:edSignature=" "$T/feed/appcast.xml"'
check "and a file of only what differs from $OLD" '[ -f "$DELTA" ] && grep -q "sparkle:deltaFrom=\"$OLD\"" "$T/feed/appcast.xml"'
echo "        the whole app, as a disk image: $(mb "$(size "$T/feed/${NAME// /-}-$NEW.dmg")")"
[ -f "$DELTA" ] && echo "        what differs from $OLD:          $(size "$DELTA" | awk '{printf "%.0f KB", $1 / 1000}')  (two builds of the same sources)"
# The feed, served from this Mac. Each request is written down with what it says about the asker.
python3 - "$FEED_PORT" "$T/feed" > "$T/out/feed.log" 2>&1 <<'PY' &
import functools, http.server, sys
class Feed(http.server.SimpleHTTPRequestHandler):
    def log_message(self, fmt, *args):
        agent = self.headers.get("User-Agent", "-") if getattr(self, "headers", None) else "-"
        sys.stderr.write("%s | User-Agent: %s\n" % (fmt % args, agent)); sys.stderr.flush()
http.server.ThreadingHTTPServer(("127.0.0.1", int(sys.argv[1])),
                                functools.partial(Feed, directory=sys.argv[2])).serve_forever()
PY
FEED_PID=$!
disown "$FEED_PID"

echo "== 3. version $OLD runs"
"$FF" -nostdin -v error -f lavfi -i "testsrc=size=640x360:rate=25:duration=6" -f lavfi -i "sine=frequency=440:duration=6" \
    -c:v libx264 -pix_fmt yuv420p -g 25 -c:a aac -shortest "$T/media/videos/Channel A/clip.mp4" \
  && printf '{"id":"clip1","title":"clip","duration":6}' > "$T/media/videos/Channel A/clip.info.json" \
  || die "ffmpeg could not make the test clip."
# The app with a window, where "Check for Updates…" is in the app's own menu (src/shell.rs).
printf '{ "mediaRoot": "%s", "port": 8760 }\n' "$T/media" > "$HOME_DIR/data/settings.json"
chmod 600 "$HOME_DIR/data/settings.json"
defaults delete "$ID" >/dev/null 2>&1
ditto "$A" "$RUN"

LOG="$HOME_DIR/data/desktop.log"
# count <text> <file>: how many lines of the file hold the text (0 when there is no file yet)
count() { local n; n="$(grep -c -- "$1" "$2" 2>/dev/null)"; echo "${n:-0}"; }
starts() { count 'ready, owner signed in' "$LOG"; }
requests() { count 'GET ' "$T/out/feed.log"; }
# fetched <n>: what the feed was asked for after its first n requests
fetched() { tail -n +"$(( $1 + 1 ))" "$T/out/feed.log" | sed -n 's/.*"GET \([^ ]*\) .*/\1/p' | tr '\n' ' '; }
# ready <n>: waits until the log says "ready" for the n-th time
ready() { for _ in $(seq 1 240); do [ "$(starts)" -ge "$1" ] && return 0; sleep 0.25; done; return 1; }
# open_app: opens what is in the run folder, as a double-click would, and waits until it is ready.
# Behind what the person is doing, except when they asked to try it themselves.
open_app() { local n; n="$(starts)"; if [ "$TRY" = 1 ]; then open -n "$RUN"; else open -g -n "$RUN"; fi; ready "$(( n + 1 ))"; }
# stop_app: tells the app to stop; true when it and its server are both gone
stop_app() {
  local pid node
  pid="$(shell_pid)"; node="$(cat "$HOME_DIR/data/server.pid" 2>/dev/null)"
  kill -TERM "$pid" 2>/dev/null
  for _ in $(seq 1 40); do alive "$pid" || break; sleep 0.25; done
  ! alive "$pid" && ! alive "$node"
}
# back_to_old: the older version in the run folder again, with the data as it is
back_to_old() { rm -rf "$RUN"; ditto "$A" "$RUN"; }
version_on_disk() { /usr/libexec/PlistBuddy -c "Print :CFBundleShortVersionString" "$RUN/Contents/Info.plist" 2>/dev/null; }
home_of() { ps eww -p "$1" -o command= 2>/dev/null | tr ' ' '\n' | sed -n 's/^MYTVIEW_DESKTOP_HOME=//p' | head -1; }
port() { sed -n 's/.*server started on [0-9.]*:\([0-9]*\).*/\1/p' "$LOG" | tail -1; }
api() { curl -s -H "Authorization: Bearer $TOKEN" "$@"; }
# What the person would miss if it were gone: the account, the libraries, the index, where they stopped.
state() {
  api "$BASE/api/v1/me" | python3 -c 'import json,sys; d=json.load(sys.stdin); print("account", d["username"], d["isOwner"])'
  api "$BASE/api/v1/libraries" | python3 -c 'import json,sys; print("libraries", [x["name"] for x in json.load(sys.stdin)["items"]])'
  api "$BASE/api/v1/videos?watched=1" | python3 -c 'import json,sys; print("videos", [(x["id"], x["position"]) for x in json.load(sys.stdin)["items"]])'
}

open_app && ok "it started and signed its owner in" || { bad "it did not start"; cat "$LOG" 2>/dev/null; exit 1; }
PID1="$(shell_pid)"; NODE1="$(cat "$HOME_DIR/data/server.pid")"
check "it runs version $OLD" '[ "$(version_on_disk)" = "$OLD" ]'
check "macOS gave it its own data folder" '[ "$(home_of "$PID1")" = "$HOME_DIR" ]'
check "the updater is loaded" 'grep -q "updates: Sparkle started" "$LOG"'
TOKEN="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["token"])' "$HOME_DIR/data/settings.json")"
BASE="http://127.0.0.1:$(port)"
added="$(api -H 'x-sveltekit-action: true' -H "Origin: $BASE" "$BASE/admin/libraries?/add" \
  --data-urlencode name=Videos --data-urlencode path=videos --data-urlencode format=channels --data-urlencode showInRecent=on)"
for _ in $(seq 1 50); do api "$BASE/api/v1/videos?watched=1" | grep -q '"id":"clip1"' && break; sleep 0.2; done
api -X POST -H 'content-type: application/json' "$BASE/api/v1/watch/clip1" -d '{"position":3,"duration":6}' > /dev/null
before="$(state)"
check "it has a library, a video and a place the viewer stopped at" 'echo "$before" | grep -q "clip1., 3"'
sleep 3
check "nobody has been asked yet: the feed has had no request" '[ ! -s "$T/out/feed.log" ]'

if [ "$TRY" = 1 ]; then
  echo
  echo "Version $OLD of \"$NAME\" is open, and a feed on this Mac offers it $NEW."
  echo "In its menu bar choose  $NAME > Check for Updates…  and go through it by hand."
  echo "Press Return here when you are done: everything is then stopped and removed."
  read -r _
  echo "        what the feed was asked for:"; sed 's/^/        /' "$T/out/feed.log"
  echo "        on disk now: version $(version_on_disk)"
  exit 0
fi

# ask <kind> <value> [seconds]: one command to the app's test hook; prints the answer on one line.
ask() {
  python3 - "$HOME_DIR/probe" "$1" "$2" "${3:-5}" <<'PY'
import json, os, sys, time, uuid
d, kind, value, wait = sys.argv[1], sys.argv[2], sys.argv[3], float(sys.argv[4])
ident = uuid.uuid4().hex[:8]
with open(os.path.join(d, "cmd.tmp"), "w") as f:
    json.dump({"id": ident, kind: value}, f)
os.rename(os.path.join(d, "cmd.tmp"), os.path.join(d, "cmd.json"))
out, deadline = os.path.join(d, f"out-{ident}.json"), time.time() + wait
while time.time() < deadline:
    if os.path.exists(out):
        text = open(out).read(); os.remove(out)
        print(text.replace("\n", " ")); sys.exit(0)
    time.sleep(0.1)
print("NO ANSWER")
PY
}
# button <json of the windows> <title>: true when one of them has that button, ready to be pressed
button() { python3 -c 'import json,sys
try: v = json.loads(sys.argv[1])
except Exception: sys.exit(1)
sys.exit(0 if any(b["title"] == sys.argv[2] and b["enabled"] for w in v for b in w["buttons"]) else 1)' "$1" "$2"; }
# until_button <seconds> <title>: waits for it; prints the windows as they were last seen
until_button() {
  local end=$(( $(date +%s) + $1 )) got=""
  while [ "$(date +%s)" -le "$end" ]; do
    got="$(ask native list 3)"; button "$got" "$2" && { echo "$got"; return 0; }
    sleep 0.5
  done
  echo "$got"; return 1
}
# texts <json of the windows>: what Sparkle's windows say, a line each
texts() { python3 -c 'import json,sys
for w in json.loads(sys.argv[1]):
    for t in w["texts"]: print("        | " + t.replace("\n", " "))
    print("        | [" + "] [".join(b["title"] for b in w["buttons"] if b["title"]) + "]")' "$1" 2>/dev/null; }

echo "== 4. Check for Updates…, Install Update, Install and Relaunch"
ask menu app.updates > /dev/null
seen="$(until_button 30 "Install Update")" && ok "Sparkle offers the update" || bad "no offer of an update" "$seen"
texts "$seen"
check "that took one request, for the feed" '[ "$(requests)" = 1 ] && grep -q "GET /appcast.xml" "$T/out/feed.log"'
echo "        the request said: $(sed -n 's/.*| User-Agent: //p' "$T/out/feed.log" | head -1)"
ask press "Install Update" > /dev/null
seen="$(until_button 120 "Install and Relaunch")" && ok "it is downloaded, checked against the key and ready" || bad "the update did not get ready" "$seen"
texts "$seen"
t0="$(seconds)"; n="$(starts)"
ask press "Install and Relaunch" > /dev/null
ready "$(( n + 1 ))" && ok "the app is running again" || bad "the app did not come back" "$(tail -5 "$LOG")"
PID2="$(shell_pid)"; NODE2="$(cat "$HOME_DIR/data/server.pid" 2>/dev/null)"
BASE="http://127.0.0.1:$(port)"
echo "        from the button to MytView answering again: $(echo "$(seconds) - $t0" | bc) s"
check "it is version $NEW now" '[ "$(version_on_disk)" = "$NEW" ]'
check "it is another process, and the old one is gone" '[ -n "$PID2" ] && [ "$PID2" != "$PID1" ] && ! alive "$PID1"'
# With a server running, the Dock's own Quit only closes the window (src/quit.rs). An update is
# not the Dock: it has to end the whole program, or the files of a running server are replaced.
echo "        the shell was asked to quit by: $(sed -n 's/.*asked to quit by //p' "$LOG" | tail -1)"
check "the updater's request was taken as one to end everything" \
  '[ "$(grep -c "asked to quit by" "$LOG")" -ge 1 ] && ! grep "asked to quit by" "$LOG" | tail -1 | grep -q "the server stays"'
check "the old server was stopped, and before the new one started" \
  '! alive "$NODE1" && [ "$NODE2" != "$NODE1" ] && [ "$(grep -n "server stopped" "$LOG" | tail -1 | cut -d: -f1)" -lt "$(grep -n "server started" "$LOG" | tail -1 | cut -d: -f1)" ]'
check "macOS gave the new one the same data folder" '[ "$(home_of "$PID2")" = "$HOME_DIR" ]'
check "the app as it is now on disk still verifies" 'codesign --verify --deep --strict "$RUN"'
after="$(state)"
check "the account, the library, the video and the place stopped at are all there" '[ -n "$after" ] && [ "$after" = "$before" ]'
[ "$after" = "$before" ] || { echo "$before"; echo "---"; echo "$after"; }
got="$(fetched 1)"
check "only the file of what differs was downloaded" 'echo "$got" | grep -q "\.delta" && ! echo "$got" | grep -q "\.dmg"'
echo "        downloaded: $got"

echo "== 5. the second start, and looking again"
seen="$(until_button 30 "Check Automatically")" && ok "on its second start Sparkle asks whether to look by itself" || bad "the question did not come" "$seen"
texts "$seen"
ask press "Don’t Check" > /dev/null
sleep 1
check "the answer is kept (no)" '[ "$(defaults read "$ID" SUEnableAutomaticChecks 2>/dev/null)" = 0 ]'
asked="$(requests)"
ask menu app.updates > /dev/null
seen="$(until_button 30 "OK")" && ok "asked again, it says there is nothing newer" || bad "no answer to looking again" "$seen"
texts "$seen"
ask press "OK" > /dev/null
check "that was one more request for the feed, and no download" '[ "$(requests)" = "$(( asked + 1 ))" ]'
check "told to stop, the app and its server both end" 'stop_app'

echo "== 6. the same update from the whole disk image"
# What a Mac gets when no file of differences fits it: one that skipped a version, say.
back_to_old
python3 - "$T/feed/appcast.xml" <<'PY'
import re, sys
text = open(sys.argv[1]).read()
open(sys.argv[1], "w").write(re.sub(r"\s*<sparkle:deltas>.*?</sparkle:deltas>", "", text, flags=re.S))
PY
asked="$(requests)"
open_app && ok "version $OLD runs again, on the same data" || bad "it did not start" "$(tail -5 "$LOG")"
ask menu app.updates > /dev/null
seen="$(until_button 30 "Install Update")" && ok "Sparkle offers the update" || bad "no offer of an update" "$seen"
ask press "Install Update" > /dev/null
seen="$(until_button 240 "Install and Relaunch")" && ok "it is downloaded, opened, checked and ready" || bad "the update did not get ready" "$seen"
t0="$(seconds)"; n="$(starts)"
ask press "Install and Relaunch" > /dev/null
ready "$(( n + 1 ))" && ok "the app is running again" || bad "the app did not come back" "$(tail -5 "$LOG")"
BASE="http://127.0.0.1:$(port)"
echo "        from the button to MytView answering again: $(echo "$(seconds) - $t0" | bc) s"
got="$(fetched "$asked")"
check "the disk image was downloaded" 'echo "$got" | grep -q "\.dmg"'
echo "        downloaded: $got"
check "it is version $NEW now, and verifies" '[ "$(version_on_disk)" = "$NEW" ] && codesign --verify --deep --strict "$RUN"'
after="$(state)"
check "the data is all there" '[ -n "$after" ] && [ "$after" = "$before" ]'
check "told to stop, the app and its server both end" 'stop_app'

echo "== 7. another disk image put in the update's place"
back_to_old
# A real disk image under the new version's name: the older version's, which the same certificate
# signed. The feed still gives the signature the key made for the real one. (A damaged image is
# refused too, but as one that cannot be opened, which says nothing about the key.)
cp "$T/feed/${NAME// /-}-$OLD.dmg" "$T/feed/${NAME// /-}-$NEW.dmg"
open_app && ok "version $OLD runs again" || bad "it did not start" "$(tail -5 "$LOG")"
PID3="$(shell_pid)"
ask menu app.updates > /dev/null
seen="$(until_button 30 "Install Update")" && ok "Sparkle offers the update" || bad "no offer of an update" "$seen"
ask press "Install Update" > /dev/null
seen="$(until_button 240 "Cancel Update")" && ok "Sparkle stops, with a message" || bad "no message" "$seen"
texts "$seen"
check "the message says the update is not signed as it should be" 'echo "$seen" | grep -q "improperly signed"'
ask press "Cancel Update" > /dev/null
sleep 1
check "version $OLD is still what is on disk, still running, still answering" \
  '[ "$(version_on_disk)" = "$OLD" ] && alive "$PID3" && [ "$(shell_pid)" = "$PID3" ] && [ "$(state)" = "$before" ]'
check "told to stop, the app and its server both end" 'stop_app'

echo "== 8. told to quit while it asks for the media folder"
# The request a restart of the Mac and an update's installer send. The app used to wait for ever
# here (desktop/src/shell.rs, ask_folder).
back_to_old
mv "$HOME_DIR/data/settings.json" "$T/out/settings.kept"
printf '{}\n' > "$HOME_DIR/data/settings.json"
open -g -n "$RUN"
for _ in $(seq 1 40); do [ -n "$(shell_pid)" ] && break; sleep 0.25; done
PID4="$(shell_pid)"
# With no media folder the window opens on the page where one is chosen; its button asks for the
# folder dialog.
for _ in $(seq 1 40); do [ "$(ask eval 'location.href' 2)" = '"mytview://app/settings"' ] && break; sleep 0.25; done
ask eval 'window.ipc.postMessage(JSON.stringify({do: "folder"})); 1' > /dev/null
sleep 3
sample "$PID4" 1 -file "$T/out/dialog.txt" > /dev/null 2>&1
check "with no media folder chosen, the folder dialog is open" 'grep -q "NSSavePanel runModal" "$T/out/dialog.txt"'
cat > "$T/out/quit.swift" <<'SWIFT'
import AppKit
let app = NSRunningApplication(processIdentifier: pid_t(CommandLine.arguments[1])!)
print(app?.terminate() ?? false)
SWIFT
asked="$(swift "$T/out/quit.swift" "$PID4" 2>/dev/null)"
for _ in $(seq 1 40); do alive "$PID4" || break; sleep 0.25; done
check "asked to quit, it ends" '[ "$asked" = true ] && ! alive "$PID4"'
mv "$T/out/settings.kept" "$HOME_DIR/data/settings.json"

echo
echo "$pass passed, $fail failed"
[ "$fail" = 0 ]
