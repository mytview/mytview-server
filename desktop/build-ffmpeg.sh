#!/bin/bash
# Builds the ffmpeg and ffprobe the desktop app ships, from source, for Apple silicon.
#
#   desktop/build-ffmpeg.sh            builds once into desktop/vendor/ffmpeg-<version>/ and reuses it
#   desktop/build-ffmpeg.sh --force    builds again
#
# Why from source and not somebody's ready-made build:
# - We sign and ship these two programs under our own name, so we should know exactly what is in
#   them. The answer is in this file: ffmpeg, x264 (H.264 encoding), dav1d (AV1 decoding), and the
#   macOS system libraries. Nothing is picked up from Homebrew (--disable-autodetect and a
#   pkg-config that looks in our own folder only).
# - The licence is then a statement of fact: GPL v2 or later (x264 makes it so), which the GPL-3
#   server can ship beside it. The licence texts are copied to licenses/ and go into the app.
# - Size. Each static ffmpeg carries its own copy of the libraries, and a build with every optional
#   library is about 80 MB a program. This one has what the server asks for (see "must have" below).
#
# ffmpeg is the Docker image's version on purpose (Debian trixie ships 7.1.x): the HLS code in
# server/src/lib/server/hls.ts leans on how one ffmpeg behaves, and two versions are two behaviours.
#
# No network code is built in (--disable-network): the server only ever hands ffmpeg files on disk,
# and a media file that points at an address is then a dead end instead of a request.
#
# Needs: Xcode's command line tools (clang, make), git, curl, python3. meson and ninja (for dav1d)
# are installed into a private Python environment under desktop/vendor/tools when they are missing.
set -euo pipefail

FFMPEG_VERSION=7.1.6
FFMPEG_SHA256=d1406dea139dba8b99409d78222272fe25fe30cc5dad7e11c70874f45e4ed17f
X264_COMMIT=b35605ace3ddf7c1a5d67a2eb553f034aef41d55 # the head of x264's "stable" branch, 2026-12-24
DAV1D_VERSION=1.5.5
DAV1D_SHA256=ca96b1d0ba3f01f55de7231d775892b64994ba061aaeeaaa4f662a390b3abf9e
# The oldest macOS the app runs on. The Node runtime we bundle needs 13.5, so nothing asks for less.
export MACOSX_DEPLOYMENT_TARGET=13.5

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
VENDOR="$ROOT/desktop/vendor"
OUT="$VENDOR/ffmpeg-$FFMPEG_VERSION"
SRC="$VENDOR/src"
WORK="$VENDOR/build"
PREFIX="$WORK/prefix"
STAMP="$(shasum -a 256 "$0" | cut -c1-16)" # a change to this file is a change to the build

[ "$(uname -m)" = arm64 ] || { echo "This builds for Apple silicon only." >&2; exit 1; }
if [ "${1:-}" != "--force" ] && [ -x "$OUT/bin/ffmpeg" ] && [ -x "$OUT/bin/ffprobe" ] \
  && [ "$(cat "$OUT/.stamp" 2>/dev/null)" = "$STAMP" ]; then
  echo "== ffmpeg $FFMPEG_VERSION: already built ($OUT)"
  exit 0
fi

JOBS="$(sysctl -n hw.ncpu)"
mkdir -p "$SRC" "$WORK"
rm -rf "$PREFIX" "$WORK/x264" "$WORK/dav1d-$DAV1D_VERSION" "$WORK/ffmpeg-$FFMPEG_VERSION"

# A build step says nothing unless it fails; then it shows the end of its log.
quiet() { # log name, command...
  local log="$WORK/$1.log"; shift
  "$@" > "$log" 2>&1 || { echo "Failed: $*" >&2; tail -40 "$log" >&2; echo "(whole log: $log)" >&2; exit 1; }
}

# A download counts only when it is the file we pinned.
fetch() { # url, file, sha256
  local file="$SRC/$2"
  if [ ! -f "$file" ] || [ "$(shasum -a 256 "$file" | cut -d' ' -f1)" != "$3" ]; then
    echo "== downloading $2"
    curl -fL --silent --show-error -o "$file.part" "$1"
    mv "$file.part" "$file"
  fi
  local got
  got="$(shasum -a 256 "$file" | cut -d' ' -f1)"
  [ "$got" = "$3" ] || { echo "$2 is not the pinned file: sha256 $got, expected $3" >&2; exit 1; }
}

fetch "https://ffmpeg.org/releases/ffmpeg-$FFMPEG_VERSION.tar.xz" "ffmpeg-$FFMPEG_VERSION.tar.xz" "$FFMPEG_SHA256"
fetch "https://downloads.videolan.org/pub/videolan/dav1d/$DAV1D_VERSION/dav1d-$DAV1D_VERSION.tar.xz" \
  "dav1d-$DAV1D_VERSION.tar.xz" "$DAV1D_SHA256"

# meson and ninja, for dav1d only: ours if the Mac has none.
if command -v meson >/dev/null && command -v ninja >/dev/null; then
  MESON=meson
else
  VENV="$VENDOR/tools/venv"
  if [ ! -x "$VENV/bin/meson" ] || [ ! -x "$VENV/bin/ninja" ]; then
    echo "== installing meson and ninja into $VENV"
    python3 -m venv "$VENV"
    "$VENV/bin/pip" install --quiet meson ninja
  fi
  MESON="$VENV/bin/meson"
  export PATH="$VENV/bin:$PATH"
fi

echo "== x264 ${X264_COMMIT:0:8}"
# By commit: the commit id is the check that this is the source we pinned.
git init --quiet "$WORK/x264"
git -C "$WORK/x264" fetch --quiet --depth 1 https://code.videolan.org/videolan/x264.git "$X264_COMMIT"
git -C "$WORK/x264" checkout --quiet FETCH_HEAD
[ "$(git -C "$WORK/x264" rev-parse HEAD)" = "$X264_COMMIT" ] || { echo "x264 is not the pinned commit." >&2; exit 1; }
cd "$WORK/x264"
quiet x264-configure ./configure --prefix="$PREFIX" --enable-static --enable-pic --disable-cli --disable-opencl
quiet x264-make make -j"$JOBS"
quiet x264-install make install

echo "== dav1d $DAV1D_VERSION"
tar -xf "$SRC/dav1d-$DAV1D_VERSION.tar.xz" -C "$WORK"
cd "$WORK/dav1d-$DAV1D_VERSION"
quiet dav1d-setup "$MESON" setup build --prefix="$PREFIX" --libdir=lib --default-library=static \
  --buildtype=release -Denable_tools=false -Denable_tests=false
quiet dav1d-build ninja -C build install

echo "== ffmpeg $FFMPEG_VERSION (a few minutes)"
tar -xf "$SRC/ffmpeg-$FFMPEG_VERSION.tar.xz" -C "$WORK"
CONFIGURE=(
  --prefix="$PREFIX" --arch=arm64 --cc=clang
  --disable-autodetect --disable-doc --disable-debug --disable-ffplay --disable-network
  --disable-shared --enable-static --pkg-config-flags=--static
  --enable-gpl --enable-libx264 --enable-libdav1d
  --enable-videotoolbox --enable-audiotoolbox --enable-zlib --enable-bzlib --enable-iconv
  --extra-cflags="-I$PREFIX/include" --extra-ldflags="-L$PREFIX/lib"
  # macOS keeps iconv in a library of its own and configure does not add it by itself: without
  # this line the last link step fails on _iconv.
  --extra-libs=-liconv
)
cd "$WORK/ffmpeg-$FFMPEG_VERSION"
export PKG_CONFIG_LIBDIR="$PREFIX/lib/pkgconfig"
quiet ffmpeg-configure ./configure "${CONFIGURE[@]}"
quiet ffmpeg-make make -j"$JOBS"
quiet ffmpeg-install make install
cd "$ROOT"

# What the server asks ffmpeg for (hls.ts, subsembed.ts, imagecache.ts). A build without one of
# these would start and then fail on somebody's file, so it does not count as built.
FF="$PREFIX/bin/ffmpeg"
have() { # list flag, name
  "$FF" -hide_banner "$1" 2>/dev/null | awk '{print $2}' | grep -qx "$2" \
    || { echo "The build has no $2 (ffmpeg $1)." >&2; exit 1; }
}
have -encoders libx264; have -encoders aac; have -encoders mjpeg; have -encoders webvtt
have -decoders libdav1d; have -decoders h264; have -decoders hevc; have -decoders vp9
have -decoders opus; have -decoders ac3; have -decoders eac3; have -decoders dca; have -decoders truehd
have -muxers hls; have -muxers webvtt; have -muxers image2; have -muxers mp4
"$FF" -hide_banner -bsfs 2>/dev/null | grep -qx aac_adtstoasc \
  || { echo "The build has no aac_adtstoasc bitstream filter." >&2; exit 1; }
"$FF" -hide_banner -filters 2>/dev/null | awk '{print $2}' | grep -qx scale || { echo "The build has no scale filter." >&2; exit 1; }
# Only libraries every Mac has: anything else would be missing on the next person's computer.
for bin in ffmpeg ffprobe; do
  if otool -L "$PREFIX/bin/$bin" | tail -n +2 | awk '{print $1}' | grep -v -E '^(/usr/lib/|/System/Library/)' | grep -q .; then
    echo "$bin links to a library outside the system:" >&2
    otool -L "$PREFIX/bin/$bin" | tail -n +2 | grep -v -E '^\s*(/usr/lib/|/System/Library/)' >&2
    exit 1
  fi
done

rm -rf "$OUT"
mkdir -p "$OUT/bin" "$OUT/licenses"
cp "$PREFIX/bin/ffmpeg" "$PREFIX/bin/ffprobe" "$OUT/bin/"
cp "$WORK/ffmpeg-$FFMPEG_VERSION/COPYING.GPLv2" "$OUT/licenses/ffmpeg-COPYING.GPLv2.txt"
cp "$WORK/ffmpeg-$FFMPEG_VERSION/LICENSE.md" "$OUT/licenses/ffmpeg-LICENSE.md"
cp "$WORK/x264/COPYING" "$OUT/licenses/x264-COPYING.txt"
cp "$WORK/dav1d-$DAV1D_VERSION/COPYING" "$OUT/licenses/dav1d-COPYING.txt"
cat > "$OUT/licenses/ffmpeg-BUILD.txt" <<INFO
ffmpeg and ffprobe in this app were built from source by desktop/build-ffmpeg.sh of the MytView
source, for Apple silicon, and are licensed under the GNU General Public License, version 2 or later.

ffmpeg $FFMPEG_VERSION   https://ffmpeg.org/releases/ffmpeg-$FFMPEG_VERSION.tar.xz
                sha256 $FFMPEG_SHA256
x264            https://code.videolan.org/videolan/x264 commit $X264_COMMIT
dav1d $DAV1D_VERSION     https://downloads.videolan.org/pub/videolan/dav1d/$DAV1D_VERSION/dav1d-$DAV1D_VERSION.tar.xz
                sha256 $DAV1D_SHA256

configure: ${CONFIGURE[*]/$PREFIX/<prefix>}
INFO
echo "$STAMP" > "$OUT/.stamp"
echo "== built: $(du -sh "$OUT/bin/ffmpeg" | awk '{print $1}') ffmpeg, $(du -sh "$OUT/bin/ffprobe" | awk '{print $1}') ffprobe"
"$OUT/bin/ffmpeg" -hide_banner -version | head -1
