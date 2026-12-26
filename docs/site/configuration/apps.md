---
title: The apps
description: What the native apps need and how offline downloads work.
sidebar: { order: 12 }
---

The web player ships with the server. The native apps are separate products by the same author, and
they are free: iPhone, iPad and Apple TV on the App Store; Android phones, tablets and Google TV on
Google Play; Samsung TV on the Samsung store (waiting for Samsung's review; until it is listed, the
[source and a build-and-sideload guide](https://github.com/mytview/mytview-tizen) are the temporary
way onto a Samsung TV). Each needs only the server address, exactly as you reach
it in a browser, and the same account. They read the server's capability list, so a feature the server
lacks simply does not show.

- **Offline downloads** on iPhone and iPad (Android following): a download is either the original
  file or a live remux in the format the device plays, kept only on the device; the server never
  records what a device holds, and downloads are paced so they never crowd out someone watching.
  Following a show keeps the next unwatched episodes on the device. If a copy turns out to be
  incomplete, the app notices when playback runs out before the end: it carries on from the server
  when that is reachable, does not mark the video watched, and downloads the copy again by itself.
- **Settings** in the apps hold the per-person autoplay and still-watching preferences, which the web
  player also honours.

Third-party clients are welcome: the client contract is documented in the
[server repository](https://github.com/mytview/mytview-server/blob/main/docs/api.md).
