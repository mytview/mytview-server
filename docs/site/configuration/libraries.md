---
title: Libraries and formats
description: What each library format expects on disk, which metadata is read, and how scanning works.
sidebar: { order: 2 }
---

**Avatar menu → Server → Libraries** (owner only)

A library is a name, a format and a folder relative to the mounted media root (blank means the root
itself). Two libraries cannot share a folder, and a folder cannot be outside the mount. Each library
also carries two defaults: whether channels or shows that appear in it are **private by default** (off
by default, so new content is public), and whether its items **show in the Recent feed** (on by
default for channels and series, off for movies: a film collection is browsed from its own page, and
two thousand films would bury everything else in the feed).

Each library is a card. Drag a card (by its handle on a touch screen), or press the up and down arrow
keys on its handle, to set the order of the header tabs, the promoted tabs in the TV apps, the pickers
and the scan itself.

A change to one library reads that library again, not all of them. Adding or deleting a library, or
giving it another folder or format, re-reads it and any library whose folder overlaps it; the others
are only checked for changed files, which takes seconds. Ticking a box or renaming a library re-reads
nothing. Deleting a library also removes any federated content mapped into it.

Media files: `.mp4`, `.mkv`, `.webm`, `.m4v`. Images: `.jpg`, `.jpeg`, `.png`, `.webp`. Artwork files
named `poster.*` and `fanart.*` (or `banner.jpg`) are recognised in channel, show and movie folders.

## Suggested libraries

On a server with no library yet, this page looks at your media folder by itself and lists, under
**Found in your media folder**, the folders that look like libraries, each with a proposed name and
format. Each row names a few of the things found in that folder, so you can tell what it is, and has
an **in Recent** box that starts ticked for channels and series and unticked for movies. Untick what
you do not want, change a name or a format, and press the add button: the ticked folders become
libraries and one scan starts. Once you have libraries, **Suggest libraries** runs the same look again
and shows only what is not a library yet. Looking only reads your folder, and nothing is added until
you press the button.

While the scan runs, the page shows a ring around the number of videos found so far, the folder being
read, the artwork of titles as they are added, and each library with a bar of its own: how many of its
folders have been read and how many videos were found. The first time libraries
are added to a server, the page takes you to Recent when indexing is done (or to the first library,
when none of them shows in Recent); click anywhere on the page to stay on it instead. A Recent page
with nothing to list says so and links to the libraries.

How a folder is judged:

- By what is inside it, never by its name. The server finds the first video under a folder and looks
  at the files beside it: a `.info.json` sidecar means a channel, `tvshow.nfo` or season folders with
  `SxxExx` files mean a show, `movie.nfo` or a `Name (Year)` folder means a movie. A folder whose
  subfolders are mostly one of those is suggested as a library of that format.
- Libraries can be any number of folders down. With `kids/shows` and `kids/movies`, both are
  suggested and `kids` itself is not.
- A suggestion is **ticked** when at least half the items looked at carry metadata the scan reads.
  Otherwise it is listed unticked with the reason, for example shows whose episodes have no `.nfo`.
- **Left out** names the folders that hold videos but fit no format, with the reason: a mix of kinds
  (a library holds one kind, so give each kind a folder of its own), or only video formats that are
  not listed. Folders with no videos are not mentioned.
- A single channel folder beside other libraries (say `kids/singalong` next to `kids/shows`) is
  offered through its parent: the row is named after the channel (Kids Singalong), its folder is
  `kids`, and it is unticked. Ticking it adds `kids` as a channels library that lists that channel.
  That works because a channels library skips subfolders that are libraries themselves, so
  `kids/shows` and `kids/movies` stay libraries of their own.
- A large folder is judged from a sample of its subfolders, so the counts shown are estimates.

A suggestion is only a starting point: any folder can still be added by hand below, and every
library can be edited afterwards.

## Channels

For creator archives: each immediate subfolder of the library is a channel, keyed by its folder name.
A video is any media file with a sidecar of the same base name ending in `.info.json`, at any depth.
From the sidecar MytView reads the id, title, description, upload date and timestamp, duration, view
and like counts, resolution and frame rate, codecs, tags and categories (merged), chapters and the
original page URL; for the channel, its display name, URL, id and follower count.

A thumbnail is matched case-insensitively: `Title.jpg`, then `Title.mp4.jpg`, then `Title-thumb.jpg`
and similar, then a lone image in the folder. The channel's avatar and banner come from `poster.*` and
`fanart.*` in its folder; without a poster, the tile shows the newest video's thumbnail.

**Support this creator.** Many creators put a tip jar or membership page in their video descriptions.
When the same Patreon, Ko-fi, Buy Me a Coffee, PayPal, Liberapay, GitHub Sponsors, Open Collective,
Tipeee or SubscribeStar page appears in at least three of a channel's videos (or in every video of a
smaller channel), the channel page and its videos show it as a small row of links. If the channel folder
also carries the channel's own description, in a channel-level metadata file written next to the videos
or in the `<plot>` of a `tvshow.nfo`, a page named there is shown straight away, and the channel page
shows that description under its header. Only links to those
platforms' own sites count; a creator's short link on their own domain is not recognised. The links are read
from the descriptions on each scan and point at the creator's own page; MytView fetches nothing,
tracks nothing and takes no part in any payment. Sponsor links and the source site's own tipping
buttons are never shown. The row is a web feature only; the apps do not show it.

## Series

For TV shows in the Kodi/Emby layout: each immediate subfolder is a show, and every media file under
it, at any depth, is an episode, so season folders are welcome but not required. An optional
`tvshow.nfo` supplies the show title, plot, genres (they attach to the show and become the genre chips
on the grid) and the [cast and crew](#cast-and-crew). Each episode reads its own `.nfo` for title, season, episode, air date, plot, the tvdb
id and the stream details (resolution, codec, duration). Without an `.nfo`, season and episode come
from `SxxExx` in the filename and the title from what follows it, with quality tags stripped.

Show art is `poster.*`/`fanart.*` in the show folder; episode thumbnails match like channel
thumbnails. Date-coded numbering (a "season" that is a year and an "episode" in the hundreds) is
treated as a date and the show is listed by date.

:::note
A show folder that also contains `.info.json` sidecars is indexed as a channel, with the same ids it
would get in a channels library. Watch state survives moving such a folder between the two formats.
:::

## Movies

One poster wall per library. Each immediate subfolder is a movie (loose files in the root count too).
The main feature is the largest media file in the folder; files ending in `-trailer` or `-sample` are
skipped, and subfolders are ignored. Metadata comes from `movie.nfo` (or `Name.nfo`): title, year,
premiere date, plot, genres, runtime, collection, the [cast and crew](#cast-and-crew), tmdb/imdb ids
and stream details. Without an `.nfo`, the title and year are parsed from `Name (Year)` or
scene-style `Name.2012.…` names.

Art is `poster.*`/`fanart.*` in the folder, or `Name-poster.*`/`Name-fanart.*`. On cards the fanart
fills the 16:9 slot and the 2:3 poster is used on the wall and the detail page. Genres become tags,
so genre browsing works everywhere; cast and collection feed the related list. Two folders with the
same tmdb or imdb id collide, and the last one scanned wins. "Recently added" uses the date the file
was first seen, not its modification time.

## Cast and crew

A movie's page and a show's page list who is in it: a row of the cast with the part each one plays,
then director, writers, studio, certification and rating. An episode's page shows its show's cast.
All of it is read from the `.nfo` files in your library (`<actor>`, `<director>`, `<credits>`,
`<studio>`, `<mpaa>`, `<ratings>`, and a show's `<status>`), in the order the file gives, up to twenty
cast members. Nothing is searched for online, so a title whose `.nfo` names nobody shows no cast.
Videos in a channels library have no credits.

Every name is a link. It opens that person's page: the movies and shows on your server they are
credited on, newest movies first, with the part they played under each title. People are matched by
name, so two people who share a name share a page. On the web a long cast shows as one row with a
"Show all" control; in the apps the row scrolls sideways.

After upgrading to a version with this feature the next scan reads every movie `.nfo` once more to
pick the credits up. That happens on its own and takes about as long as a first scan of the movies.

### Cast photos

An `.nfo` does not contain the photos. It names each one by its address on an image host (the same
address the tool that wrote the file took it from). **Avatar menu → Server → Libraries → Cast photos**
decides what happens with those addresses:

- **On (the default):** the first time someone opens a title, the server fetches that title's cast
  photos, keeps them in the image cache, and serves its own copies from then on. Browsers and apps
  only ever talk to your server.
- **Off:** the server fetches nothing, and each person is drawn as their initials.

This is the one thing the server reaches out for without you connecting it to something. What the
image host can see is your server's address and which photos it asked for, never who is watching. The
server only fetches over https, only from the image hosts of the common metadata sources (the list
is shown next to the switch), asks for a small size, and follows no redirects. A photo on any other
host, or with no address at all, is drawn as initials. If a fetch fails the server tries again later
on its own.

Photos are kept under `IMAGE_CACHE_DIR` (in `cast/`). With `IMAGE_CACHE_DIR=off` they go to the
system's temporary folder and are fetched again after a restart clears it.

## How scanning works

- A scan runs at start-up and then every `SCAN_INTERVAL` minutes (default 5; 0 disables). It is
  incremental: a sidecar whose modification time is unchanged is skipped, and files that vanished are
  pruned. It runs in the background in small batches, so the site stays responsive.
- A scan lists each folder once and reads several files at once, in the order of the walk. How many
  depends on Node's thread pool: the image sets `UV_THREADPOOL_SIZE` to 16 and a scan uses at most
  half of it, so requests from people watching always have threads of their own. The first index of a
  library on a network disk is mostly waiting for that disk: creator videos carry large sidecars
  (several megabytes each is common), and all of them have to be read once.
- Libraries that have never been indexed are scanned first, and tabs appear as soon as a library has
  items, not when the whole scan ends. A rescan you ask for while one is running queues one follow-up
  rather than being dropped; the timed rescan is skipped instead, since a scan is already looking.
- **The log says what a scan did** (`docker logs mytview`). Every scan logs who asked for it (the
  timer, a library you added, a rescan request) and, for each library, how many items it holds, how
  many it read, how much data that was and how long it took. A scan that runs long adds a line every
  30 seconds with where it is and how fast it is reading, and one for any folder that took more than
  15 seconds. A slow scan is nearly always a slow disk, and these lines show it: a routine rescan
  should read almost nothing.
- Subtitle sidecars are rediscovered on every scan, expired share links are removed at its end, and
  card-size artwork variants are prepared after any scan that found something.
- **Rescan library** in the avatar menu (and pull-to-refresh in the apps) is incremental. **Full
  rescan** on the Server page, and **Scan now** on Libraries, re-read every file.
- **Safety valve:** an incremental scan that finds zero videos where the index holds some, the shape
  of an unmounted share, skips the prune and logs a warning instead of emptying your library. A *full*
  rescan does not have that guard, so do not run one while a mount is missing.
- To force a complete re-parse after a metadata change, stop the server, delete `index.db*` in
  `/data` (never `state.db`), and start it again. Owner choices about visibility survive that,
  because "have I seen this channel before" is kept in the durable database.
- Programmatic: `POST /api/scan` with a session cookie or a bearer token; `?full=1` is owner-only.

**Virtual libraries** have no folder: they are created from the Federation page to hold content
mapped from another server. Their format is inherited from the remote library and locked, and the
scanner never walks them.
