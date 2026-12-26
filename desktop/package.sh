#!/bin/bash
# Assembles "MytView Desktop.app" for Apple silicon: the shell, a pinned Node runtime, the built
# server with its one native module, and our own build of ffmpeg and ffprobe. With --release it
# also signs the app, makes the disk image and has Apple notarize both.
# Design of record: docs/desktop-server-design.md.
#
#   desktop/package.sh                 build the server and the shell, then assemble (not signed)
#   desktop/package.sh --keep-server   reuse server/build as it is (faster while working on the shell)
#   desktop/package.sh --out <folder>  assemble into another folder than desktop/dist
#   desktop/package.sh --sign          also sign everything in the app with the Developer ID certificate
#   desktop/package.sh --release       sign, make MytView-Desktop-<version>.dmg, notarize and staple
#   desktop/package.sh --probe         build the window's test hook in, for desktop/test-window.sh
#                                      (use it with --out; it may be signed, to test the app as a
#                                      release runs it, and is never notarized or released)
#   desktop/package.sh --dmg           with --sign: also make the disk image, not notarized
#   desktop/package.sh --scratch <folder>
#                                      a copy for tests, "MytView Desktop Test": an identifier of its
#                                      own, and everything it keeps goes in <folder>, so it runs
#                                      beside the installed app and cannot touch its data. Never
#                                      released. Use it with --out.
#   desktop/package.sh --as-version <x.y.z>
#                                      with --scratch: another version number than the server's, to
#                                      test an update (desktop/test-update.sh)
#
# Updates (src/updates.rs, docs/desktop-server-design.md "Updates"). The app carries Sparkle, and
# "Check for Updates…", when it knows a feed and a key. --release uses the real ones (UPDATE_FEED
# and UPDATE_KEY below); any other build carries Sparkle only when both of these are set, and they
# win over the real ones in a test (desktop/test-update.sh):
#   MYTVIEW_UPDATE_FEED   the address of the update feed
#   MYTVIEW_UPDATE_KEY    the public key updates are signed with (what Sparkle calls SUPublicEDKey)
#
# Signing uses the first "Developer ID Application" certificate in the keychain, or the one named
# by MYTVIEW_SIGN_IDENTITY. Notarizing needs one of:
#   MYTVIEW_NOTARY_PROFILE   a profile saved with `xcrun notarytool store-credentials`
#   MYTVIEW_NOTARY_KEY, MYTVIEW_NOTARY_KEY_ID, MYTVIEW_NOTARY_ISSUER   an App Store Connect API key
#
# What is downloaded or built the first time is kept in desktop/vendor (not in git):
#   Node      the version the Docker image runs (server/Dockerfile), from nodejs.org, checked
#             against the checksum published beside it. One runtime for both, on purpose.
#   ffmpeg    built from source by desktop/build-ffmpeg.sh (its header says why).
# Xcode's Swift compiler draws the app icon (desktop/mac-icon.swift).
#   Sparkle   only for an app with updates: the release from its GitHub page, checked against the
#             checksum GitHub publishes with it.
# No Node has to be installed or on PATH: the pinned one also builds the server.
#
# It refuses to replace an app that is running: stop its server and quit it first, or use --out.
set -euo pipefail

APP_NAME="MytView Desktop"
# The shell knows this identifier too (RELEASE_ID in src/config.rs): an app under any other is a
# test copy and refuses to open the installed app's data.
BUNDLE_ID="com.mytview.desktop"
SPARKLE_VERSION=2.11.1
SPARKLE_SHA256=d1ab0b72bb04127d1bc3c530a65521a69399149c772d18937e4b5a18a73ade98
# The oldest macOS the app runs on: what the bundled Node runtime was built for. build-ffmpeg.sh
# and the shell build use the same number.
export MACOSX_DEPLOYMENT_TARGET=13.5

# ROOT, DESKTOP and SERVER: this folder is found in two layouts (layout.sh).
. "$(dirname "$0")/layout.sh"
VENDOR="$DESKTOP/vendor"
# The two pictures the app is given (docs/brand-assets.md) and the licence of MytView itself:
# beside the server where this is developed, inside this folder and at the top of the public
# repository.
BRAND="$ROOT/brand/masters"
[ -d "$BRAND" ] || BRAND="$DESKTOP/brand"
MYTVIEW_LICENSE="$ROOT/scripts/publish-server-overlay/LICENSE"
[ -f "$MYTVIEW_LICENSE" ] || MYTVIEW_LICENSE="$ROOT/LICENSE"
OUT="$DESKTOP/dist"
KEEP_SERVER=0
SIGN=0
RELEASE=0
PROBE=0
DMG=0
SCRATCH=""
AS_VERSION=""
while [ $# -gt 0 ]; do
  case "$1" in
    --keep-server) KEEP_SERVER=1 ;;
    --probe) PROBE=1 ;;
    --out) OUT="${2:?--out needs a folder}"; shift ;;
    --sign) SIGN=1 ;;
    --dmg) DMG=1 ;;
    --release) SIGN=1; RELEASE=1; DMG=1 ;;
    --scratch) SCRATCH="${2:?--scratch needs a folder}"; shift ;;
    --as-version) AS_VERSION="${2:?--as-version needs a version}"; shift ;;
    *) echo "Unknown option: $1" >&2; exit 1 ;;
  esac
  shift
done
die() { echo "$*" >&2; exit 1; }
[ "$PROBE" = 1 ] && [ "$RELEASE" = 1 ] && die "--probe builds a test hook into the app: it is never released."
[ -n "$SCRATCH" ] && [ "$RELEASE" = 1 ] && die "--scratch makes a copy for tests: it is never released."
[ -n "$AS_VERSION" ] && [ -z "$SCRATCH" ] && die "--as-version is for a test copy: use it with --scratch."
[ "$DMG" = 1 ] && [ "$SIGN" = 0 ] && die "--dmg needs --sign."
if [ -n "$SCRATCH" ]; then
  mkdir -p "$SCRATCH"
  SCRATCH="$(cd "$SCRATCH" && pwd)"
  case "$SCRATCH" in *[\<\&]*) die "--scratch: a folder without < or & in its name, please." ;; esac
  # Its own name too, so it cannot be mistaken for the real one in the Dock or the menu bar.
  APP_NAME="MytView Desktop Test"
  BUNDLE_ID="com.mytview.desktop.test"
fi
# Where a released app looks for updates, and the public half of the key they are signed with.
# The address is one path per platform on a name of ours (a DNS record pointing at the page that
# serves the feed), so the host behind it can change without touching an installed app. The key's
# private half is in the owner's keychain and nowhere in this repository; an app trusts this key
# for good, so neither line changes once a release carries them.
UPDATE_FEED="https://updates.mytview.com/desktop/mac/appcast.xml"
UPDATE_KEY="GxM/sLwGRxDdmP2JzAji66KlXEiMZyS15zAYiCsPL2k="
if [ "$RELEASE" = 1 ] && [ -z "${MYTVIEW_UPDATE_FEED:-}" ] && [ -z "${MYTVIEW_UPDATE_KEY:-}" ]; then
  MYTVIEW_UPDATE_FEED="$UPDATE_FEED"
  MYTVIEW_UPDATE_KEY="$UPDATE_KEY"
fi
UPDATES=0
if [ -n "${MYTVIEW_UPDATE_FEED:-}" ] || [ -n "${MYTVIEW_UPDATE_KEY:-}" ]; then
  [ -n "${MYTVIEW_UPDATE_FEED:-}" ] && [ -n "${MYTVIEW_UPDATE_KEY:-}" ] \
    || die "Updates need both MYTVIEW_UPDATE_FEED and MYTVIEW_UPDATE_KEY."
  case "$MYTVIEW_UPDATE_FEED$MYTVIEW_UPDATE_KEY" in *[\<\&]*) die "MYTVIEW_UPDATE_FEED or MYTVIEW_UPDATE_KEY holds < or &." ;; esac
  UPDATES=1
fi
[ "$(uname -m)" = arm64 ] || die "This assembles the app for Apple silicon only."
mkdir -p "$OUT"
OUT="$(cd "$OUT" && pwd)"
APP="$OUT/$APP_NAME.app"
RES="$APP/Contents/Resources"
HELPERS="$APP/Contents/Helpers"
SPARKLE="$APP/Contents/Frameworks/Sparkle.framework"

# Replacing the files of a running app breaks it (and leaves its server behind).
if pgrep -f "$APP/Contents/MacOS/mytview-desktop" >/dev/null; then
  die "$APP_NAME is running from $APP.
Stop its server and quit it first (the menu bar icon's menu, then Cmd-Q), or assemble elsewhere
with --out <folder>."
fi

# --- what signing and notarizing need, checked before anything is built ---------------------------
if [ "$SIGN" = 1 ]; then
  IDENTITY="${MYTVIEW_SIGN_IDENTITY:-$(security find-identity -v -p codesigning \
    | sed -n 's/.*"\(Developer ID Application: [^"]*\)".*/\1/p' | head -1)}"
  [ -n "$IDENTITY" ] || die "No \"Developer ID Application\" certificate in the keychain (or set MYTVIEW_SIGN_IDENTITY)."
  echo "== signing as: $IDENTITY"
fi
if [ "$RELEASE" = 1 ]; then
  if [ -n "${MYTVIEW_NOTARY_PROFILE:-}" ]; then
    NOTARY=(--keychain-profile "$MYTVIEW_NOTARY_PROFILE")
  elif [ -n "${MYTVIEW_NOTARY_KEY:-}" ] && [ -n "${MYTVIEW_NOTARY_KEY_ID:-}" ] && [ -n "${MYTVIEW_NOTARY_ISSUER:-}" ]; then
    [ -f "$MYTVIEW_NOTARY_KEY" ] || die "MYTVIEW_NOTARY_KEY does not name a file."
    NOTARY=(--key "$MYTVIEW_NOTARY_KEY" --key-id "$MYTVIEW_NOTARY_KEY_ID" --issuer "$MYTVIEW_NOTARY_ISSUER")
  else
    die "Notarizing needs MYTVIEW_NOTARY_PROFILE, or MYTVIEW_NOTARY_KEY with MYTVIEW_NOTARY_KEY_ID and MYTVIEW_NOTARY_ISSUER."
  fi
fi

# --- the Node runtime: the Docker image's version, from nodejs.org --------------------------------
NODE_VERSION="$(sed -n 's/^FROM node:\([0-9][0-9.]*\).*/\1/p' "$SERVER/Dockerfile" | head -1)"
[ -n "$NODE_VERSION" ] || die "Could not read the Node version from server/Dockerfile."
NODE_DIR="$VENDOR/node-v$NODE_VERSION-darwin-arm64"
if [ ! -x "$NODE_DIR/bin/node" ]; then
  tarball="node-v$NODE_VERSION-darwin-arm64.tar.xz"
  echo "== downloading Node $NODE_VERSION"
  mkdir -p "$VENDOR/src"
  curl -fL --silent --show-error -o "$VENDOR/src/$tarball" "https://nodejs.org/dist/v$NODE_VERSION/$tarball"
  want="$(curl -fsS "https://nodejs.org/dist/v$NODE_VERSION/SHASUMS256.txt" | awk -v f="$tarball" '$2 == f {print $1}')"
  got="$(shasum -a 256 "$VENDOR/src/$tarball" | cut -d' ' -f1)"
  [ -n "$want" ] && [ "$want" = "$got" ] || die "$tarball does not match its published checksum (got $got, published ${want:-none})."
  tar -xf "$VENDOR/src/$tarball" -C "$VENDOR"
fi
NODE="$NODE_DIR/bin/node"
echo "== Node runtime: $("$NODE" --version)"
[ -d "$SERVER/node_modules/better-sqlite3" ] || die "Run npm install in server/ first."
# The server's one native module is compiled for one Node major version.
(cd "$SERVER" && "$NODE" -e 'require("better-sqlite3")') 2>/dev/null \
  || die "server/node_modules was installed with another Node version than $NODE_VERSION's.
Run 'npm ci' in server/ with Node ${NODE_VERSION%%.*} (for one: PATH=\"$NODE_DIR/bin:\$PATH\" npm ci)."
command -v cargo >/dev/null || die "No Rust toolchain: brew install rust."
xcrun --find swiftc >/dev/null 2>&1 || die "No Swift compiler (it draws the app icon): install Xcode or its command line tools."

# --- Sparkle, for an app with updates ---------------------------------------------------------------
if [ "$UPDATES" = 1 ]; then
  SPARKLE_DIR="$VENDOR/Sparkle-$SPARKLE_VERSION"
  if [ ! -d "$SPARKLE_DIR/Sparkle.framework" ]; then
    tarball="Sparkle-$SPARKLE_VERSION.tar.xz"
    mkdir -p "$VENDOR/src"
    if [ ! -f "$VENDOR/src/$tarball" ]; then
      echo "== downloading Sparkle $SPARKLE_VERSION"
      curl -fL --silent --show-error -o "$VENDOR/src/$tarball" \
        "https://github.com/sparkle-project/Sparkle/releases/download/$SPARKLE_VERSION/$tarball"
    fi
    got="$(shasum -a 256 "$VENDOR/src/$tarball" | cut -d' ' -f1)"
    [ "$got" = "$SPARKLE_SHA256" ] || die "$tarball does not match its published checksum (got $got)."
    mkdir -p "$SPARKLE_DIR"
    tar -xf "$VENDOR/src/$tarball" -C "$SPARKLE_DIR"
  fi
  echo "== updates: Sparkle $SPARKLE_VERSION, feed $MYTVIEW_UPDATE_FEED"
fi

# --- ffmpeg and ffprobe -----------------------------------------------------------------------------
"$DESKTOP/build-ffmpeg.sh"
FFMPEG_DIR="$(ls -d "$VENDOR"/ffmpeg-*/ | sort -V | tail -1)"
FFMPEG_DIR="${FFMPEG_DIR%/}"

if [ "$KEEP_SERVER" = 0 ]; then
  echo "== building the server"
  (cd "$SERVER" && PATH="$NODE_DIR/bin:$PATH" npm run build >/dev/null)
fi
[ -f "$SERVER/build/index.js" ] || die "server/build is missing."

echo "== building the shell"
FEATURES=()
[ "$PROBE" = 1 ] && FEATURES=(--features probe)
# After a --probe build this builds the shell again, without the hook.
(cd "$DESKTOP" && cargo build --release --quiet ${FEATURES[@]+"${FEATURES[@]}"})

echo "== assembling $APP_NAME.app"
rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS" "$HELPERS" "$RES/server/node_modules" "$RES/server/scripts" "$RES/licenses"
cp "$DESKTOP/target/release/mytview-desktop" "$APP/Contents/MacOS/"
# Programs the app starts go in Contents/Helpers, where macOS expects an app's helper programs.
cp "$NODE" "$HELPERS/node"
cp "$FFMPEG_DIR/bin/ffmpeg" "$FFMPEG_DIR/bin/ffprobe" "$HELPERS/"

# The server, as the Docker image lays it out: build/, scripts/start.mjs, package.json, node_modules/.
cp -R "$SERVER/build" "$RES/server/build"
cp "$SERVER/scripts/start.mjs" "$RES/server/scripts/"
cp "$SERVER/package.json" "$RES/server/"
# Runtime modules only: better-sqlite3 and what it loads. Its SQLite sources (deps/, src/) are for
# compiling and stay out, and so does every compiled file but the module itself: Apple refuses an
# app that holds a program nobody signed.
rsync -a --exclude deps --exclude src --exclude 'build/Release/obj*' --exclude 'build/Release/.deps' \
  --exclude 'build/Release/test_extension.node' --exclude 'build/deps' --exclude '*.a' \
  "$SERVER/node_modules/better-sqlite3" "$RES/server/node_modules/"
cp -R "$SERVER/node_modules/bindings" "$SERVER/node_modules/file-uri-to-path" "$RES/server/node_modules/"

# Sparkle, where macOS expects an app's frameworks. ditto keeps the links a framework is made of.
if [ "$UPDATES" = 1 ]; then
  mkdir -p "$APP/Contents/Frameworks"
  ditto "$SPARKLE_DIR/Sparkle.framework" "$SPARKLE"
  # Out: its two XPC services, which only a sandboxed app uses (Sparkle's sandboxing guide,
  # "Removing XPC Services"), and what is only there to compile against it.
  for part in XPCServices Headers PrivateHeaders Modules; do
    rm -rf "$SPARKLE/Versions/B/$part" "$SPARKLE/$part"
  done
  cp "$SPARKLE_DIR/LICENSE" "$RES/licenses/Sparkle-LICENSE.txt"
fi

# The licences of what the app carries.
cp "$FFMPEG_DIR"/licenses/* "$RES/licenses/"
cp "$NODE_DIR/LICENSE" "$RES/licenses/node-LICENSE.txt"
cp "$SERVER/node_modules/better-sqlite3/LICENSE" "$RES/licenses/better-sqlite3-LICENSE.txt"
cp "$MYTVIEW_LICENSE" "$RES/licenses/MytView-LICENSE.txt"
# The Rust libraries the shell is built from: one file, each library with its licence and source.
"$NODE" "$DESKTOP/rust-licenses.mjs" "$RES/licenses/rust-libraries.txt" ${FEATURES[@]+"${FEATURES[@]}"}

# Images, derived from the brand masters at build time (docs/brand-assets.md, "Desktop app").
# A copy of the source without them still builds: the menu bar then shows the word "MytView" and
# the app has the system's plain icon.
# Menu bar: the play mark, 18 points at two pixels per point; the system draws it as a template.
if [ -f "$BRAND/favicon-transparent.png" ]; then
  sips -z 36 36 "$BRAND/favicon-transparent.png" --out "$RES/tray.png" >/dev/null
else
  echo "== no menu bar picture ($BRAND/favicon-transparent.png): the icon will be the word MytView"
fi
# App icon: the square app logo in the shape of a Mac icon (mac-icon.swift says why and how),
# then resized only.
if [ -f "$BRAND/app-logo-square.png" ]; then
  ICONS="$(mktemp -d)"
  ICONSET="$ICONS/AppIcon.iconset"
  mkdir -p "$ICONSET"
  xcrun swiftc -O -o "$ICONS/mac-icon" "$DESKTOP/mac-icon.swift" 2>/dev/null \
    || die "Could not compile desktop/mac-icon.swift."
  "$ICONS/mac-icon" "$BRAND/app-logo-square.png" "$ICONS/icon.png"
  for size in 16 32 128 256 512; do
    sips -z $size $size "$ICONS/icon.png" --out "$ICONSET/icon_${size}x${size}.png" >/dev/null
    sips -z $((size * 2)) $((size * 2)) "$ICONS/icon.png" --out "$ICONSET/icon_${size}x${size}@2x.png" >/dev/null
  done
  iconutil -c icns "$ICONSET" -o "$RES/AppIcon.icns"
  rm -rf "$ICONS"
else
  echo "== no app icon ($BRAND/app-logo-square.png): the app will have the system's plain one"
fi

VERSION="$(sed -n 's/^[[:space:]]*"version": "\(.*\)",$/\1/p' "$SERVER/package.json" | head -1)"
[ -n "$AS_VERSION" ] && VERSION="$AS_VERSION"
# Sparkle reads the feed's address and the key every update must be signed with from here.
UPDATE_KEYS=""
[ "$UPDATES" = 1 ] && UPDATE_KEYS="<key>SUFeedURL</key><string>${MYTVIEW_UPDATE_FEED}</string>
  <key>SUPublicEDKey</key><string>${MYTVIEW_UPDATE_KEY}</string>"
# A test copy's data folder. macOS sets what LSEnvironment lists whenever it opens the app, so it
# holds however the copy is opened, an update's reopening included.
# With the test hook built in, the folder its commands are left in goes the same way.
SCRATCH_KEYS=""
if [ -n "$SCRATCH" ]; then
  HOOK=""
  [ "$PROBE" = 1 ] && HOOK="<key>MYTVIEW_PROBE_DIR</key><string>${SCRATCH}/probe</string>"
  SCRATCH_KEYS="<key>LSEnvironment</key><dict><key>MYTVIEW_DESKTOP_HOME</key><string>${SCRATCH}</string>${HOOK}</dict>"
fi
# NSAllowsArbitraryLoadsInWebContent is for the app's window (src/window.rs) only: macOS refuses
# plain http to a host NAME from an app, web views included, and that is how a server on the home
# network is usually reached (its own page, or a federated server's video). Measured 2026-12-24:
# without the key the window is refused, with it the load goes through. This Mac's own address
# (127.0.0.1) needs no key. The key covers web content and nothing else the app does.
# The sentence macOS shows the first time the window opens a server on the home network.
WHY_NETWORK="MytView opens the MytView servers you add, and those can be on your home network."
# The sentence macOS shows when it asks whether the app may read a protected folder.
WHY_FOLDER="MytView reads the videos in the folder you chose as your media folder. It never changes them."
cat > "$APP/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key><string>${APP_NAME}</string>
  <key>CFBundleDisplayName</key><string>${APP_NAME}</string>
  <key>CFBundleIdentifier</key><string>${BUNDLE_ID}</string>
  <key>CFBundleExecutable</key><string>mytview-desktop</string>
  <key>CFBundleIconFile</key><string>AppIcon</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>${VERSION}</string>
  <key>CFBundleVersion</key><string>${VERSION}</string>
  <key>LSMinimumSystemVersion</key><string>${MACOSX_DEPLOYMENT_TARGET}</string>
  <key>LSApplicationCategoryType</key><string>public.app-category.video</string>
  <key>NSHighResolutionCapable</key><true/>
  <key>NSHumanReadableCopyright</key><string>© $(date +%Y) Imbarco CRM Solutions SL</string>
  <key>NSDesktopFolderUsageDescription</key><string>${WHY_FOLDER}</string>
  <key>NSDocumentsFolderUsageDescription</key><string>${WHY_FOLDER}</string>
  <key>NSDownloadsFolderUsageDescription</key><string>${WHY_FOLDER}</string>
  <key>NSRemovableVolumesUsageDescription</key><string>${WHY_FOLDER}</string>
  <key>NSNetworkVolumesUsageDescription</key><string>${WHY_FOLDER}</string>
  <key>NSLocalNetworkUsageDescription</key><string>${WHY_NETWORK}</string>
  <key>NSAppTransportSecurity</key><dict><key>NSAllowsArbitraryLoadsInWebContent</key><true/></dict>
  ${UPDATE_KEYS}
  ${SCRATCH_KEYS}
</dict>
</plist>
PLIST

# --- signing ------------------------------------------------------------------------------------------
# Every program in the app is signed by itself, inside first, with the hardened runtime and a
# timestamp (both required for notarization); the app last, which seals everything else in it.
if [ "$SIGN" = 1 ]; then
  echo "== signing"
  # (The programs arrive with a signature of their own, Node's or the linker's; replacing it is the
  # point, so codesign's note about it is left out.)
  sign() {
    codesign --force --timestamp --options runtime --sign "$IDENTITY" "$@" \
      2> >(grep -v 'replacing existing signature' >&2)
  }
  MAIN="$APP/Contents/MacOS/mytview-desktop"
  while IFS= read -r file; do
    [ "$file" = "$MAIN" ] && continue
    name="$(basename "$file")"
    if [ "$file" = "$HELPERS/node" ]; then
      # Node compiles JavaScript to machine code while it runs, which the hardened runtime refuses
      # without this one permission. Nothing else is asked for.
      sign --identifier "$BUNDLE_ID.node" --entitlements "$DESKTOP/entitlements/node.plist" "$file"
    else
      sign --identifier "$BUNDLE_ID.${name%.*}" "$file"
    fi
  done < <(find "$APP" -type f -not -path "$SPARKLE/*" -exec sh -c 'file -b "$1" | grep -q "^Mach-O"' _ {} \; -print)
  if [ "$UPDATES" = 1 ]; then
    # Sparkle is signed the way its documentation gives for signing it by hand: the installer,
    # the small app that shows its progress, then the framework that holds both. Each keeps the
    # name Sparkle gave it.
    sign "$SPARKLE/Versions/B/Autoupdate"
    sign "$SPARKLE/Versions/B/Updater.app"
    sign "$SPARKLE"
  fi
  sign "$APP"
  codesign --verify --deep --strict "$APP" || die "The signed app does not verify."
fi

# --- the disk image, notarized ------------------------------------------------------------------------
notarize() { # file
  local out id
  out="$(xcrun notarytool submit "$1" "${NOTARY[@]}" --wait 2>&1)" || { echo "$out" >&2; die "Could not send $(basename "$1") to Apple."; }
  if ! echo "$out" | grep -q "status: Accepted"; then
    echo "$out" >&2
    id="$(echo "$out" | sed -n 's/^ *id: //p' | head -1)"
    [ -n "$id" ] && xcrun notarytool log "$id" "${NOTARY[@]}" >&2 || true
    die "Apple did not accept $(basename "$1")."
  fi
}
IMAGE="$OUT/${APP_NAME// /-}-$VERSION.dmg"
if [ "$RELEASE" = 1 ]; then
  TMP="$(mktemp -d)"
  echo "== notarizing the app (Apple usually answers within a few minutes)"
  ditto -c -k --keepParent "$APP" "$TMP/app.zip"
  notarize "$TMP/app.zip"
  # The ticket is attached to the app itself, so it opens without asking Apple, offline included.
  xcrun stapler staple -q "$APP"
  rm -rf "$TMP"
fi
if [ "$DMG" = 1 ]; then
  TMP="$(mktemp -d)"
  echo "== making $(basename "$IMAGE")"
  mkdir "$TMP/image"
  ditto "$APP" "$TMP/image/$APP_NAME.app"
  ln -s /Applications "$TMP/image/Applications"
  rm -f "$IMAGE"
  hdiutil create -quiet -volname "$APP_NAME" -srcfolder "$TMP/image" -format UDZO "$IMAGE"
  codesign --force --timestamp --sign "$IDENTITY" "$IMAGE"
  rm -rf "$TMP"
fi
if [ "$RELEASE" = 1 ]; then
  echo "== notarizing the disk image"
  notarize "$IMAGE"
  xcrun stapler staple -q "$IMAGE"
  # What a Mac that has never seen the app will decide.
  spctl --assess --type execute "$APP" || die "Gatekeeper does not accept the app."
  spctl --assess --type open --context context:primary-signature "$IMAGE" || die "Gatekeeper does not accept the disk image."
fi

echo
du -sh "$APP" | awk '{print "app:            " $1}'
du -sh "$HELPERS/node" | awk '{print "  Node runtime: " $1}'
du -sch "$HELPERS/ffmpeg" "$HELPERS/ffprobe" | awk 'END{print "  ffmpeg:       " $1}'
du -sh "$RES/server" | awk '{print "  server:       " $1}'
du -sh "$APP/Contents/MacOS/mytview-desktop" | awk '{print "  shell:        " $1}'
[ "$UPDATES" = 1 ] && du -sh "$SPARKLE" | awk '{print "  Sparkle:      " $1}'
[ "$DMG" = 1 ] && du -sh "$IMAGE" | awk '{print "disk image:     " $1 "  '"$IMAGE"'"}'
echo "Open it with:   open \"$APP\""
# An app that names a feed nobody serves answers "Check for Updates…" with an error.
if [ "$RELEASE" = 1 ] && ! curl -sfI --max-time 10 "$MYTVIEW_UPDATE_FEED" >/dev/null; then
  echo
  echo "NOTE: nothing answers at $MYTVIEW_UPDATE_FEED yet."
  echo "      Publish the feed before this app is handed to anybody."
fi
