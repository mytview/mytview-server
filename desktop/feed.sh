#!/bin/bash
# The update feed for a release: the file an installed app reads to learn that there is a newer
# version and where to get it. Run it after `desktop/package.sh --release` made the disk image.
#
#   desktop/feed.sh              the version in the server's package.json
#   desktop/feed.sh 0.4.15       another one
#   desktop/feed.sh --check      sign nothing: check the feed that is there against its files
#
# It SIGNS, with the update key in the login keychain of whoever runs it. The apps accept only an
# update signed with the key whose public half they carry (UPDATE_KEY in package.sh), so this is
# for the person who holds that key. A build of your own names its own feed and key
# (MYTVIEW_UPDATE_FEED and MYTVIEW_UPDATE_KEY, see package.sh).
#
# What it does. Steps 2 and 3 are what goes wrong when Sparkle's tool is run by hand; both were
# measured with Sparkle 2.11.1.
#
# 1. The image is copied into desktop/dist/releases/, beside the earlier releases' images. Leave
#    them there: the files of differences are made from them. Between two builds a day apart the
#    differences were about half a megabyte, against 77 MB for the whole image.
# 2. Sparkle's generate_appcast writes the feed. On every run it gives EVERY entry the download
#    address it is told on that run, the earlier versions' entries too, and each release has an
#    address of its own (its page on GitHub). So the feed lists the newest version only
#    (--maximum-versions 1): every file it then names is a file of this release. An app needs no
#    more than that, and the earlier images stay on their own release pages.
# 3. GitHub changes a space in an uploaded file's name into a dot, and Sparkle names a file of
#    differences after the app ("MytView Desktop0.4.15-0.4.14.delta"). The files are renamed here
#    the way GitHub will rename them, and the feed with them. Without this the feed would name an
#    address that does not exist.
# 4. Every file the feed names is checked against it: it is there, it has the stated length, and
#    its signature is right for the public key the apps carry.
#
# Nothing is uploaded. The script ends by naming the files to attach to the release and where the
# feed goes. The order matters: the files first, the feed after them. A feed published first tells
# every app about an update that cannot be downloaded yet.
#
# For a test, with a key and files of its own:
#   --dir <folder>          the folder the feed is made in (default desktop/dist/releases)
#   --image <file>          the image or archive to add (default desktop/dist/<name>-<version>.dmg)
#   --key-file <file>       sign with the key in this file and leave the keychain alone
#   --public-key <base64>   the public half to check against (default UPDATE_KEY in package.sh)
#   --prefix <address>      where the files will be downloaded from (default this release's page)
set -u
. "$(dirname "$0")/layout.sh" # ROOT, DESKTOP, SERVER
die() { echo "$*" >&2; exit 1; }

APP_NAME="MytView Desktop"
CHECK=0; VERSION=""; DIR="$DESKTOP/dist/releases"; IMAGE=""; KEY_FILE=""; PUBLIC=""; PREFIX=""
while [ $# -gt 0 ]; do
  case "$1" in
    --check) CHECK=1 ;;
    --dir) DIR="${2:?--dir needs a folder}"; shift ;;
    --image) IMAGE="${2:?--image needs a file}"; shift ;;
    --key-file) KEY_FILE="${2:?--key-file needs a file}"; shift ;;
    --public-key) PUBLIC="${2:?--public-key needs the key}"; shift ;;
    --prefix) PREFIX="${2:?--prefix needs an address}"; shift ;;
    -*) die "Unknown option: $1" ;;
    *) VERSION="$1" ;;
  esac
  shift
done

NODE="$(ls -d "$DESKTOP"/vendor/node-v*-darwin-arm64/bin/node 2>/dev/null | sort -V | tail -1)"
[ -x "$NODE" ] || die "Run desktop/package.sh once first: the Node runtime it downloads is used here."
[ -n "$PUBLIC" ] || PUBLIC="$(sed -n 's/^UPDATE_KEY="\(.*\)"$/\1/p' "$DESKTOP/package.sh")"
[ -n "$PUBLIC" ] || die "No public key: UPDATE_KEY is not in package.sh, and --public-key was not given."

if [ "$CHECK" = 0 ]; then
  [ -n "$VERSION" ] || VERSION="$(sed -n 's/^[[:space:]]*"version": "\(.*\)",$/\1/p' "$SERVER/package.json" | head -1)"
  [ -n "$VERSION" ] || die "Which version? None was given and none was found in $SERVER/package.json."
  [ -n "$IMAGE" ] || IMAGE="$DESKTOP/dist/${APP_NAME// /-}-$VERSION.dmg"
  [ -f "$IMAGE" ] || die "There is no $IMAGE. Make it with desktop/package.sh --release."
  [ -n "$PREFIX" ] || PREFIX="https://github.com/mytview/mytview-server/releases/download/v$VERSION/"
  case "$PREFIX" in */) ;; *) PREFIX="$PREFIX/" ;; esac
  SPARKLE_BIN="$(ls -d "$DESKTOP"/vendor/Sparkle-*/bin 2>/dev/null | sort -V | tail -1)"
  [ -x "$SPARKLE_BIN/generate_appcast" ] \
    || die "Sparkle is not in desktop/vendor. desktop/package.sh --release downloads it."

  mkdir -p "$DIR" || die "Could not make $DIR."
  cmp -s "$IMAGE" "$DIR/$(basename "$IMAGE")" || cp "$IMAGE" "$DIR/" || die "Could not copy the image into $DIR."

  KEY=()
  [ -n "$KEY_FILE" ] && KEY=(--ed-key-file "$KEY_FILE")
  echo "== the feed for $APP_NAME $VERSION"
  "$SPARKLE_BIN/generate_appcast" ${KEY[@]+"${KEY[@]}"} --maximum-versions 1 \
    --download-url-prefix "$PREFIX" --link "https://mytview.com" "$DIR" > "$DIR/feed.log" 2>&1 \
    || { tail -20 "$DIR/feed.log"; die "generate_appcast could not make the feed (its words are above)."; }
  # It says "Skipped" and carries on when it could not read an image, and the feed then names
  # the version before.
  grep -q "^Skipped" "$DIR/feed.log" && { grep "^Skipped" "$DIR/feed.log" | cut -c1-300; die "An image was left out of the feed."; }
fi

[ -f "$DIR/appcast.xml" ] || die "There is no feed in $DIR."

# The names (step 3) and the check (step 4). The feed is plain text and nothing signs it as a
# whole: each file's signature is of that file's own bytes, so a name can change without one.
"$NODE" -e '
const fs = require("fs"), path = require("path"), crypto = require("crypto");
const [dir, publicKey, wanted, prefixGiven, rename] = process.argv.slice(1);
const feed = path.join(dir, "appcast.xml");
let xml = fs.readFileSync(feed, "utf8");
const stop = (m) => { console.error("NOT RIGHT: " + m); process.exit(1); };
const attr = (tag, name) => (tag.match(new RegExp("\\b" + name + "=\"([^\"]*)\"")) || [])[1];

if (rename === "1") {
  if (/sparkle-signatures/.test(xml)) stop("this feed is signed as a whole, and a name cannot be changed in it.");
  let changed = false;
  xml = xml.replace(/\burl="([^"]*)"/g, (whole, url) => {
    const cut = url.lastIndexOf("/") + 1;
    const name = decodeURIComponent(url.slice(cut));
    if (!name.includes(" ")) return whole;
    const dotted = name.replace(/ /g, ".");
    if (fs.existsSync(path.join(dir, name))) fs.renameSync(path.join(dir, name), path.join(dir, dotted));
    changed = true;
    return "url=\"" + url.slice(0, cut) + dotted + "\"";
  });
  if (changed) fs.writeFileSync(feed, xml);
}

const versions = [...xml.matchAll(/<sparkle:version>([^<]+)<\/sparkle:version>/g)].map((m) => m[1]);
if (versions.length !== 1) stop("the feed lists " + versions.length + " versions (" + versions.join(", ") + "), and it has to list the newest only.");
const version = versions[0];
if (wanted && version !== wanted) stop("the feed offers " + version + ", not " + wanted + ".");
const prefix = prefixGiven || "https://github.com/mytview/mytview-server/releases/download/v" + version + "/";
const key = crypto.createPublicKey({
  key: { kty: "OKP", crv: "Ed25519", x: Buffer.from(publicKey, "base64").toString("base64url") },
  format: "jwk",
});
const files = [];
for (const [tag] of xml.matchAll(/<enclosure\b[^>]*>/g)) {
  const url = attr(tag, "url"), from = attr(tag, "sparkle:deltaFrom");
  const name = url.slice(url.lastIndexOf("/") + 1);
  if (!url.startsWith(prefix) || url.slice(prefix.length) !== name) stop(url + " is not under " + prefix);
  if (!/^[A-Za-z0-9._-]+$/.test(name)) stop("GitHub would change the name " + name + " on upload.");
  const file = path.join(dir, name);
  if (!fs.existsSync(file)) stop(name + " is named in the feed and is not in " + dir);
  const bytes = fs.readFileSync(file);
  if (String(bytes.length) !== attr(tag, "length")) stop(name + " is " + bytes.length + " bytes and the feed says " + attr(tag, "length"));
  const signature = attr(tag, "sparkle:edSignature");
  if (!signature || !crypto.verify(null, bytes, key, Buffer.from(signature, "base64")))
    stop(name + " is not signed with the key the apps carry.");
  const size = bytes.length >= 1e6 ? (bytes.length / 1e6).toFixed(1) + " MB" : Math.max(1, Math.round(bytes.length / 1e3)) + " KB";
  console.log("  ok    " + name + "  (" + size + ", " + (from ? "what differs from " + from : "the whole app") + ")");
  files.push(file);
}
if (!files.length) stop("the feed names no file.");
fs.writeFileSync(path.join(dir, "feed.files"), files.join("\n") + "\n");
fs.writeFileSync(path.join(dir, "feed.version"), version + "\n");
' "$DIR" "$PUBLIC" "$VERSION" "$PREFIX" "$((1 - CHECK))" || exit 1

VERSION="$(cat "$DIR/feed.version")"
echo
echo "The feed offers $APP_NAME $VERSION: $DIR/appcast.xml"
echo "Every file it names is there, of the stated length, and signed with the key the apps carry."
[ "$CHECK" = 1 ] && exit 0
echo
echo "Nothing is uploaded yet. In this order:"
echo "  1. Attach these to the release v$VERSION:"
sed 's/^/       /' "$DIR/feed.files"
echo "  2. Only when they can be downloaded, publish the feed: it is desktop/mac/appcast.xml in"
echo "     the updates repository (github.com/mytview/updates)."
