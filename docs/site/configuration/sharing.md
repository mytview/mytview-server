---
title: Sharing and privacy
description: Channel visibility is access control; hide-from-my-feed is a personal filter. Which to use when.
sidebar: { order: 4 }
---

**Avatar menu → Server → Sharing** (owner only)

Two independent tools exist, and it matters which one you reach for.

## Channel visibility: access control

Every channel, show and movie collection is **public** (visible to every account) or **private**
(visible to the owner and to the people ticked next to it). This is real access control: a private
channel is missing from feeds, search, tags, related lists and counts for anyone not granted, and a
direct link to it, its videos, its artwork or its files answers 404. Share links are the one
deliberate exception: a share grants its single video to whoever holds the link.

The page is a grid: one row per library, one column per person and one per federated server. Changes
save as you tick.

### A whole library

The boxes on a library's own row are for all of it:

- **Priv** makes the library private: every channel or show in it, and whatever arrives in it later.
  It is the same setting as the library's **private by default** switch on the Libraries page, so the
  two always agree.
- A **person** ticked there sees everything private in that library, now and later. A show that
  arrives next month is theirs without another visit to this page.
- A **federated server** ticked there receives the whole library, now and later.

A dash in a box means "some of it": some channels are private and others are not, or a person has a
few channels ticked one by one and not the whole library. Ticking a dash makes it the whole.

Unticking a person or a server takes them out of the library altogether: the whole-library share
and any channels you had ticked for them one by one. The page asks first when there are such ticks.
Unticking **Priv** makes everything in the library public, asks first, and clears the ticks in that
library, so a library made private again later starts with nobody.

A movies library is one collection, so it is one row with nothing to open.

### One channel at a time

Open a library to see its channels or shows. Ticking **Priv** makes that row private; the person
columns are only active on private rows. Making a channel public again clears its ticks. A person who
has the whole library shows as ticked and locked on every row of it.

### Everything at once

*all* and *none* under **Priv** make every library private (keeping the ticks) or public (asks first,
and clears every tick). *all* under a person shares every library with them, now and later; *none*
removes them from everything. Filters narrow the rows by name, private or public, or a single person.

The **private by default** setting of a library is applied to a channel once, the first time it is
ever seen, and never overrides a choice you made afterwards, even across index rebuilds.

## Hide from my feed: a personal filter

On any channel or show page, **hide from my feed** removes it from your own Recent feed, search
results, tag pages and related lists. It is per person, it is not access control (the channel stays
reachable by link and in its library tab), and it is reversed from the same place.

Movie collections have no per-person hide; the library-level **show in Recent** switch is the tool
there, and it too leaves search and tags untouched.
