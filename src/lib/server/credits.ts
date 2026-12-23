/**
 * Cast and crew ("credits") for movies and shows, and the photos that go with the cast.
 *
 * WHERE IT COMES FROM: the library's own metadata files. A movie's `.nfo` and a show's `tvshow.nfo`
 * list `<actor>` blocks (name, role, billing order, a photo address) plus director, writers, studio,
 * certification and rating. The indexer stores that as JSON (`videos.credits` for a movie,
 * `channels.credits` for a show); this module turns the stored shape into what clients render.
 * Nothing is looked up anywhere: a title without those tags simply has no credits.
 *
 * THE ONE OUTBOUND REQUEST THIS SERVER MAKES FOR A LIBRARY: cast photos. A metadata file names a
 * photo by address on an image host (measured on the owner's library: image.tmdb.org and
 * artworks.thetvdb.com, nothing else). Showing it means somebody has to fetch it. The apps never
 * do: THIS SERVER fetches the picture once, keeps it on disk (`CAST_ART_DIR`) and serves it from
 * its own address, so a client only ever talks to the server it is signed in to. It happens
 * lazily, when someone opens a title, never at scan time (thousands of films times twenty people
 * would be a rude burst at somebody else's host).
 *
 * The owner can turn the fetching off (`cast_images`, /admin/libraries; DEFAULT ON, owner decision
 * 2026-12-23). Off = no `imageUrl` is published and /cast answers 404; clients draw initials.
 *
 * ONLY KNOWN IMAGE HOSTS, HTTPS ONLY. A metadata file is data, and its addresses are followed by a
 * server that sits inside someone's home network. An address on any other host, or one that is
 * not plain https, is ignored (no photo), so a crafted file cannot make the server call a router
 * or a service on the LAN. Same reasoning as the support-links allowlist (supportlinks.ts).
 *
 * Every decision here (who is listed, in what order, whether a photo exists) is the server's, so
 * every client shows the same answer; clients only lay it out (contract §Credits).
 */
import { createHash } from 'node:crypto';
import { mkdir, rename, stat, writeFile } from 'node:fs/promises';
import type { Stats } from 'node:fs';
import path from 'node:path';
import { CAST_ART_DIR } from './config';
import { db } from './db';
import { appMetaGet, appMetaSet } from './state';
import { signedPath } from './mediaToken';
import type { Credits, PersonCredit, PersonJob } from '$lib/types';

/** What the indexer stores. `thumb` is the address as written in the metadata file: it never
 *  leaves the server (see `publicCredits`). */
export interface StoredCredits {
	cast: { name: string; role: string | null; thumb: string | null }[];
	directors: string[];
	writers: string[];
	studios: string[];
	certification: string | null;
	rating: { value: number; max: number; source: string | null; votes: number | null } | null;
	/** Shows only ("Ended", "Continuing"); a movie's "Released" says nothing. */
	status: string | null;
}

/** How many cast members are kept per title, in billing order. A decision, so it lives here. */
export const CAST_CAP = 20;

// ---------------------------------------------------------------------------------------------
// The owner's switch
// ---------------------------------------------------------------------------------------------

const SETTING = 'cast_images';

/** May this server fetch cast photos from the image hosts metadata files name? Default: yes. */
export function castImagesEnabled(): boolean {
	return appMetaGet(SETTING) !== 'off';
}
export function setCastImages(on: boolean): void {
	appMetaSet(SETTING, on ? null : 'off'); // absent = the default (on)
}

// ---------------------------------------------------------------------------------------------
// Which addresses are followed
// ---------------------------------------------------------------------------------------------

/** Image hosts of the metadata providers library managers write into `.nfo` files. */
export const CAST_IMAGE_HOSTS = new Set([
	'image.tmdb.org',
	'artworks.thetvdb.com',
	'thetvdb.com',
	'www.thetvdb.com',
	'assets.fanart.tv',
	'm.media-amazon.com'
]);

/** The address this server would fetch for a stored photo address, or null when it is not one we
 *  follow. TMDB serves every picture in several sizes by path segment; files usually name the
 *  `original` (often several megabytes), so ask for the 185 px rendition a cast row needs. */
export function castFetchUrl(raw: string | null | undefined): string | null {
	if (!raw) return null;
	let u: URL;
	try {
		u = new URL(raw.trim());
	} catch {
		return null;
	}
	if (u.protocol !== 'https:' || u.username || u.password || u.port) return null;
	if (!CAST_IMAGE_HOSTS.has(u.hostname.toLowerCase())) return null;
	if (u.hostname.toLowerCase() === 'image.tmdb.org') {
		u.pathname = u.pathname.replace(/^\/t\/p\/[^/]+\//, '/t/p/w185/');
	}
	u.hash = '';
	return u.toString();
}

// ---------------------------------------------------------------------------------------------
// Stored → published
// ---------------------------------------------------------------------------------------------

export function parseStoredCredits(json: string | null | undefined): StoredCredits | null {
	if (!json) return null;
	try {
		const c = JSON.parse(json) as StoredCredits;
		return c && Array.isArray(c.cast) ? c : null;
	} catch {
		return null;
	}
}

/** Signed, relative address of the n-th cast member's photo for the item `ownerId`. */
function castImagePath(ownerId: string, n: number): string {
	return signedPath('cast', ownerId).replace('?', `/${n}?`);
}

/** The shape clients get. `ownerId` is the id the photos are served under: the movie's video id or
 *  the show's channel id. Null when there is nothing to show at all. */
export function publicCredits(ownerId: string, stored: StoredCredits | null): Credits | null {
	if (!stored) return null;
	const photos = castImagesEnabled();
	const credits: Credits = {
		cast: stored.cast.map((p, n) => ({
			name: p.name,
			role: p.role,
			imageUrl: photos && castFetchUrl(p.thumb) ? castImagePath(ownerId, n) : null
		})),
		directors: stored.directors ?? [],
		writers: stored.writers ?? [],
		studios: stored.studios ?? [],
		certification: stored.certification ?? null,
		rating: stored.rating ?? null,
		status: stored.status ?? null
	};
	const empty =
		!credits.cast.length &&
		!credits.directors.length &&
		!credits.writers.length &&
		!credits.studios.length &&
		!credits.certification &&
		!credits.rating &&
		!credits.status;
	return empty ? null : credits;
}

/** The stored credits for an id that is a show's CHANNEL id or a movie's VIDEO id (the two id
 *  spaces are disjoint, same as /poster). Also returns the channel whose visibility guards it. */
function storedFor(ownerId: string): { credits: StoredCredits | null; channelId: string } | null {
	const ch = db().prepare('SELECT credits FROM channels WHERE id = ?').get(ownerId) as
		| { credits: string | null }
		| undefined;
	if (ch) return { credits: parseStoredCredits(ch.credits), channelId: ownerId };
	const v = db().prepare('SELECT credits, channel_id FROM videos WHERE id = ?').get(ownerId) as
		| { credits: string | null; channel_id: string }
		| undefined;
	return v ? { credits: parseStoredCredits(v.credits), channelId: v.channel_id } : null;
}

/** Credits for a video's detail page. A movie carries its own. An EPISODE gets its show's: an
 *  episode file rarely lists anyone, and the people on screen are the show's cast (contract
 *  §Credits). It does NOT get the show's rating or status: those describe the show as a whole,
 *  and under an episode's title a score reads as that episode's. A creator-channel video has none. */
export function videoCredits(video: { id: string; channel_id: string; channel_kind?: string }): Credits | null {
	const episode = video.channel_kind === 'series';
	const ownerId = episode ? video.channel_id : video.id;
	const stored = storedFor(ownerId)?.credits ?? null;
	return publicCredits(ownerId, stored && episode ? { ...stored, rating: null, status: null } : stored);
}

/** Credits for a show's own page (series channels only; null for everything else). */
export function channelCredits(channelId: string, raw: string | null | undefined): Credits | null {
	return publicCredits(channelId, parseStoredCredits(raw));
}

// ---------------------------------------------------------------------------------------------
// One person across the library
// ---------------------------------------------------------------------------------------------

/** People are matched by NAME, ignoring case and outer spaces: a metadata file gives nothing
 *  steadier (a per-person id is there in some files and absent in most). Two people who share a
 *  name therefore share a page; that is the documented limit (contract §Credits "People"). */
export const personKey = (name: string): string => name.trim().toLowerCase();

/** What this person did on the title these credits belong to, or null when they are not on it.
 *  Also says how the file spells the name and where their photo is, if it names one we fetch. */
export function creditFor(
	ownerId: string,
	stored: StoredCredits,
	key: string
): { credit: PersonCredit; spelled: string; imageUrl: string | null } | null {
	const jobs: PersonJob[] = [];
	let role: string | null = null;
	let spelled: string | null = null;
	let imageUrl: string | null = null;
	const n = stored.cast.findIndex((p) => personKey(p.name) === key);
	if (n >= 0) {
		jobs.push('cast');
		role = stored.cast[n].role;
		spelled = stored.cast[n].name;
		if (castImagesEnabled() && castFetchUrl(stored.cast[n].thumb)) imageUrl = castImagePath(ownerId, n);
	}
	const director = (stored.directors ?? []).find((d) => personKey(d) === key);
	if (director) jobs.push('director');
	const writer = (stored.writers ?? []).find((w) => personKey(w) === key);
	if (writer) jobs.push('writer');
	if (!jobs.length) return null;
	return { credit: { role, jobs }, spelled: spelled ?? director ?? writer ?? key, imageUrl };
}

// ---------------------------------------------------------------------------------------------
// Fetching and keeping the photos
// ---------------------------------------------------------------------------------------------

const MAX_BYTES = 3 * 1024 * 1024; // a portrait at 185 px is ~10 KB; this only stops a mistake
const FETCH_TIMEOUT_MS = 10_000;
const RETRY_AFTER_MS = 30 * 60_000; // a photo that failed is not asked for again for half an hour
const MAX_CONCURRENT = 4; // a cast row asks for twenty at once; be a polite client of someone's host

type Fetcher = (url: string, init: { signal: AbortSignal; redirect: 'error' }) => Promise<Response>;
let fetcher: Fetcher = (url, init) => fetch(url, init);
/** Tests swap the network out (same seam as fedclient's setFedFetch). */
export function setCastFetch(f: Fetcher | null): void {
	fetcher = f ?? ((url, init) => fetch(url, init));
	failedUntil.clear();
}

// Named by the address's hash, with the address's own image extension so the file server answers
// with the right content type (anything unexpected is treated as a JPEG, which is what these hosts
// serve).
const cachePath = (fetchUrl: string): string => {
	const ext = path.extname(new URL(fetchUrl).pathname).toLowerCase();
	const keep = ['.jpg', '.jpeg', '.png', '.webp'].includes(ext) ? ext : '.jpg';
	return path.join(CAST_ART_DIR, createHash('sha1').update(fetchUrl).digest('hex') + keep);
};

const inflight = new Map<string, Promise<boolean>>();
const failedUntil = new Map<string, number>();
let active = 0;
const waiting: (() => void)[] = [];
async function slot<T>(work: () => Promise<T>): Promise<T> {
	if (active >= MAX_CONCURRENT) await new Promise<void>((r) => waiting.push(r));
	active++;
	try {
		return await work();
	} finally {
		active--;
		waiting.shift()?.();
	}
}

async function download(fetchUrl: string, key: string): Promise<boolean> {
	try {
		const res = await fetcher(fetchUrl, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS), redirect: 'error' });
		if (!res.ok) return false;
		if (!(res.headers.get('content-type') ?? '').toLowerCase().startsWith('image/')) return false;
		const declared = Number(res.headers.get('content-length') ?? 0);
		if (declared > MAX_BYTES) return false;
		const bytes = Buffer.from(await res.arrayBuffer());
		if (bytes.length === 0 || bytes.length > MAX_BYTES) return false;
		await mkdir(CAST_ART_DIR, { recursive: true });
		const tmp = `${key}.${process.pid}.${Math.trunc(Math.random() * 1e9)}.tmp`;
		await writeFile(tmp, bytes);
		await rename(tmp, key); // atomic publish (same as fedart.ts / imagecache.ts)
		return true;
	} catch {
		return false; // offline, timeout, redirect, refused: no photo, the client draws initials
	}
}

async function ensureCached(fetchUrl: string): Promise<string | null> {
	const key = cachePath(fetchUrl);
	try {
		await stat(key);
		return key; // already on disk
	} catch {
		/* not yet */
	}
	if ((failedUntil.get(key) ?? 0) > Date.now()) return null;
	let job = inflight.get(key);
	if (!job) {
		job = slot(() => download(fetchUrl, key))
			.then((ok) => {
				if (ok) failedUntil.delete(key);
				else failedUntil.set(key, Date.now() + RETRY_AFTER_MS);
				return ok;
			})
			.finally(() => inflight.delete(key));
		inflight.set(key, job);
	}
	return (await job) ? key : null;
}

/** The channel whose visibility guards the photos of item `ownerId` (a show's own id, or a movie's
 *  channel); null when the id names nothing. The route checks access with this BEFORE asking for a
 *  photo, so a request without access can never make the server fetch anything. */
export function castOwnerChannel(ownerId: string): string | null {
	return storedFor(ownerId)?.channelId ?? null;
}

/**
 * The cached photo of cast member `n` of item `ownerId`, fetching it on first use. Null when the
 * owner turned photos off, the item or person does not exist, the address is not one we follow, or
 * the fetch failed.
 */
export async function castImage(ownerId: string, n: number): Promise<{ absPath: string; stat: Stats } | null> {
	if (!castImagesEnabled()) return null;
	const fetchUrl = castFetchUrl(storedFor(ownerId)?.credits?.cast[n]?.thumb);
	if (!fetchUrl) return null;
	const p = await ensureCached(fetchUrl);
	return p ? { absPath: p, stat: await stat(p) } : null;
}
