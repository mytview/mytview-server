# MytView Desktop

MytView Desktop is the MytView server and a window to watch it in, as one Mac app. Install it,
choose the folder that holds your videos, and watch. No Docker and no terminal.

Most people want the download, not this folder: the disk image is on the
[latest release](https://github.com/mytview/mytview-server/releases/latest), for Macs with Apple
silicon on macOS 13.5 or later. This folder is the app's source.

## What the app is

Two things, with one icon each:

| | What it is | When it is there |
|---|---|---|
| The window, the Dock icon, the app's menus | The app: a window on a MytView server | While the window is open |
| The menu bar icon | The server on this Mac | While that server is meant to run |

- Closing the window or quitting the app leaves the server and its menu bar icon running.
  **Stop Server** in the icon's menu stops it.
- The server listens on this Mac only (`127.0.0.1`) until you choose **Share on My Network** on
  the app's Settings page. Sharing asks once for a name and a password, and then shows the
  address your phone, tablet and TV sign in at.
- The window can also show other MytView servers, by their address.
- **Backup** in the icon's menu saves one file with the accounts, the libraries and what
  everybody has watched. The same file starts a MytView server elsewhere, and the other way
  round: see [Backup and moving](../docs/site/configuration/backup.md).
- The app looks for a newer version only when you choose **Check for Updates**, or by itself
  once you have said yes to that question. The request carries the app's name and version and
  nothing else, and goes to GitHub, never to a server of ours.

Nothing is ever written into your media folder. The app keeps its settings, its two databases
and its logs in `~/Library/Application Support/MytView`, and what it can make again (video
segments, resized pictures) in `~/Library/Caches/MytView`.

## What is inside

| | Size | Where it comes from |
|---|---|---|
| The shell (`src/`) | about 1 MB | Rust. The window is drawn by the web view macOS already has, so there is no browser engine in the app |
| A Node runtime | 115 MB | The version the Docker image runs (`Dockerfile`), from nodejs.org, checked against its published checksum |
| `ffmpeg` and `ffprobe` | 45 MB | Built from source by `build-ffmpeg.sh`: ffmpeg, x264 and dav1d, nothing else, no network code |
| The server | 9 MB | This repository's build and its one native module |
| Sparkle | 2 MB | The updater, in release builds only |

The licences of all of it, the Rust libraries included, are inside the app, in
`Contents/Resources/licenses`.

## Build it

You need a Mac with Apple silicon, Xcode's command line tools, Rust (`brew install rust`) and
Node 24.

```sh
npm ci                  # at the top of the repository, once
desktop/package.sh      # assembles desktop/dist/MytView Desktop.app
open "desktop/dist/MytView Desktop.app"
```

The first run downloads the Node runtime and builds ffmpeg from source, which takes a few
minutes; both are kept in `desktop/vendor` and reused. A build made this way is not signed and
carries no updater.

- `desktop/package.sh --sign` signs every program in the app with the Developer ID certificate
  in your keychain.
- `desktop/package.sh --release` also makes the disk image and has Apple notarize both. It needs
  your own notarization credentials, and it writes our update feed and key into the app: set
  `MYTVIEW_UPDATE_FEED` and `MYTVIEW_UPDATE_KEY` to your own for a build you hand to others.
- `desktop/feed.sh` makes the update feed for a release. It signs with the update key of whoever
  runs it, so it is of use only with the key your build carries.
- The header of `package.sh` lists every option.

## Test it

```sh
desktop/test.sh           # the assembled app without its window: first run, sign-in, ffmpeg, stop
desktop/package.sh --probe --out desktop/dist/probe
desktop/test-window.sh    # the window, the menus, backup, other servers, sharing
desktop/test-update.sh    # an update from start to finish, between two test copies
```

Everything a test does happens in a temporary folder. `desktop/reset.sh` takes the installed app
back to a first run; it never touches the media folder.

Some comments in the source name `docs/desktop-server-design.md`. Those are the project's design
notes, which are not in this repository.

## License and trademark

The code is licensed under the **GPL-3.0** (see [LICENSE](../LICENSE)). Copyright Imbarco CRM
Solutions SL. The `ffmpeg` and `ffprobe` in the app are licensed under the GNU General Public
License, version 2 or later; `build-ffmpeg.sh` is how they are built and names the exact sources.

The MytView name and logo are not part of the license: please do not publish modified builds
under the MytView name, its app identifier or its update feed. A copy of this folder without
the two pictures in `brand/` still builds.
