#!/bin/bash
# The app with a window of its own (desktop/src/shell.rs and window.rs), checked from the inside:
# the app is built with its test hook (the `probe` feature, desktop/src/probe.rs), opens its window
# against a small media folder made here, and this script runs scripts in the page, chooses menu
# items by their ids and reads what the page and the shell did.
#
# Parts 1 to 11 are the window: first run, playback, captions, the menus, links. Parts 12 to 16 are
# what the app and the server's menu bar icon each stand for: Quit leaves the server running, a
# backup downloaded and restored in the window, Stop Server takes the icon away, the other servers,
# an app with no server, a first run, and who may end the whole program. Part 17 is Share on My
# Network: for a moment this Mac's server (the test's own, on its temporary folder) answers on the
# network, behind a name and a password made here. An app that is not signed may make macOS ask
# whether "node" may accept connections; either answer is fine for the test.
#
# The window DOES appear on screen while this runs (a web view only plays in a real window), and
# so does a Dock icon for as long as the window is open. It stays behind what you are doing, takes
# no keyboard, makes no menu bar icon, opens nothing in your browser, and the clips are silent.
# Everything happens in a temporary folder; the real settings and the installed app's cookies are
# not touched. Part 16 opens the Dock icon's own menu for a moment to choose Quit there, when this
# terminal is allowed to control the computer. It is skipped when not, and when another copy of
# the app is running: the Dock is asked by name, and that copy has the same one.
#
#   desktop/package.sh --probe --out desktop/dist/probe      once, and after a change
#   desktop/test-window.sh                                   tests that app
#   MYTVIEW_APP=<path to a .app> desktop/test-window.sh      tests an app assembled somewhere else
#   desktop/test-window.sh --dev    tests target/debug (cargo build --features probe) against
#                                   server/ (needs MYTVIEW_NODE or node on PATH, a current
#                                   server/build, and an ffmpeg: the vendored one or one on PATH)
#   KEEP=1 ...                      leave the temporary folder (and its screenshots) behind
set -u
. "$(dirname "$0")/layout.sh" # ROOT, DESKTOP, SERVER
T="$(mktemp -d)"
cleanup() {
  kill -TERM "${SHELL_PID:-}" "${SECOND_PID:-}" 2>/dev/null; sleep 1
  kill -9 "${SHELL_PID:-}" "${SECOND_PID:-}" "${SITE_PID:-}" 2>/dev/null
  for home in "$T"/home*; do pkill -9 -g "$(cat "$home/data/server.pid" 2>/dev/null)" 2>/dev/null; done
  [ "${KEEP:-0}" = 1 ] && echo "kept: $T" || rm -rf "$T"
}
trap cleanup EXIT

if [ "${1:-}" = "--dev" ]; then
  BIN="$DESKTOP/target/debug/mytview-desktop"
  . "$DESKTOP/find-node.sh"
  find_node || exit 1
  export MYTVIEW_NODE="$NODE" MYTVIEW_SERVER_DIR="$SERVER"
  FFDIR="$(ls -d "$ROOT"/desktop/vendor/ffmpeg-*/bin 2>/dev/null | sort -V | tail -1)"
  [ -x "$FFDIR/ffmpeg" ] && export MYTVIEW_FFMPEG_DIR="$FFDIR" || FFDIR="$(dirname "$(command -v ffmpeg || echo /nowhere/ffmpeg)")"
else
  APP="${MYTVIEW_APP:-$DESKTOP/dist/probe/MytView Desktop.app}"
  BIN="$APP/Contents/MacOS/mytview-desktop"
  FFDIR="$APP/Contents/Helpers"
  unset MYTVIEW_NODE MYTVIEW_SERVER_DIR MYTVIEW_FFMPEG_DIR
fi
[ -x "$BIN" ] || { echo "Not built: $BIN (see the top of this file)" >&2; exit 1; }
FF="$FFDIR/ffmpeg"
[ -x "$FF" ] || { echo "No ffmpeg to make the test clips with." >&2; exit 1; }

# --- the media folder -------------------------------------------------------------------------------
# What the app's own ffmpeg can make: one file every browser plays as it is (H.264 and AAC in MP4,
# with a caption file beside it), and one no browser plays as it is (Matroska, AC-3 sound, two
# caption tracks inside), which the server sends as a live stream.
mkdir -p "$T/home" "$T/probe" "$T/out" "$T/media/videos/Channel A" "$T/media/films/Disc (2020)"
C="$T/media/videos/Channel A"; M="$T/media/films/Disc (2020)"
SRC=(-f lavfi -i "testsrc2=size=1280x720:rate=25:duration=40" -f lavfi -t 40 -i "anullsrc=r=48000:cl=stereo")
printf 'WEBVTT\n\n00:00:00.500 --> 00:00:39.000\nCaption from the file beside it\n' > "$C/plain.en.vtt"
printf '1\n00:00:00,500 --> 00:00:39,000\nCaption from inside the file\n' > "$T/out/en.srt"
printf '1\n00:00:00,500 --> 00:00:39,000\nSubtitulo de dentro del archivo\n' > "$T/out/es.srt"
"$FF" -nostdin -v error "${SRC[@]}" -c:v libx264 -preset veryfast -pix_fmt yuv420p -g 50 -c:a aac -shortest -movflags +faststart "$C/plain.mp4" \
  && "$FF" -nostdin -v error -f lavfi -i "testsrc2=size=1280x720:rate=1:duration=1" -frames:v 1 "$C/plain.jpg" \
  && "$FF" -nostdin -v error "${SRC[@]}" -i "$T/out/en.srt" -i "$T/out/es.srt" -map 0:v -map 1:a -map 2 -map 3 \
       -c:v libx264 -preset veryfast -pix_fmt yuv420p -g 50 -c:a ac3 -c:s srt \
       -metadata:s:s:0 language=eng -metadata:s:s:1 language=spa -t 40 "$M/Disc (2020).mkv" \
  && "$FF" -nostdin -v error -f lavfi -i "testsrc2=size=1280x720:rate=1:duration=1" -frames:v 1 "$M/fanart.jpg" \
  || { echo "ffmpeg could not make the test clips." >&2; exit 1; }
printf '{"id":"plain","title":"Plain","duration":40,"width":1280,"height":720,"vcodec":"avc1.64001f","acodec":"mp4a.40.2","timestamp":%s}' "$(date +%s)" > "$C/plain.info.json"
printf '<movie><title>Disc</title><year>2020</year><uniqueid type="tmdb" default="true">9001</uniqueid><fileinfo><streamdetails><video><codec>h264</codec><width>1280</width><height>720</height><durationinseconds>40</durationinseconds></video><audio><codec>ac3</codec></audio></streamdetails></fileinfo></movie>' > "$M/movie.nfo"
# A codec WebKit can take apart but, on a Mac without AV1 hardware, not decode: the case that used
# to hang (server/src/lib/stuckVideo.ts). The app's ffmpeg has no AV1 encoder, so this clip exists
# only when another ffmpeg on this Mac has one.
AV1=0
OTHER="$(command -v ffmpeg || true)"; [ -x /opt/homebrew/bin/ffmpeg ] && OTHER=/opt/homebrew/bin/ffmpeg
if [ -n "$OTHER" ] && "$OTHER" -hide_banner -encoders 2>/dev/null | grep -q libsvtav1; then
  "$OTHER" -nostdin -v error "${SRC[@]}" -c:v libsvtav1 -preset 12 -g 50 -c:a libopus -shortest "$C/av1.webm" 2>/dev/null \
    && printf '{"id":"av1","title":"AV1","duration":40,"width":1280,"height":720,"vcodec":"av01.0.05M.08","acodec":"opus","timestamp":%s}' "$(($(date +%s) - 60))" > "$C/av1.info.json" \
    && AV1=1
fi

export MYTVIEW_DESKTOP_HOME="$T/home" MYTVIEW_MEDIA_ROOT="$T/media" MYTVIEW_PROBE_DIR="$T/probe" LC_ALL=en_US.UTF-8
PROBE="$T/probe"
pass=0; fail=0
ok()    { echo "  ok    $1"; pass=$((pass + 1)); }
bad()   { echo "  FAIL  $1${2:+   ($2)}"; fail=$((fail + 1)); }
alive() { [ -n "${1:-}" ] && kill -0 "$1" 2>/dev/null; }
server_pid() { cat "${1:-$T/home}/data/server.pid" 2>/dev/null; }

# ask <kind> <value>: one command to the app's test hook; prints the answer on one line.
ask() {
  python3 - "$PROBE" "$1" "$2" "${3:-10}" <<'PY'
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
        try:
            v = json.loads(text)
            if isinstance(v, str):
                try: v = json.loads(v)
                except Exception: pass
            print(v if isinstance(v, str) else json.dumps(v, ensure_ascii=True))
        except Exception:
            print(text)
        sys.exit(0)
    time.sleep(0.1)
print("NO ANSWER")
PY
}
# kind <pid>: what macOS takes the app for: "Foreground" (in the Dock) or "UIElement" (not).
kind() { lsappinfo info -only ApplicationType "$1" 2>/dev/null | sed -n 's/.*type="\([A-Za-z]*\)".*/\1/p' | head -1; }
# menus <pid> <AppleScript over "it">: asks the system about the app's menus. Needs the terminal to
# be allowed to control the computer (Privacy & Security, Accessibility); prints DENIED when not.
menus() { osascript -e "tell application \"System Events\" to tell (first process whose unix id is $1) to $2" 2>/dev/null || echo DENIED; }
js()   { ask eval "$1"; }
# go <path>: loads a page of the server here and waits until the window is on it. Without the
# wait the next question is answered by the page before (found on a packaged app, where the
# video of part 3 was still playing when part 4 asked what was playing).
go()   {
  ask load "$BASE$1" > /dev/null
  for _ in $(seq 1 40); do [ "$(js 'location.pathname')" = "$1" ] && return 0; sleep 0.25; done
}
# has <json> <python expression over v>: true when the expression holds for the answer
has()  { python3 -c 'import json,sys
try: v = json.loads(sys.argv[1])
except Exception: v = sys.argv[1]
sys.exit(0 if eval(sys.argv[2]) else 1)' "$1" "$2" 2>/dev/null; }
check() { if has "$2" "$3"; then ok "$1"; else bad "$1" "$2"; fi; }
# until <seconds> <script> <expression>: asks again until the expression holds; prints the last answer
until_js() {
  local end=$(( $(date +%s) + $1 )) got=""
  while [ "$(date +%s)" -le "$end" ]; do
    got="$(js "$2")"; has "$got" "$3" && break; sleep 0.7
  done
  echo "$got"
}
# The window's number is read each time: a window that was closed and opened again has another.
shot() {
  local win; win=$(python3 -c "import json;print(json.load(open('$PROBE/window.json'))['number'])" 2>/dev/null)
  [ -n "$win" ] && screencapture -x -o -l "$win" "$T/out/$1.png" 2>/dev/null
}
# What the shell thinks: {"icon": the menu bar icon is meant to be there, "window", "url", "app":
# what the app's own page draws}. A test has no icon on screen; this is the shell's own account.
state() { ask state now; }
# launch <log name> [VAR=value ...]: starts the app, waits for its window and, unless SERVES=0,
# for its server to say which port it took.
launch() {
  local name="$1"; shift
  rm -f "$PROBE/window.json"
  env "$@" "$BIN" > "$T/out/$name.out" 2> "$T/out/$name.err" &
  SHELL_PID=$!
  for _ in $(seq 1 100); do [ -f "$PROBE/window.json" ] && break; alive $SHELL_PID || break; sleep 0.3; done
  PORT=""
  for _ in $(seq 1 60); do
    [ "${SERVES:-1}" = 1 ] || break
    PORT=$(sed -n 's/.*server started on [0-9.]*:\([0-9]*\).*/\1/p' "$T/out/$name.err" | head -1)
    [ -n "$PORT" ] && break; sleep 0.3
  done
  BASE="http://127.0.0.1:$PORT"
}
# ended <pid> <seconds>: waits for a process to end; prints 1 when it did.
ended() { for _ in $(seq 1 $(( $2 * 5 ))); do alive "$1" || { echo 1; return; }; sleep 0.2; done; echo 0; }
# Where the window is and whether it shows a sign-in form.
WHERE='JSON.stringify({ href: location.href, path: location.pathname, in: !document.querySelector("input[type=password]"), text: document.body.innerText })'

# The "Switch server…" link a MytView page shows inside the app: where it leads, or null.
SWITCH='(() => { const a = [...document.querySelectorAll("a")].find(a => a.textContent.trim().startsWith("Switch server")); return JSON.stringify({ href: a ? a.getAttribute("href") : null }); })()'

# What the page's <video> is doing, in one object.
VIDEO='(() => { const v = document.querySelector("video"); if (!v) return JSON.stringify({ none: true });
  const src = (v.currentSrc || "").replace(location.origin, "");
  return JSON.stringify({ how: /m3u8/.test(src) ? "stream" : src.startsWith("/media/") ? "file" : src.startsWith("blob:") ? "stream" : src,
    t: v.currentTime, paused: v.paused, ready: v.readyState, w: v.videoWidth, muted: v.muted, error: v.error ? v.error.code : 0,
    visible: document.visibilityState,
    cues: [...v.textTracks].map(t => ({ lang: t.language, mode: t.mode, now: t.activeCues ? [...t.activeCues].map(c => c.text) : [] })) }); })()'
CAPTIONS_ON='(() => { for (const t of document.querySelector("video").textTracks) t.mode = "showing"; return "on"; })()'

echo "== 1. the window opens by itself, signed in"
launch shell
[ -f "$PROBE/window.json" ] && ok "a window exists" || { bad "no window"; cat "$T/out/shell.err"; exit 1; }
here=$(until_js 25 'JSON.stringify({ path: location.pathname, title: document.title, visible: document.visibilityState, me: document.body.innerText.includes("Found in your media folder") })' 'v["path"] == "/admin/libraries" and v["me"]')
check "with no library yet it shows where libraries are added, signed in" "$here" 'v["path"] == "/admin/libraries" and v["me"]'
# The app made the owner, so the sign-up page (where a brand-new server offers this) is never seen.
check "the same page offers the other way to start: restore a backup" \
  "$(js '(document.querySelector("[data-restore-offer] a") || { getAttribute: () => null }).getAttribute("href")')" 'v == "/admin/backup"'
# A window that is being put on screen is "hidden" for its first moments, so this one may wait.
check "the page counts as visible (if not: is the window completely covered by another?)" \
  "$(until_js 15 'document.visibilityState' 'v == "visible"')" 'v == "visible"'
check "with its window open, macOS takes it for an app in the Dock" "$(kind $SHELL_PID)" 'v == "Foreground"'
check "and the server on this Mac has its menu bar icon" "$(state)" 'v["icon"] and v["window"] and v["app"]["local"]["state"] == "running"'
shot 1-libraries

echo "== 2. first run, done in the window"
js '(() => { const b = [...document.querySelectorAll("button")].find(b => /^Add \d+ librar/.test(b.textContent.trim())); if (b) b.click(); return b ? "clicked" : "no button"; })()' > /dev/null
recent=$(until_js 30 'JSON.stringify({ path: location.pathname, text: document.body.innerText })' 'v["path"] == "/" and "Plain" in v["text"]')
check "adding the suggested libraries ends on Recent with the video listed" "$recent" 'v["path"] == "/" and "Plain" in v["text"]'
check "the film library has its tab" "$recent" '"Films" in v["text"]'

echo "== 3. a file the browser plays as it is"
go /video/plain
plain=$(until_js 20 "$VIDEO" 'v.get("t", 0) > 2')
check "it plays without a click, with sound on" "$plain" 'v["t"] > 2 and not v["paused"] and not v["muted"]'
check "it is the file itself, not a stream" "$plain" 'v["how"] == "file"'
js "$CAPTIONS_ON" > /dev/null
check "the caption file beside it shows" "$(until_js 10 "$VIDEO" 'any(c["now"] for c in v["cues"])')" 'v["cues"][0]["now"] == ["Caption from the file beside it"]'
shot 3-plain

echo "== 4. a file no browser plays as it is (Matroska, AC-3)"
go "/video/tmdb-9001"
disc=$(until_js 30 "$VIDEO" 'v.get("t", 0) > 2')
check "it plays, as a live stream" "$disc" 'v["t"] > 2 and not v["paused"] and v["how"] == "stream"'
js "$CAPTIONS_ON" > /dev/null
caps=$(until_js 15 "$VIDEO" 'len(v["cues"]) == 2 and all(c["now"] for c in v["cues"])')
check "both caption tracks inside the file show" "$caps" 'sorted(c["now"][0] for c in v["cues"]) == ["Caption from inside the file", "Subtitulo de dentro del archivo"]'
shot 4-disc

if [ "$AV1" = 1 ]; then
  echo "== 5. a codec this Mac may not decode (AV1)"
  go /video/av1
  av1=$(until_js 40 "$VIDEO" 'v.get("t", 0) > 2')
  # Where the Mac has no AV1 decoder the player gives the file up only while the page is VISIBLE
  # (server/src/lib/stuckVideo.ts: a hidden page may put decoding off, and that is not a failure).
  # A window that another one covers completely is hidden, so this part can only be judged with
  # some of the window in view (2026-12-27: it failed twice while an editor filled the screen).
  if has "$av1" 'v.get("t", 0) <= 2 and v.get("visible") != "visible"'; then
    echo "  skip  it plays: the window was completely covered while this ran, and a covered page is not judged   ($av1)"
  else
    check "it plays: as the file where the Mac decodes AV1, as a stream where it does not" "$av1" 'v["t"] > 2 and not v["paused"]'
  fi
  echo "        here: $(python3 -c 'import json,sys; print(json.loads(sys.argv[1]).get("how"))' "$av1")"
else
  echo "== 5. AV1: skipped, no ffmpeg on this Mac can make the clip"
fi

echo "== 6. what a browser tab gave for free"
go /; sleep 1; go /channels; sleep 1
where='location.pathname'
ask menu win.back > /dev/null;    check "Back"    "$(until_js 5 "$where" 'v == "/"')" 'v == "/"'
ask menu win.forward > /dev/null; check "Forward" "$(until_js 5 "$where" 'v == "/channels"')" 'v == "/channels"'
wide=$(js 'String(innerWidth)')
ask menu win.zoom_in > /dev/null; check "Zoom In makes the page larger"   "$(until_js 5 'String(innerWidth)' "int(v) < $wide")" "int(v) < $wide"
ask menu win.zoom_reset > /dev/null; check "Actual Size puts it back"     "$(until_js 5 'String(innerWidth)' "int(v) == $wide")" "int(v) == $wide"
js 'window.__mark = 1; "marked"' > /dev/null; ask menu win.reload > /dev/null
check "Reload" "$(until_js 8 'String(window.__mark)' 'v == "undefined"')" 'v == "undefined"'

echo "== 7. links"
: > "$T/probe/said.log"
js 'location.href = "https://example.com/elsewhere"; "leaving"' > /dev/null; sleep 1
js 'window.open("https://example.org/popup"); "opened"' > /dev/null; sleep 1
check "the window stays in MytView" "$(js "$where")" 'v == "/channels"'
check "both went to the browser instead" "$(grep -c '^external https://example' "$T/probe/said.log")" 'v == 2'
js '(() => { const a = document.createElement("a"); a.href = "/video/plain"; a.target = "_blank"; document.body.appendChild(a); a.click(); return "clicked"; })()' > /dev/null
check "a MytView link that asks for a new window opens here" "$(until_js 8 "$where" 'v == "/video/plain"')" 'v == "/video/plain"'

echo "== 8. the session"
js 'fetch("/api/v1/auth/sessions").then(r => r.json()).then(j => window.ipc.postMessage("sessions " + JSON.stringify((j.sessions || j).filter(s => s.current).map(s => s.label))))  ; "asked"' > /dev/null; sleep 1.5
check "it is listed under Devices as MytView Desktop" "$(sed -n 's/^sessions //p' "$T/probe/said.log" | tail -1)" 'v == ["MytView Desktop"]'

echo "== 9. the window follows a server that was started again"
SP=$(server_pid); kill -9 "$SP"
for _ in $(seq 1 60); do NEW=$(server_pid); [ -n "$NEW" ] && [ "$NEW" != "$SP" ] && alive "$NEW" && break; sleep 0.5; done
check "the server is running again" "$( [ -n "${NEW:-}" ] && [ "$NEW" != "$SP" ] && alive "$NEW" && echo 1 || echo 0)" 'v == 1'
again=$(until_js 25 'JSON.stringify({ path: location.pathname, in: !document.querySelector("form[action*=login], input[type=password]") })' 'v["path"] == "/" and v["in"]')
check "the window is signed in again without anybody doing anything" "$again" 'v["path"] == "/" and v["in"]'

echo "== 10. closing the window leaves the server; opening it again signs in again"
ask window close > /dev/null; sleep 1.5
check "the window is gone" "$(js '1')" '"no window" in str(v)'
check "the server still answers" "$(curl -s -o /dev/null -w '%{http_code}' "$BASE/login")" 'v == 200'
check "the app has left the Dock, and the icon is still meant to be there" "$(kind $SHELL_PID) $(state)" '"UIElement" in v and "\"icon\": true" in v'
ask window open > /dev/null
for _ in $(seq 1 40); do [ -f "$PROBE/window.json" ] && break; sleep 0.3; done
back=$(until_js 20 "$WHERE" 'v["href"].startswith("'"$BASE"'") and v["path"] == "/" and v["in"]')
check "opening the app again opens a window on MytView, signed in" "$back" 'v["path"] == "/" and v["in"]'
check "and it is in the Dock again" "$(kind $SHELL_PID)" 'v == "Foreground"'

echo "== 11. quit"
SP=$(server_pid); kill -TERM $SHELL_PID; wait $SHELL_PID; rc=$?
check "the shell exits cleanly" "$rc" 'v == 0'
check "the server is gone with it" "$(alive "$SP" && echo 1 || echo 0)" 'v == 0'

echo "== 12. the app is the window, the server is the icon: Quit and Stop Server"
launch model
check "it starts in the Dock, signed in, with the server's icon" \
  "$(until_js 25 "$WHERE" 'v["href"].startswith("'"$BASE"'") and v["path"] == "/" and v["in"]') $(kind $SHELL_PID) $(state)" \
  '"Foreground" in v and "\"icon\": true" in v and "\"path\": \"/\"" in v'
bars=$(menus $SHELL_PID 'name of menu bar items of menu bar 1')
if [ "$bars" = DENIED ]; then
  echo "  skip  its menus: this terminal may not look at another app's menus"
else
  check "its menu bar has a Servers menu" "$bars" '"Servers" in str(v) and "File" in str(v)'
  check "Settings and Quit are where a Mac app keeps them" "$(menus $SHELL_PID 'name of menu items of menu 1 of menu bar item 2 of menu bar 1')" '"Settings" in str(v) and "Quit MytView Desktop" in str(v)'
  check "Servers lists the one on this Mac and the way to add one" "$(menus $SHELL_PID 'name of menu items of menu 1 of menu bar item "Servers" of menu bar 1')" '"This Mac" in str(v) and "Add Server" in str(v)'
fi
SP=$(server_pid)
ask menu app.quit > /dev/null; sleep 1.5
check "Quit closes the window and takes the app out of the Dock" "$(state) $(kind $SHELL_PID)" '"\"window\": false" in v and "UIElement" in v'
check "the server and its icon stay" "$(alive "$SP" && echo up) $(curl -s -o /dev/null -w '%{http_code}' "$BASE/login") $(state)" '"up 200" in v and "\"icon\": true" in v'
ask window open > /dev/null
for _ in $(seq 1 40); do [ -f "$PROBE/window.json" ] && break; sleep 0.3; done
check "opening the app again shows the same server, signed in" "$(until_js 20 "$WHERE" 'v["href"].startswith("'"$BASE"'") and v["in"]')" 'v["path"] == "/" and v["in"]'

# The pages are the server's own, the same build a browser gets. The window tells them one thing
# (desktop/src/window.rs, host_script; server/src/lib/host.ts), and they link to the app's page.
check "a page in the window is told where another server is picked, and not which servers there are" \
  "$(js 'JSON.stringify(window.mytviewHost)')" 'v == {"servers": "mytview://app/settings"}'
check "the server never draws the way there itself: a browser gets none" "$(curl -s "$BASE/login" | grep -c 'Switch server')" 'v == 0'
js 'document.querySelector("button[aria-label=\"Account menu\"]").click(); "open"' > /dev/null
check "the account menu offers Switch server" "$(until_js 10 "$SWITCH" 'v["href"]')" 'v["href"] == "mytview://app/settings"'
js '[...document.querySelectorAll("a")].find(a => a.textContent.trim().startsWith("Switch server")).click(); "clicked"' > /dev/null
page=$(until_js 10 "$WHERE" 'v["href"].startswith("mytview://app/settings") and "Running" in v["text"]')
check "it leads to the app's own page, where the server it came from is marked" "$page $(state)" '"mytview://app/settings" in v and "current" in v.lower() and "\"shown\": \"local\"" in v'
shot 12-switch
js 'document.querySelector("button[data-do=open-local]").click(); "clicked"' > /dev/null
check "Open on that page goes back to the server, signed in" "$(until_js 20 "$WHERE" 'v["href"].startswith("'"$BASE"'") and v["in"]')" 'v["href"].startswith("'"$BASE"'") and v["in"]'

ask menu app.settings > /dev/null
page=$(until_js 10 "$WHERE" 'v["href"].startswith("mytview://app/settings") and "Running" in v["text"]')
check "Settings is the app's own page: the server here, running, and its folder" "$page" '"Running, for this Mac only" in v["text"] and "'"$T/media"'" in v["text"] and "Stop Server" in v["text"]'
shot 12-settings
ask menu tray.libraries > /dev/null
check "Libraries, in the icon's menu, opens that page of the server" "$(until_js 20 "$WHERE" 'v["path"] == "/admin/libraries"')" 'v["href"].startswith("'"$BASE"'") and v["in"]'

# Backup is the server's own page (server/src/lib/server/backup.ts), the same in a browser. Two
# things are the window's: a file a page offers is saved and the shell is told where (a browser
# shows a download in its own bar, this window has none), and a restore, which replaces every
# account, leaves the app signed in.
ask menu tray.backup > /dev/null
check "Backup, in the icon's menu, opens that page of the server" "$(until_js 20 "$WHERE" 'v["path"] == "/admin/backup" and "Download a backup" in v["text"]')" 'v["href"].startswith("'"$BASE"'") and v["in"] and "Download a backup" in v["text"]'
: > "$PROBE/said.log"
js '[...document.querySelectorAll("a")].find(a => a.textContent.trim() == "Download a backup").click(); "clicked"' > /dev/null
SAVED=""
for _ in $(seq 1 40); do SAVED="$(sed -n 's/^saved //p' "$PROBE/said.log" | tail -1)"; [ -n "$SAVED" ] && break; sleep 0.25; done
check "a backup the page offers is saved, and the shell is told where" "$SAVED" 'v.startswith("'"$T"'/home/Downloads/mytview-backup-") and v.endswith(".db")'
check "it is the whole file, and it says it came from MytView Desktop" \
  "$(python3 -c 'import sqlite3,sys,json; print(json.dumps(dict(sqlite3.connect(sys.argv[1]).execute("SELECT key, value FROM backup_info"))))' "$SAVED" 2>&1)" \
  'v["app"] == "mytview" and v["origin"] == "desktop"'
check "the window stayed on the page" "$(js 'location.pathname')" 'v == "/admin/backup"'
# The file is chosen in the system's own panel, which a script cannot press: the page's file box
# is given the same backup directly, and everything after that is the page's own code.
js '(() => { (async () => {
  const blob = await (await fetch("/admin/backup/download")).blob();
  const box = document.querySelector("input[type=file]");
  const files = new DataTransfer(); files.items.add(new File([blob], "backup.db"));
  box.files = files.files; box.dispatchEvent(new Event("change", { bubbles: true }));
})(); return "chosen"; })()' > /dev/null
SUMMARY='JSON.stringify({ card: (document.querySelector("[data-backup-summary]") || {}).innerText || "", alert: (document.querySelector("[role=alert]") || {}).innerText || "" })'
check "a backup chosen in the window goes up in parts and the page says what it holds" "$(until_js 20 "$SUMMARY" 'v["card"] or v["alert"]')" '"1 account" in v["card"] and "2 libraries" in v["card"] and not v["alert"]'
shot 12-backup
js '[...document.querySelectorAll("button")].find(b => b.textContent.trim() == "Replace what is on this server with this backup").click(); "clicked"' > /dev/null
RESTORED='JSON.stringify({ path: location.pathname, in: !document.querySelector("input[type=password]"), note: (document.querySelector("[data-restored]") || {}).innerText || "", text: document.body.innerText })'
restored=$(until_js 25 "$RESTORED" 'v["note"]')
check "the restore is done and the window is still signed in" "$restored" 'v["path"] == "/admin/backup" and v["in"] and v["note"]'
check "what was here before is kept as a copy" "$restored $(ls "$T/home/data/backups" 2>/dev/null | grep -c '^before-restore-')" '"Before a restore" in v and v.strip().endswith("1")'
# A window opened again has no cookie left (this copy keeps none), so it is the shell that signs
# in: with the sign-in it had before every account was replaced.
ask window close > /dev/null; sleep 1.5
ask window open > /dev/null
for _ in $(seq 1 40); do [ -f "$PROBE/window.json" ] && break; sleep 0.3; done
check "and the app itself can still sign in afterwards" "$(until_js 20 "$WHERE" 'v["href"].startswith("'"$BASE"'") and v["in"]')" 'v["href"].startswith("'"$BASE"'") and v["in"]'

ask menu tray.settings > /dev/null
check "Settings, in the icon's menu, opens the app's own page" "$(until_js 10 "$WHERE" 'v["href"].startswith("mytview://app/settings")')" 'v["href"].startswith("mytview://app/settings")'

ask menu tray.stop > /dev/null; sleep 2
check "Stop Server stops the server and takes its icon away" "$(alive "$SP" && echo up || echo down) $(state)" '"down" in v and "\"icon\": false" in v'
off=$(until_js 10 "$WHERE" 'v["href"].startswith("mytview://app/settings") and "Start Server" in v["text"]')
check "the app stays, on its own page, which says the server is off" "$off $(alive $SHELL_PID && echo alive)" '"Start Server" in v and "alive" in v'
check "it is off for good: the settings file says so" "$(python3 -c "import json;print(json.load(open('$T/home/data/settings.json'))['server'])")" 'v == "False"'
js 'document.querySelector("button[data-do=start]").click(); "clicked"' > /dev/null
on=$(until_js 30 "$WHERE" 'v["href"].startswith("http://127.0.0.1:") and v["in"]')
check "Start Server on that page brings it back, and the window follows it, signed in" "$on $(state)" '"\"icon\": true" in v and "\"in\": true" in v'
PORT=$(sed -n 's/.*server started on [0-9.]*:\([0-9]*\).*/\1/p' "$T/out/model.err" | tail -1); BASE="http://127.0.0.1:$PORT"

echo "== 13. other servers"
# A second MytView server: the same program without its icon and window, on its own folders.
mkdir -p "$T/home2" "$T/media2" "$T/site"
env -u MYTVIEW_PROBE_DIR MYTVIEW_DESKTOP_HOME="$T/home2" MYTVIEW_MEDIA_ROOT="$T/media2" "$BIN" --headless > "$T/out/second.out" 2> "$T/out/second.err" &
SECOND_PID=$!
for _ in $(seq 1 100); do P2=$(sed -n 's/^READY //p' "$T/out/second.out"); [ -n "$P2" ] && break; sleep 0.3; done
OTHER="http://localhost:$P2"
ask menu srv.add > /dev/null
until_js 10 "$WHERE" 'v["href"].startswith("mytview://app/settings")' > /dev/null
js "(() => { document.getElementById('address').value = 'localhost:$P2'; document.getElementById('name').value = 'Second'; document.getElementById('add').requestSubmit(); return 'sent'; })()" > /dev/null
there=$(until_js 20 "$WHERE" 'v["href"].startswith("'"$OTHER"'/login")')
check "a server added by its address shows its own sign-in page" "$there" 'v["href"].startswith("'"$OTHER"'/login") and not v["in"]'
check "its sign-in page offers the way back to the app's list of servers" "$(until_js 10 "$SWITCH" 'v["href"]')" 'v["href"] == "mytview://app/settings"'
check "it is in the list under its name, and the window is on it" "$(state)" 'v["app"]["servers"] == [{"name": "Second", "url": "'"$OTHER"'"}] and v["app"]["shown"] == "'"$OTHER"'"'
PW=$(python3 -c "import json;print(json.load(open('$T/home2/data/settings.json'))['password'])")
js "(() => { const f = document.querySelector('form'); f.querySelector('[name=username]').value = 'local'; f.querySelector('[name=password]').value = '$PW'; f.requestSubmit(); return 'sent'; })()" > /dev/null
check "signing in there is that server's business, and works" "$(until_js 20 "$WHERE" 'v["href"].startswith("'"$OTHER"'") and v["in"]')" 'v["in"] and "/login" not in v["href"]'
ask menu srv.local > /dev/null
check "Servers > This Mac goes to the server here, signed in" "$(until_js 20 "$WHERE" 'v["href"].startswith("'"$BASE"'") and v["in"]')" 'v["href"].startswith("'"$BASE"'") and v["in"]'
ask menu srv.0 > /dev/null
check "Servers > Second goes back to it, still signed in" "$(until_js 20 "$WHERE" 'v["href"].startswith("'"$OTHER"'") and v["in"]')" 'v["in"] and "/login" not in v["href"]'
: > "$PROBE/said.log"
js 'location.href = "'"$BASE"'/channels"; "going"' > /dev/null
check "a link from one server of ours to another stays in the window" "$(until_js 10 "$WHERE" 'v["href"].startswith("'"$BASE"'")') $(grep -c '^external' "$PROBE/said.log")" '"/channels" in v and v.strip().endswith("0")'

kill -TERM $SECOND_PID; wait $SECOND_PID 2>/dev/null
ask menu srv.0 > /dev/null
gone=$(until_js 20 "$WHERE" '"Nothing answers" in v["text"]')
shot 13-unreachable
check "a server that does not answer is said so on the app's own page" "$gone" 'v["href"].startswith("mytview://app/settings") and "Nothing answers at '"$OTHER"'" in v["text"]'
check "and it stays in the list: it did answer once" "$(state)" 'len(v["app"]["servers"]) == 1'
js 'document.querySelector("button[data-do=\"remove:0\"]").click(); "clicked"' > /dev/null; sleep 1
check "Remove takes it off the list" "$(state)" 'v["app"]["servers"] == []'

# Something that answers and is not a MytView server: a plain web server with a picture where a
# MytView server has one.
cp "$C/plain.jpg" "$T/site/favicon.png"; printf '<title>Something else</title><p>Not MytView</p>' > "$T/site/index.html"
P3=$(python3 -c 'import socket; s = socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1])')
python3 -m http.server "$P3" --bind 127.0.0.1 --directory "$T/site" > /dev/null 2>&1 &
SITE_PID=$!; disown $SITE_PID; sleep 1
js "(() => { document.getElementById('address').value = 'http://127.0.0.1:$P3'; document.getElementById('add').requestSubmit(); return 'sent'; })()" > /dev/null
wrong=$(until_js 20 "$WHERE" '"does not look like a MytView server" in v["text"]')
check "a site that is not a MytView server is not added, and the window is not left on it" "$wrong $(state)" '"mytview://app/settings" in v and "\"servers\": []" in v'
kill $SITE_PID 2>/dev/null
js "(() => { document.getElementById('address').value = 'localhost:9'; document.getElementById('add').requestSubmit(); return 'sent'; })()" > /dev/null
nothing=$(until_js 20 "$WHERE" '"so it was not added" in v["text"]')
check "an address where nothing answers is not added either" "$nothing $(state)" '"Nothing answers at http://localhost:9" in v and "\"servers\": []" in v'
js "(() => { document.getElementById('address').value = 'not an address'; document.getElementById('add').requestSubmit(); return 'sent'; })()" > /dev/null
check "and something that is not an address is said so" "$(until_js 10 "$WHERE" '"does not look like an address" in v["text"]')" '"does not look like an address" in v["text"]'

echo "== 14. Stop Server with no window, and the app with no server"
SP=$(server_pid)
ask menu app.quit > /dev/null; sleep 1.5
check "the app has quit and the server is still running" "$(state) $(alive "$SP" && echo up)" '"\"window\": false" in v and "up" in v'
ask menu tray.stop > /dev/null
check "Stop Server then ends the program: nothing of it is left to see" "$(ended $SHELL_PID 10) $(alive "$SP" && echo up || echo down)" 'v == "1 down"'
wait $SHELL_PID 2>/dev/null; check "it ended cleanly" "$?" 'v == 0'
SERVES=0 launch none
check "opened again it runs no server: no icon, and its own page says Off" "$(until_js 15 "$WHERE" '"Start Server" in v["text"]') $(state)" '"mytview://app/settings" in v and "\"icon\": false" in v and "\"state\": \"off\"" in v'
check "and nothing is listening" "$(grep -c 'server started' "$T/out/none.err")" 'v == 0'
ask menu app.quit > /dev/null
check "Quit ends it, there being no server to leave running" "$(ended $SHELL_PID 10)" 'v == 1'
wait $SHELL_PID 2>/dev/null; check "cleanly" "$?" 'v == 0'

echo "== 15. a first run: nothing chosen yet"
PROBE="$T/probe3"; mkdir -p "$PROBE" "$T/home3"
SERVES=0 launch first -u MYTVIEW_MEDIA_ROOT MYTVIEW_DESKTOP_HOME="$T/home3" MYTVIEW_PROBE_DIR="$PROBE"
first=$(until_js 15 "$WHERE" '"Welcome to MytView" in v["text"]')
check "the window asks where the videos are: a folder on this Mac, or a server" "$first" '"Choose Folder" in v["text"] and "Connect" in v["text"] and "ON A MYTVIEW SERVER" in v["text"].upper()'
check "it says where somebody with a backup goes: the folder first, the offer on the next page" "$first" '"with a backup" in v["text"] and "offers to restore it" in v["text"]'
check "no server and no icon until one is chosen" "$(state)" 'not v["icon"] and v["app"]["firstRun"] and v["app"]["local"]["state"] == "none"'
shot 15-welcome
ask window close > /dev/null
check "closing the window ends it" "$(ended $SHELL_PID 10)" 'v == 1'
PROBE="$T/probe"

echo "== 16. who may end the whole program"
python3 - "$T/home/data/settings.json" <<'PY'
import json, sys
path = sys.argv[1]; s = json.load(open(path)); s["server"] = True; json.dump(s, open(path, "w"))
PY
launch who
until_js 25 "$WHERE" 'v["href"].startswith("http://127.0.0.1:") and v["in"]' > /dev/null
SP=$(server_pid)
NAME=$(lsappinfo info -only name $SHELL_PID | sed -n '1s/^"\(.*\)" ASN.*/\1/p')
# The Dock can only be asked for an icon by its NAME, and another copy of the app has the same
# one. With one running, this step once chose Quit in ITS menu (2026-12-25: the owner's own copy
# lost its window). So: no other copy running, and exactly one icon of that name, or no click.
OTHERS=$(pgrep -x mytview-desktop | grep -v -x "$SHELL_PID" | wc -l | tr -d ' ')
TILES=$(osascript -e 'tell application "System Events" to tell process "Dock" to count (every UI element of list 1 whose name is "'"$NAME"'")' 2>/dev/null || echo 0)
if [ "$OTHERS" != 0 ] || [ "$TILES" != 1 ]; then
  echo "  skip  the Dock icon's own Quit: another copy of the app is running or sits in the Dock ($OTHERS running, $TILES icons named \"$NAME\"), or this terminal may not control the computer"
elif osascript -e 'tell application "System Events" to tell process "Dock"
  set tile to (first UI element of list 1 whose name is "'"$NAME"'")
  perform action "AXShowMenu" of tile
  delay 0.6
  click menu item "Quit" of menu 1 of tile
end tell' > "$T/out/dock.txt" 2>&1; then
  sleep 2
  check "Quit in the Dock icon's own menu: the app leaves, the server stays" "$(state) $(alive "$SP" && echo up) $(alive $SHELL_PID && echo alive)" '"\"window\": false" in v and "\"icon\": true" in v and "up alive" in v'
  check "the shell knew the Dock was asking" "$(grep -c 'asked to quit by com.apple.dock: the app leaves' "$T/home/data/desktop.log")" 'v == 1'
  ask window open > /dev/null
  for _ in $(seq 1 40); do [ -f "$PROBE/window.json" ] && break; sleep 0.3; done
  until_js 20 "$WHERE" 'v["href"].startswith("http://127.0.0.1:") and v["in"]' > /dev/null
else
  echo "  skip  the Dock icon's own Quit: this terminal may not control the computer, or the screen is locked"
fi
# Anybody else who asks means the whole program: the system, the updater, a script.
cat > "$T/out/quit.swift" <<'SWIFT'
import AppKit
let app = NSRunningApplication(processIdentifier: pid_t(CommandLine.arguments[1])!)
print(app?.terminate() ?? false)
SWIFT
asked="$(swift "$T/out/quit.swift" "$SHELL_PID" 2>/dev/null)"
check "another program asking it to quit ends all of it, server included" "$asked $(ended $SHELL_PID 15) $(alive "$SP" && echo up || echo down)" 'v == "true 1 down"'
check "and the shell wrote down who asked" "$(grep -c 'asked to quit by ' "$T/home/data/desktop.log")" 'v >= 1'

echo "== 17. Share on My Network"
# The server is for this Mac only until the person shares it (docs/desktop-server-design.md,
# decision 6). A copy of its own, so that its owner is still the account the app made.
PROBE="$T/probe4"; mkdir -p "$PROBE" "$T/home4"
launch share MYTVIEW_DESKTOP_HOME="$T/home4" MYTVIEW_PROBE_DIR="$PROBE"
until_js 25 "$WHERE" 'v["href"].startswith("'"$BASE"'") and v["in"]' > /dev/null
S="$T/home4/data/settings.json"
setting() { python3 -c 'import json,sys; print(json.dumps(json.load(open(sys.argv[1])).get(sys.argv[2])))' "$S" "$1"; }
local_state() { python3 -c 'import json,sys; print(json.dumps(json.loads(sys.argv[1])["app"]["local"]))' "$(state)" 2>/dev/null; }
# wait_local <seconds> <expression over v>: what the app's page is told about the server here.
wait_local() { local got=""; for _ in $(seq 1 $(( $1 * 2 ))); do got="$(local_state)"; has "$got" "$2" && break; sleep 0.5; done; echo "$got"; }
port_now() { sed -n 's/.*server started on [0-9.]*:\([0-9]*\).*/\1/p' "$T/out/share.err" | tail -1; }
# This Mac's address on its network, as a phone would use it. On no network, the checks that
# need one are left out and the rest use this Mac's own address.
LAN=$(ipconfig getifaddr "$(route -n get default 2>/dev/null | sed -n 's/.*interface: //p')" 2>/dev/null)
reach() { curl -s -o /dev/null --max-time 3 -w '%{http_code}' "http://$1:$PORT/login"; }
api() { curl -s --max-time 8 -H 'Content-Type: application/json' -H 'Accept: application/json' "$@"; }
field() { python3 -c 'import json,sys
try: print(json.load(sys.stdin).get(sys.argv[1], ""))
except Exception: print("")' "$1"; }
TOKEN0=$(setting token); OLDPW=$(setting password | tr -d '"')
check "at first the server is for this Mac only, and its owner is the account the app made" "$(local_state) $(setting username)" '"\"shared\": false" in v and "\"ownPassword\": false" in v and v.strip().endswith("\"local\"")'
if [ -n "$LAN" ]; then
  check "nothing answers at this Mac's address on the network" "$(reach 127.0.0.1) $(reach "$LAN")" 'v == "200 000"'
else
  echo "  skip  the checks from the network: this Mac is on none"
fi
NET="${LAN:-127.0.0.1}"

ask menu tray.share > /dev/null
page=$(until_js 10 "$WHERE" 'v["href"].startswith("mytview://app/settings") and "Start Sharing" in v["text"]')
check "Share on My Network, in the icon's menu, opens the app's page with a name and a password to choose" "$page" '"Only this Mac can reach this server" in v["text"] and "Choose a name and a password" in v["text"]'
shot 17-ask
FILL='(n, p, q) => { document.getElementById("share-name").value = n; document.getElementById("share-password").value = p; document.getElementById("share-again").value = q; document.getElementById("share-form").requestSubmit(); return "sent"; }'
js "($FILL)('Sam', 'correct horse', 'correct house')" > /dev/null
check "two passwords that differ are said so on the page, and the server is not asked" "$(js 'document.getElementById("share-problem").innerText') $(setting ownPassword)" '"not the same" in v and v.strip().endswith("false")'
js "($FILL)('F', 'correct horse', 'correct horse')" > /dev/null
short=$(until_js 10 "$WHERE" '"at least 2 characters" in v["text"]')
check "a name the server does not take is refused in the server's words, and what was typed stays" "$short $(js 'document.getElementById("share-password").value')" '"The name must be at least 2 characters." in v and v.strip().endswith("correct horse")'
check "nothing has changed yet" "$(setting username) $(setting share) $(setting ownPassword)" 'v == "\"local\" false false"'
js 'document.querySelector("button[data-do=dismiss]").click(); "ok"' > /dev/null
js "($FILL)('Sam', 'correct horse', 'correct horse')" > /dev/null
shared=$(wait_local 40 'v["shared"] and v["state"] == "running"')
PORT=$(port_now); BASE="http://127.0.0.1:$PORT"
check "Start Sharing starts the server again, shared, with the owner under the name chosen" "$shared" 'v["shared"] and v["state"] == "running" and v["ownPassword"] and v["account"] == "Sam"'
check "it is the same sign-in of the app as before, and the app keeps no password any more" \
  "$(setting username) $(setting password) $(setting ownPassword) $(setting share) $( [ "$(setting token)" = "$TOKEN0" ] && echo same || echo other)" 'v == "\"Sam\" null true true same"'
page=$(until_js 10 "$WHERE" '"Sign in there as Sam" in v["text"]')
check "the window stays on the app's page, which now says how to connect" "$page" 'v["href"].startswith("mytview://app/settings") and "Running, shared on your network" in v["text"] and "Sign in there as Sam" in v["text"] and "Link a TV" in v["text"] and "Add People" in v["text"]'
shot 17-shared
if [ -n "$LAN" ]; then
  check "the page gives this Mac's address on the network" "$page" '"http://'"$LAN:$PORT"'" in v["text"]'
  check "and the server answers there" "$(reach "$LAN")" 'v == 200'
fi
PHONE=$(api -H 'X-Client-Name: A phone' -d '{"username":"Sam","password":"correct horse"}' "http://$NET:$PORT/api/v1/auth/login" | field token)
check "a phone signs in with that name and password" "$PHONE" 'len(v) > 20'
check "the name and the password the app made open nothing any more" \
  "$(curl -s -o /dev/null -w '%{http_code}' -H 'Content-Type: application/json' -d '{"username":"local","password":"'"$OLDPW"'"}' "http://$NET:$PORT/api/v1/auth/login")" 'v == 401'
check "it is the same account: the owner, with the id it always had" "$(api -H "Authorization: Bearer $PHONE" "http://$NET:$PORT/api/v1/me")" 'v["username"] == "Sam" and v["id"] == 1 and v["isOwner"]'

# A TV asks for a code at the address it was given, shows it, and waits. The code is typed in on
# this Mac, in the window.
TV=$(api -X POST "http://$NET:$PORT/api/v1/auth/device/start")
CODE=$(printf '%s' "$TV" | field user_code); DEVICE=$(printf '%s' "$TV" | field device_code)
check "a TV is told to open a page at the address it used, over plain http" "$(printf '%s' "$TV" | field verification_url)" 'v == "http://'"$NET:$PORT"'/link"'
js 'document.querySelector("button[data-do=link-tv]").click(); "clicked"' > /dev/null
linkpage=$(until_js 20 "$WHERE" 'v["path"] == "/link" and "Link a TV" in v["text"]')
check "Link a TV opens that page of the server, signed in by the app" "$linkpage" 'v["href"].startswith("'"$BASE"'") and "as Sam" in v["text"].replace("\n", " ")'
js "(() => { const f = document.querySelector('form'); f.querySelector('[name=code]').value = '$CODE'; f.requestSubmit(); return 'sent'; })()" > /dev/null
check "the code typed in there is approved" "$(until_js 15 "$WHERE" '"Device linked" in v["text"]')" '"Device linked" in v["text"]'
check "and the TV is signed in" "$(api -d '{"device_code":"'"$DEVICE"'"}' "http://$NET:$PORT/api/v1/auth/device/poll")" 'v["status"] == "approved" and len(v["token"]) > 20 and v["baseUrl"] == "http://'"$NET:$PORT"'"'
ask menu tray.share > /dev/null
until_js 10 "$WHERE" 'v["href"].startswith("mytview://app/settings")' > /dev/null
js 'document.querySelector("button[data-do=people]").click(); "clicked"' > /dev/null
check "Add People opens the page where invitations are made" "$(until_js 20 "$WHERE" 'v["path"] == "/invite"')" 'v["path"] == "/invite" and v["in"]'

# The person changes their password on another device. Every other sign-in ends, the app's
# included, and the app knows no password. That is not a failure: the server's own sign-in page
# asks, as for any other server.
changed=$(api -H "Authorization: Bearer $PHONE" -d '{"currentPassword":"correct horse","password":"another horse"}' "http://$NET:$PORT/api/v1/me/credentials")
check "the password is changed from the phone, which signs the app out" "$changed" 'v["signedOut"] >= 2'
ask menu srv.local > /dev/null
asked=$(until_js 20 "$WHERE" 'v["path"] == "/login"')
check "the app does not fail: its window shows the server's sign-in page" "$asked $(local_state)" '"\"in\": false" in v and "\"state\": \"running\"" in v'
js "(() => { const f = document.querySelector('form'); f.querySelector('[name=username]').value = 'Sam'; f.querySelector('[name=password]').value = 'another horse'; f.requestSubmit(); return 'sent'; })()" > /dev/null
check "signing in there with the new password works" "$(until_js 20 "$WHERE" 'v["in"] and v["path"] == "/"')" 'v["href"].startswith("'"$BASE"'") and v["in"]'
check "the app keeps no sign-in it cannot use" "$(setting token) $(setting password)" 'v == "null null"'

# Shared is remembered: the app started again is shared again, without asking anything.
SP=$(server_pid); kill -TERM $SHELL_PID; wait $SHELL_PID 2>/dev/null
check "quitting the whole program stops the shared server too" "$(alive "$SP" && echo up || echo down)" 'v == "down"'
launch share MYTVIEW_DESKTOP_HOME="$T/home4" MYTVIEW_PROBE_DIR="$PROBE"
PORT=$(port_now); BASE="http://127.0.0.1:$PORT"
again=$(wait_local 30 'v["state"] == "running"')
check "started again it is shared again, and still does not fail without a sign-in of its own" "$again $(grep -c 'the sign-in page asks for it' "$T/home4/data/desktop.log")" '"\"shared\": true" in v and "\"state\": \"running\"" in v and not v.strip().endswith(" 0")'
[ -n "$LAN" ] && check "and it answers on the network" "$(reach "$LAN")" 'v == 200'
check "its window opens on the sign-in page" "$(until_js 20 "$WHERE" 'v["path"] == "/login"')" 'v["path"] == "/login" and not v["in"]'

ask menu tray.share > /dev/null
until_js 10 "$WHERE" 'v["href"].startswith("mytview://app/settings") and "Stop Sharing" in v["text"]' > /dev/null
js 'document.querySelector("button[data-do=unshare]").click(); "clicked"' > /dev/null
off=$(wait_local 40 'not v["shared"] and v["state"] == "running"')
PORT=$(port_now); BASE="http://127.0.0.1:$PORT"
check "Stop Sharing starts it again for this Mac only" "$off $(setting share)" '"\"shared\": false" in v and "\"state\": \"running\"" in v and v.strip().endswith("false")'
[ -n "$LAN" ] && check "nothing answers on the network any more, and this Mac still reaches it" "$(reach 127.0.0.1) $(reach "$LAN")" 'v == "200 000"'
page=$(until_js 10 "$WHERE" '"Share on My Network" in v["text"]')
check "the page offers to share again, without asking for a name and a password a second time" "$page $(js 'document.getElementById("share-open").textContent')" '"Running, for this Mac only" in v and v.strip().endswith("Share on My Network")'
js 'document.getElementById("share-open").click(); "clicked"' > /dev/null
check "and one click shares it again" "$(wait_local 40 'v["shared"] and v["state"] == "running"')" 'v["shared"] and v["state"] == "running"'
SP=$(server_pid); kill -TERM $SHELL_PID; wait $SHELL_PID 2>/dev/null
PROBE="$T/probe"

echo; echo "passed $pass, failed $fail"
[ "$fail" = "0" ]
