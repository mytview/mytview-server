---
title: Backup and moving
description: One file holds everything the server knows that is not in your media folder. Download it, put it back, or use it to move to another server.
sidebar: { order: 14 }
---

A **backup** is one file with everything the server knows that is not in your media folder: the
accounts, what everybody watched and where they stopped, the libraries, who sees what, the share
links, the links to other servers and to Plex, and the settings.

Your videos are not in it, and neither is the list of them. That list is read from the media folder
again, which is why a backup stays small: around a megabyte for a household.

Only the owner can make a backup or restore one.

## Download a backup

**Avatar menu → Server → Backup → Download a backup.** The file is made at that moment, while the
server keeps running, and is named `mytview-backup-` followed by the date.

Keep it where you would keep a password. It holds every account's password in scrambled form, the
sign-in of every device, and the keys of every link to another server or to Plex.

## Copies the server keeps by itself

The server makes a copy on its own at two moments:

- **Before the first start of a new version**, so an update can be undone.
- **Before every restore**, so a restore can be undone.

It keeps the last three of each in the `backups` folder inside the data folder (`/data/backups` in the
container). The Backup page lists them, and each can be downloaded or restored from there.

They are on the same disk as the server. They undo a mistake; they do not replace a backup you keep
somewhere else.

## Restore on the same server

On the Backup page, under **Restore a backup**, choose the file. The page shows what it holds before
anything changes: when it was made, by which version, and how many accounts, libraries and watched
videos are in it. Then press **Replace what is on this server with this backup**.

- Everything is replaced, all of it or none of it. The server keeps running.
- You stay signed in, as the owner, with the name and the password you use now. Every other account
  is the backup's, with the password it had there.
- What was on the server before is kept first, in the list of copies, so you can go back.
- The media folder is checked afterwards. When the backup has the same libraries as the server, only
  what changed on disk is read, which takes seconds. Otherwise every file is read again, as on a
  first index, and the page shows how far it is, library by library.
- A restore waits while the library is being scanned: the buttons are back when the scan ends. It is
  also refused while a sync with another server or with Plex is running.
- A backup made by a newer MytView than the server is refused: update the server first. A backup from
  an older version restores.

## Move to another server

1. On the old server, download a backup.
2. [Install](/docs/install/) the new server and give it the same media folder, with the same folders
   inside it.
3. Open the new server. The first screen asks you to create the first account. Choose **Restore a
   backup** under the form instead.
4. Choose the file, then the owner's name and password: keep the ones in the backup, or type new
   ones.
5. The server reads the media folder, and the libraries fill up as they are read.
6. Stop the old server and leave it stopped. A backup carries the server's identity and the keys of
   its links, so two servers running from the same backup would both answer as the same server.

**Restore a backup** is on the first screen only while the server has no account. If you created
the first account already, the same choice is on the Libraries page for as long as it has no
library, and on the Backup page at any time.

### Why the folders must match

Watch state belongs to each video. A creator video, a film, and an episode whose metadata names an
id are recognised wherever they are in the media folder. An episode without an id is recognised by
its path inside the media folder, so it keeps its watch state only if that path is the same on the
new server.

A library points at a folder inside the media folder. If one of them is not there after a restore,
the Backup page says which, and you give it its folder on **Libraries**.

### What follows you, and what to check

| | After the move |
|---|---|
| Phones and TVs | Stay signed in if the new server answers at the same address as the old one. At another address, sign in again there. |
| Share links | Carried over. A link is an address, so it works where the server's address did not change. |
| Links to other servers | Carried over, with what you share and what you receive. If this server's address changed, set the new one under **Public address** on the Federation page. A server that receives from this one reaches it at the address it was paired with: at a new address, it removes the link and pairs again with a new invite. |
| Plex sync | Carried over, for every account that linked one. |
| Themes, layout and other choices | Carried over, the server's and each account's. |

### To and from MytView Desktop

[MytView Desktop](/docs/desktop/) is the same server inside a Mac app, so the steps above move you
from the app to a server that is always on, and back. In the app, **Backup** is in the menu bar
icon's menu, and a new install offers **Restore a backup** on the Libraries page, after you have
chosen the media folder.

A backup from an app whose server was never shared on the network asks for the owner's name and
password when it is restored: the app had made them, and nobody was ever shown them.

## Backing up the data folder instead

A copy of the whole data folder (`/data`), made while the server is stopped, is a backup too: put it
back in place and start the server. Copy it while the server runs and the newest changes can be
missing, because they sit in a file beside the database until the server folds them in. The Backup
page has no such limit, which is the reason to prefer it.

The transcode folder and the image cache are never worth backing up. The server makes them again.
