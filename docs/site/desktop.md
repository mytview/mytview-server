---
title: MytView Desktop
description: The MytView server and a window to watch it in, as one Mac app. No Docker and no terminal. Install it, choose the folder that holds your videos, and watch.
---

MytView Desktop is the MytView server and a window to watch it in, as one Mac app. There is no
Docker and no terminal: install it, choose the folder that holds your videos, and watch. It is the
same server as the [container](/docs/install/), so the same apps connect to it, and you can move
from one to the other with a backup.

**[Download MytView Desktop 0.4.14](https://github.com/mytview/mytview-server/releases/download/v0.4.14/MytView-Desktop-0.4.14.dmg)**
for a Mac with Apple silicon on macOS 13.5 or later. It is free and open source. There is no
version for Intel Macs or for Windows.

## Install it

1. Open the downloaded disk image and drag **MytView Desktop** onto **Applications**.
2. Open it from Applications. The first screen asks where your videos are: choose the folder
   that holds them. A folder on the Mac, an external disk or a mounted network share all work.
3. The window opens on the Libraries page, already signed in. Under **Found in your media
   folder** it lists the folders that look like libraries: untick what you do not want and add
   the rest. The libraries fill up as the folder is read.

There is no account to create. The app makes the owner of this server for you and signs its own
window in. You choose a name and a password only when you share the server with other devices.

Nothing is ever written into your media folder. From here on the app works like any MytView
server: [Getting started](/docs/getting-started/) picks up at adding libraries.

## The app and the server

MytView Desktop is two things, and each has its own icon.

| | What it is | When it is there |
|---|---|---|
| The window and the Dock icon | The app: a window to watch in | While the window is open |
| The icon in the menu bar | The server on this Mac | While the server runs |

- **Closing the window or quitting the app leaves the server running**, with its icon in the menu
  bar. That is what lets a phone or a TV keep watching while the window is closed.
- **Stop Server**, in the menu bar icon's menu, stops it. It stays off until you start it again
  from the app's Settings.
- The menu bar icon's menu also opens the window, the Libraries page and the Backup page, and
  changes the media folder.

## Watch on your phone, tablet and TV

At first only this Mac can reach the server. To watch from the [MytView apps](/docs/configuration/apps/):

1. Open **Settings** in the app (Command and comma) and find **On your network**.
2. Choose **Share on My Network**, then a name and a password. They become your own sign-in,
   and everything you have watched stays with you.
3. The page now shows the address of this Mac. Open the MytView app on a phone, tablet or TV on
   the same network, give it that address, and sign in with the name and password.

A TV shows a code instead of asking for a password: scan it with the MytView app on your phone, or
choose **Link a TV** on the same page and type it in. **Add People** makes an invite for somebody
else in the house, with an account of their own.

The Mac has to be on and awake for the others to watch. The app does not hold it awake.
**Stop Sharing** takes the server back to this Mac only; your name and password stay.

## Other MytView servers

The window can show any MytView server, not only the one on this Mac: a server on a NAS at home,
or a friend's. Choose **Add Server** in the **Servers** menu and type its address. You sign in on
that server's own page. The **Servers** menu lists every server you added, and so does
**Switch server** in the account menu at the top right of the window.

## Updates

The app updates itself. Choose **Check for Updates** in the **MytView Desktop** menu at any time.
The second time you open the app it asks whether to look by itself from then on. A check sends
the app's name and version and nothing else.

An update brings a new version of the server with it. The server stops for the few seconds the
update takes and starts again with everything as it was.

## Backup, and moving to another server

**Backup** in the menu bar icon's menu opens the server's Backup page. A backup is one file with
the accounts, the libraries, who sees what and what everybody has watched; the app saves it in
your Downloads folder. [Backup and moving](/docs/configuration/backup/) has the details.

The same file starts a MytView server somewhere else, with everything in it. That is the way from
MytView Desktop to a server that is always on, a NAS for example, and the way back. If you never
shared this Mac's server, the new server asks you to choose the owner's name and password during
the restore, because the app had made them for you.

## Where it keeps things

| | |
|---|---|
| Settings, accounts, what was watched, logs | `~/Library/Application Support/MytView` |
| What it can make again: video segments, resized pictures | `~/Library/Caches/MytView` |

To remove MytView Desktop, choose **Stop Server**, quit the app, and move it from Applications to
the Trash. Delete the two folders above to remove everything it knew. Your videos are untouched.

## What it does not do

- It does not start when you log in. The server runs once you have opened the app.
- It does not keep the Mac awake.
- It does not use the Mac's video hardware to convert video. Most videos play as they are; one
  that a device cannot play is converted by the processor while you watch.
