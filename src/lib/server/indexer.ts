/**
 * Read-only indexer.
 *
 * Walks each configured library under MEDIA_ROOT and upserts the result into SQLite. Three library
 * formats, dispatched by `resolveLibraries()`:
 *   - channels: every `.info.json` with a sibling media file (ytdl-sub style) → channels of videos.
 *   - series:   every media file with a sibling Kodi/Emby `.nfo` (or a bare `SxxExx` filename), plus
 *               local poster/fanart/`-thumb.jpg` images (*arr style) → series of season/episode rows.
 *   - movies:   `Name (Year)/` folders with a `movie.nfo` + poster/fanart (Radarr/Kodi style) → ONE
 *               synthetic channel (`kind='movies'`, named after the library) holding every movie.
 * Series/movies reuse the `channels`/`videos` tables: a series is a channel (`kind='series'`), an
 * episode is a video carrying `season_number`/`episode_number`; a movie is a video carrying `year` +
 * `poster_path` (its `thumb_path` holds the FANART so movie cards stay 16:9 in the Recent feed).
 *
 * Incremental (unchanged sidecar mtime → skipped) and prunes rows whose files vanished. Nothing here
 * mutates the library. The walk is **async + batched**: ALL filesystem I/O goes through `fs.promises`
 * (the libuv pool — a slow disk/NAS stat parks a worker thread, never the event loop), sqlite writes
 * stay synchronous but are committed in small transactions with an explicit yield between batches, and
 * the prune deletes in chunks — so a scan never freezes the server, no matter how big or slow the
 * library is. Keep it that way: a single stray `*Sync` fs call in a hot loop reintroduces the
 * UI-goes-sluggish-during-scan bug this layout exists to prevent.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import { MEDIA_ROOT } from './config';
import { db } from './db';
import { resolveLibraries, type Library, type Reread } from './libraries';
import { gcShares } from './share';
import { applyNewChannelDefault } from './visibility';
import { warmImage } from './imagecache';
import { resolveInMediaRoot } from './files';
import { findSubtitles } from './subtitles';
import { refreshSupportLinks } from './supportlinks';
import { CAST_CAP, type StoredCredits } from './credits';

/**
 * Revision of what the PARSERS extract from a metadata file. Bump it when a parser starts reading
 * something new from files that are already indexed, and say here which formats must be re-read.
 * The scan compares it with the number stored in index.db (`PRAGMA user_version`) and, when the
 * index is older, re-reads those files ONCE even though their mtime has not moved; then it stores
 * the new number. Without this an upgrade leaves every existing title without the new field until
 * its file happens to change, or until someone knows to ask for a full rescan.
 *   1 (2026-12-23): movie `.nfo` files, for `videos.credits` (cast and crew).
 * Shows need no entry for that: tvshow.nfo is re-read on every scan.
 */
export const INDEX_PARSE_REV = 1;

export const MEDIA_EXTS = ['.mp4', '.mkv', '.webm', '.m4v'];
const THUMB_EXTS = ['.jpg', '.jpeg', '.png', '.webp'];
const POSTER_NAMES = ['poster.jpg', 'poster.png', 'poster.webp'];
const FANART_NAMES = ['fanart.jpg', 'fanart.png', 'fanart.webp', 'banner.jpg'];
export const INFO_SUFFIX = '.info.json';
export const NFO_SUFFIX = '.nfo';
const BATCH = 25; // files processed between event-loop yields
const SUB_CHUNK = 200; // videos whose subtitle rows are rewritten per transaction (syncSubtitles)

const rel = (p: string): string => path.relative(MEDIA_ROOT, p);
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
const fsp = fs.promises;

/**
 * Copies set aside as DUPLICATES: another file with the same content id owns the row (the rule is
 * at `claim` in scan()). Keyed by the metadata file's path and kept between scans, so a duplicate
 * is not opened again every five minutes. In memory only: after a restart each is read once more.
 */
const shadowedCopies = new Map<string, { id: string; mtime: number }>();

/** Does path `a` sort before path `b`, folder by folder, the way a sorted file listing shows them
 *  ("Sintel (2010)" before "Sintel (2010) 4K"; as one string the space would sort before the slash). */
function pathSortsFirst(a: string, b: string): boolean {
	const as = a.split(path.sep);
	const bs = b.split(path.sep);
	for (let i = 0; i < Math.min(as.length, bs.length); i++) {
		if (as[i] !== bs[i]) return as[i] < bs[i];
	}
	return as.length < bs.length;
}

async function isFile(p: string): Promise<boolean> {
	try {
		return (await disk(() => fsp.stat(p))).isFile();
	} catch {
		return false;
	}
}

// --- one listing per folder per scan, and several items read at once ---------------------------
//
// Measured on the owner's library over NFS (2026-12-24): a scan spends about 95% of its time waiting
// on file operations, not parsing. Two things were wasteful: the same folder was listed again for
// every video in it (a thumbnail lookup per video, then once more for subtitles), and files were
// opened strictly one after another although a network disk answers several requests at once about
// three times as fast as one at a time. Hence the tools below. None changes WHAT is read or what a
// row holds: tests/scan-readahead.test.ts compares the index row for row.

/**
 * How many file operations a scan has with the disk at once. They run on Node's thread pool (4
 * threads unless UV_THREADPOOL_SIZE says otherwise; scripts/start.mjs raises it to 16), which also
 * serves every request that touches a file. The scan takes at most half of it, so a scan never
 * leaves a viewer's request waiting behind eight slow reads from a NAS. Without the larger pool
 * that is 2.
 */
export function scanReadAhead(): number {
	const pool = parseInt(process.env.UV_THREADPOOL_SIZE ?? '', 10);
	return Math.max(2, Math.min(8, Math.floor((Number.isFinite(pool) && pool > 0 ? pool : 4) / 2)));
}

/**
 * The gate every file operation of a scan goes through: at most `scanReadAhead()` of them are with
 * the disk at any moment, the rest wait their turn in order. This, not the number of items being
 * prepared, is what keeps the promise above, so `op` must be ONE operation (or one open-read-close)
 * and must never call `disk` itself: a waiting operation inside a running one could wait forever.
 */
let diskBusy = 0;
const diskQueue: (() => void)[] = [];
/** What the scan in flight has asked of the disk so far, for the log: when a scan is slow, the
 *  first question is how much it read and how fast. Reset when a scan starts. */
const diskStats = { ops: 0, files: 0, bytes: 0 };
async function disk<T>(op: () => Promise<T>): Promise<T> {
	diskStats.ops++;
	if (diskBusy >= scanReadAhead()) await new Promise<void>((go) => diskQueue.push(go));
	else diskBusy++;
	try {
		return await op();
	} finally {
		const next = diskQueue.shift();
		if (next) next(); // the turn passes straight on: the count does not move
		else diskBusy--;
	}
}

const secs = (ms: number): string => (Math.round(ms / 100) / 10).toFixed(1);
function byteSize(n: number): string {
	if (n >= 1e9) return (n / 1e9).toFixed(1) + ' GB';
	if (n >= 1e6) return (n / 1e6).toFixed(n >= 1e8 ? 0 : 1) + ' MB';
	return Math.round(n / 1e3) + ' KB';
}
/** A top-level folder (a channel, a show) that takes this long gets a line of its own in the log. */
const SLOW_FOLDER_MS = 15_000;
/** While a scan runs, one line this often saying where it is and how fast it is reading. */
const HEARTBEAT_MS = 30_000;

/** What one `readdir` returned, kept for the length of one scan. */
interface Listing {
	/** name → 'f' regular file, 'd' directory, 'l' symlink, 'o' anything else; in directory order. */
	kind: Map<string, 'f' | 'd' | 'l' | 'o'>;
	names?: string[];
	folded?: Set<string>;
	images?: { name: string; stem: string }[];
}
/** Lists a folder, once per scan (null: it could not be read). `warm` starts listing folders the
 *  walk is about to enter, so it does not have to wait for them one after another (a library with
 *  a folder per video is otherwise held to the pace of one listing at a time). */
type Lister = ((dir: string) => Promise<Listing | null>) & { warm: (dirs: string[]) => void };

async function readListing(dir: string): Promise<Listing | null> {
	let entries: fs.Dirent[];
	try {
		entries = await disk(() => fsp.readdir(dir, { withFileTypes: true }));
	} catch {
		return null;
	}
	const kind: Listing['kind'] = new Map();
	for (const e of entries) {
		kind.set(e.name, e.isFile() ? 'f' : e.isDirectory() ? 'd' : e.isSymbolicLink() ? 'l' : 'o');
	}
	return { kind };
}

/** Folders remembered by one scan. Past this the rest are simply listed each time they are asked
 *  for, as before: the cache is a saving, never a requirement. */
const LISTING_CAP = 50_000;

function scanLister(): Lister {
	const cache = new Map<string, Promise<Listing | null>>();
	const list = (dir: string): Promise<Listing | null> => {
		let hit = cache.get(dir);
		if (!hit) {
			hit = readListing(dir);
			if (cache.size < LISTING_CAP) cache.set(dir, hit);
		}
		return hit;
	};
	return Object.assign(list, {
		warm: (dirs: string[]): void => {
			// Only while results are kept: past the cap a listing made early would be made twice.
			for (const dir of dirs) if (cache.size < LISTING_CAP && !cache.has(dir)) void list(dir);
		}
	});
}

/** How many folders ahead of the walk are listed early (`Lister.warm`). */
const WARM_AHEAD = 4;

const listedNames = (l: Listing): string[] => (l.names ??= [...l.kind.keys()]);
/** One spelling for names that differ only in letter case or in how accents are encoded. */
const fold = (name: string): string => name.normalize('NFC').toLowerCase();

/**
 * Is `dir/name` a regular file? Answered from the folder's listing. The disk is still asked, exactly
 * as it was before listings were kept, in the cases where the listing cannot say: a symlink, a folder
 * that could not be listed, and a name the listing holds only in another letter case or accent
 * encoding (a disk that ignores those differences would open it; one that does not, will not).
 */
async function fileIn(ls: Lister, dir: string, name: string): Promise<boolean> {
	const l = await ls(dir);
	if (!l) return isFile(path.join(dir, name));
	const k = l.kind.get(name);
	if (k === 'f') return true;
	if (k === 'l') return isFile(path.join(dir, name));
	if (k !== undefined) return false;
	l.folded ??= new Set(listedNames(l).map(fold));
	return l.folded.has(fold(name)) ? isFile(path.join(dir, name)) : false;
}

async function firstExisting(ls: Lister, dir: string, names: string[]): Promise<string | null> {
	for (const name of names) {
		if (await fileIn(ls, dir, name)) return path.join(dir, name);
	}
	return null;
}

/**
 * Locate a video's thumbnail, tolerating the naming variations different sources
 * produce. Case-insensitive, in priority order:
 * `<base>.<img>`, `<mediafile>.<img>` (Title.mp4.jpg), `<base>…​.<img>` (Title-thumb.jpg),
 * else the lone image in the dir.
 */
async function findThumb(ls: Lister, parent: string, base: string, mediaName: string): Promise<string | null> {
	const l = await ls(parent);
	if (!l) return null;
	const images = (l.images ??= listedNames(l)
		.filter((n) => THUMB_EXTS.includes(path.extname(n).toLowerCase()))
		.map((n) => ({ name: n, stem: n.slice(0, n.length - path.extname(n).length).toLowerCase() })));
	if (images.length === 0) return null;
	const baseL = base.toLowerCase();
	const mediaL = mediaName.toLowerCase();
	const pick =
		images.find((i) => i.stem === baseL) ??
		images.find((i) => i.stem === mediaL) ??
		images.find((i) => i.stem.startsWith(baseL)) ??
		(images.length === 1 ? images[0] : undefined);
	return pick ? path.join(parent, pick.name) : null;
}

/**
 * Prepare several items at once with `gather` and hand the results back IN THE ORDER OF `source`.
 * `gather` is the part of an item that only waits on the disk (stat, list, read); everything that
 * decides something (who owns an id, what is written, the counters) stays with the caller, which
 * sees one item at a time in the same order as when files were read one by one. That order is what
 * the same-id-twice rule depends on (`claim` in scan()), so do not turn this into "whichever
 * finishes first".
 *
 * Up to `window` items are being prepared or wait for their turn. It is wider than the number of
 * disk operations allowed at once (`disk`), because results are taken in order: while a 40 MB file
 * at the front is still being read, the small ones behind it finish and would otherwise leave the
 * disk idle. What finished results hold in memory is bounded separately: once they weigh more than
 * `maxHeld` (bytes, by `weigh`), nothing new is started until the caller has taken some.
 */
async function* readAhead<T, R>(
	source: Iterable<T> | AsyncIterable<T>,
	limits: { window: number; maxHeld: number; weigh: (result: R) => number },
	gather: (item: T) => Promise<R>
): AsyncGenerator<R> {
	const items =
		Symbol.asyncIterator in source ? source[Symbol.asyncIterator]() : (source as Iterable<T>)[Symbol.iterator]();
	const slots: { result: Promise<R>; weight: number }[] = [];
	let held = 0;
	let more = true;
	for (;;) {
		while (more && slots.length < limits.window && (slots.length === 0 || held < limits.maxHeld)) {
			const next = await items.next();
			if (next.done) {
				more = false;
				break;
			}
			const slot = { result: gather(next.value), weight: 0 };
			slot.result.then(
				(r) => {
					slot.weight = limits.weigh(r);
					held += slot.weight;
				},
				() => {} // surfaced when its turn comes; never an unhandled rejection if the caller stops early
			);
			slots.push(slot);
		}
		const head = slots.shift();
		if (!head) return;
		const result = await head.result;
		held -= head.weight;
		yield result;
	}
}

/** Finished-but-not-yet-handled metadata a scan may hold in memory (see `readAhead`). */
const HELD_BYTES = 64 * 1024 * 1024;

function toTimestamp(info: Record<string, unknown>): number | null {
	const ts = info.timestamp;
	if (typeof ts === 'number' && Number.isFinite(ts)) return Math.trunc(ts);
	const ud = info.upload_date;
	if (typeof ud === 'string' && /^\d{8}$/.test(ud)) {
		const y = +ud.slice(0, 4);
		const mo = +ud.slice(4, 6);
		const d = +ud.slice(6, 8);
		return Math.trunc(Date.UTC(y, mo - 1, d) / 1000);
	}
	return null;
}

const asInt = (v: unknown): number | null =>
	typeof v === 'number' && Number.isFinite(v) ? Math.trunc(v) : null;
const asStr = (v: unknown): string | null => (typeof v === 'string' ? v : null);

type Row = Record<string, string | number | null>;

function buildVideoRow(
	info: Record<string, unknown>,
	id: string,
	channelId: string,
	media: string,
	thumb: string | null,
	infoPath: string,
	mtime: number
): Row {
	return {
		id,
		channel_id: channelId,
		season_number: null,
		episode_number: null,
		year: null,
		poster_path: null,
		credits: null,
		title: asStr(info.title) ?? asStr(info.fulltitle) ?? path.parse(media).name,
		description: asStr(info.description),
		upload_date: asStr(info.upload_date),
		timestamp: toTimestamp(info),
		duration: asInt(info.duration),
		view_count: asInt(info.view_count),
		like_count: asInt(info.like_count),
		width: asInt(info.width),
		height: asInt(info.height),
		fps: typeof info.fps === 'number' && Number.isFinite(info.fps) ? info.fps : null,
		vcodec: asStr(info.vcodec),
		acodec: asStr(info.acodec),
		// Uploader tags + YouTube's own `categories` (a fixed ~15-value taxonomy, e.g. "Science &
		// Technology") — folding categories in gives channel videos a genre-ish axis through the
		// existing /tag browsing for free. Deduped; both are plain user-visible tags.
		tags: JSON.stringify([
			...new Set([
				...(Array.isArray(info.tags) ? info.tags : []),
				...(Array.isArray(info.categories) ? info.categories : [])
			])
		]),
		chapters: JSON.stringify(Array.isArray(info.chapters) ? info.chapters : []),
		webpage_url: asStr(info.webpage_url),
		video_path: rel(media),
		thumb_path: thumb ? rel(thumb) : null,
		info_path: rel(infoPath),
		mtime
	};
}

const VIDEO_COLUMNS = [
	'id', 'channel_id', 'season_number', 'episode_number', 'year', 'poster_path', 'credits', 'title', 'description',
	'upload_date', 'timestamp', 'duration', 'view_count', 'like_count', 'width',
	'height', 'fps', 'vcodec', 'acodec', 'tags', 'chapters', 'webpage_url',
	'video_path', 'thumb_path', 'info_path', 'mtime'
];

/** A listing's regular files and its subfolders, each sorted (a symlink is neither, as before). */
function filesAndDirs(l: Listing): { files: string[]; dirs: string[] } {
	const files: string[] = [];
	const dirs: string[] = [];
	for (const [name, k] of l.kind) {
		if (k === 'f') files.push(name);
		else if (k === 'd') dirs.push(name);
	}
	return { files: files.sort(), dirs: dirs.sort() };
}

/** Recursively yield every *.info.json path under a dir, dirs & files sorted. */
async function* walkInfo(ls: Lister, dir: string): AsyncGenerator<string> {
	const l = await ls(dir);
	if (!l) return;
	const { files, dirs } = filesAndDirs(l);
	for (const f of files) if (f.endsWith(INFO_SUFFIX)) yield path.join(dir, f);
	for (let i = 0; i < dirs.length; i++) {
		ls.warm(dirs.slice(i + 1, i + 1 + WARM_AHEAD).map((d) => path.join(dir, d)));
		yield* walkInfo(ls, path.join(dir, dirs[i]));
	}
}

/** Recursively yield every media file under a dir (series episodes), dirs & files sorted. */
async function* walkMedia(ls: Lister, dir: string): AsyncGenerator<string> {
	const l = await ls(dir);
	if (!l) return;
	const { files, dirs } = filesAndDirs(l);
	for (const f of files) if (MEDIA_EXTS.includes(path.extname(f).toLowerCase())) yield path.join(dir, f);
	for (let i = 0; i < dirs.length; i++) {
		ls.warm(dirs.slice(i + 1, i + 1 + WARM_AHEAD).map((d) => path.join(dir, d)));
		yield* walkMedia(ls, path.join(dir, dirs[i]));
	}
}

// --- series: Kodi/Emby .nfo parsing (dep-free — the fields are flat, controlled *arr output) --------

function decodeXml(s: string): string {
	return s
		.replace(/&lt;/g, '<')
		.replace(/&gt;/g, '>')
		.replace(/&quot;/g, '"')
		.replace(/&apos;/g, "'")
		.replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n))
		.replace(/&amp;/g, '&'); // last, so a literal "&amp;amp;" doesn't double-decode
}

/** Text of the first <name>…</name> (any attributes tolerated), XML-entity-decoded. */
function xmlTag(xml: string, name: string): string | null {
	const m = xml.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, 'i'));
	return m ? decodeXml(m[1].trim()) : null;
}

/** <uniqueid type="tvdb" …>VALUE</uniqueid> for a given provider type. */
function xmlUniqueId(xml: string, type: string): string | null {
	const m = xml.match(new RegExp(`<uniqueid\\b[^>]*\\btype="${type}"[^>]*>([^<]+)</uniqueid>`, 'i'));
	return m ? m[1].trim() : null;
}

// Encoder/marketing names in NFOs → canonical codec ids (so the compat gate reasons consistently).
const V_CODEC: Record<string, string> = {
	x264: 'h264', avc: 'h264', h264: 'h264', x265: 'hevc', h265: 'hevc', hevc: 'hevc',
	vp9: 'vp9', vp09: 'vp9', av1: 'av1', av01: 'av1', mpeg2: 'mpeg2', xvid: 'mpeg4'
};
const A_CODEC: Record<string, string> = {
	eac3: 'eac3', ac3: 'ac3', aac: 'aac', dts: 'dts', truehd: 'truehd', flac: 'flac',
	opus: 'opus', mp3: 'mp3', vorbis: 'vorbis'
};
function normCodec(raw: string | null, map: Record<string, string>): string | null {
	if (!raw) return null;
	const key = raw.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().split(' ')[0];
	return map[key] ?? key;
}

interface EpisodeMeta {
	title: string | null;
	season: number | null;
	episode: number | null;
	aired: string | null;
	plot: string | null;
	tvdbId: string | null;
	width: number | null;
	height: number | null;
	vcodec: string | null;
	acodec: string | null;
	duration: number | null;
	fps: number | null;
}

const intOf = (s: string | null): number | null => (s && /^-?\d+$/.test(s) ? parseInt(s, 10) : null);

/** width/height/codecs/duration/fps from a Kodi `<streamdetails>` block — episode and movie NFOs
 *  share the exact structure, so both parsers spread this. */
function streamMeta(xml: string): {
	width: number | null;
	height: number | null;
	vcodec: string | null;
	acodec: string | null;
	duration: number | null;
	fps: number | null;
} {
	const video = xml.match(/<video>([\s\S]*?)<\/video>/i)?.[1] ?? '';
	const audio = xml.match(/<audio>([\s\S]*?)<\/audio>/i)?.[1] ?? '';
	const fpsRaw = xmlTag(video, 'framerate');
	return {
		width: intOf(xmlTag(video, 'width')),
		height: intOf(xmlTag(video, 'height')),
		vcodec: normCodec(xmlTag(video, 'codec'), V_CODEC),
		acodec: normCodec(xmlTag(audio, 'codec'), A_CODEC),
		duration: intOf(xmlTag(video, 'durationinseconds')),
		fps: fpsRaw && Number.isFinite(+fpsRaw) ? Math.round(+fpsRaw * 1000) / 1000 : null
	};
}

function parseEpisodeNfo(xml: string): EpisodeMeta {
	return {
		title: xmlTag(xml, 'title'),
		season: intOf(xmlTag(xml, 'season')),
		episode: intOf(xmlTag(xml, 'episode')),
		aired: xmlTag(xml, 'aired'),
		plot: xmlTag(xml, 'plot'),
		tvdbId: xmlUniqueId(xml, 'tvdb'),
		...streamMeta(xml)
	};
}

// Fallback when a media file has no sibling .nfo: pull SxxExx + a title from the filename.
export const SXXEXX = /\bS(\d{1,4})E(\d{1,4})\b/i;
// Separator-tolerant ([-. ] not just space: scene names are dot-separated) and end-anchored-or-more,
// so `Some.Movie.1080p` and `Title WEBDL-1080p …` both strip from the first quality token on.
const QUALITY_TAG =
	/[\s.-]+(?:WEB[-.]?DL|WEB[-.]?Rip|Blu[-.]?Ray|BDRip|BRRip|HDTV|DVDRip|REMUX|1080p|720p|2160p|480p)(?:[-.\s].*)?$/i;
function parseEpisodeFilename(base: string): { season: number | null; episode: number | null; title: string | null } {
	const m = base.match(SXXEXX);
	if (!m || m.index == null) return { season: null, episode: null, title: null };
	let title = base.slice(m.index + m[0].length).replace(/^\s*-\s*/, '').replace(QUALITY_TAG, '').trim();
	return { season: parseInt(m[1], 10), episode: parseInt(m[2], 10), title: title || null };
}

function airedToTs(aired: string | null): number | null {
	const m = aired?.match(/^(\d{4})-(\d{2})-(\d{2})/);
	return m ? Math.trunc(Date.UTC(+m[1], +m[2] - 1, +m[3]) / 1000) : null;
}

/** Is the file named by `fname` a different episode from the one at `holderPath`? Decided by the
 *  season and episode numbers in the two file names; unknown numbers count as the same episode. */
function isAnotherEpisode(holderPath: string, fname: { season: number | null; episode: number | null }): boolean {
	const h = parseEpisodeFilename(path.parse(holderPath).name);
	if (h.season == null || h.episode == null || fname.season == null || fname.episode == null) return false;
	return h.season !== fname.season || h.episode !== fname.episode;
}

/** Stable, URL-safe fallback id for an episode/movie with no provider uniqueid — keyed off its path. */
function pathId(relPath: string): string {
	return 'ep-' + crypto.createHash('sha1').update(relPath).digest('hex').slice(0, 16);
}

// --- movies: Kodi/Radarr <movie> .nfo + `Name (Year)` folders --------------------------------------

export const MOVIE_NFO = 'movie.nfo';
/** Trailers/samples living beside the main file are not the movie (Radarr writes `<base>-trailer`). */
export const NON_FEATURE = /(^|[-. ])(trailer|sample)$/i;

/** Every `<name>…</name>` occurrence, entity-decoded — Kodi lists genres as repeated `<genre>` tags. */
function xmlTags(xml: string, name: string): string[] {
	const out: string[] = [];
	const re = new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, 'gi');
	for (const m of xml.matchAll(re)) {
		const v = decodeXml(m[1].trim());
		if (v) out.push(v);
	}
	return out;
}

interface MovieMeta {
	title: string | null;
	year: number | null;
	premiered: string | null; // yyyy-mm-dd
	plot: string | null;
	genres: string[];
	/** Top-billed cast (≤5, by <order>) + director(s) — relatedness signals, not display data. */
	people: string[];
	/** Cast and crew for DISPLAY (credits.ts), null when the file lists none. Separate from `people`,
	 *  which stays the short list the Related ranking was tuned on. */
	credits: StoredCredits | null;
	/** Kodi <set> collection name (franchise membership) — the strongest relatedness signal. */
	setName: string | null;
	runtimeMin: number | null; // <runtime> minutes — fallback when streamdetails has no duration
	tmdbId: string | null;
	imdbId: string | null;
	width: number | null;
	height: number | null;
	vcodec: string | null;
	acodec: string | null;
	duration: number | null;
	fps: number | null;
}

/** Top-billed cast: `<actor>` blocks sorted by `<order>` (document order when absent), first `cap`. */
function movieActors(xml: string, cap = 5): string[] {
	const blocks = [...xml.matchAll(/<actor(?:\s[^>]*)?>([\s\S]*?)<\/actor>/gi)].map((m) => m[1]);
	const named = blocks
		.map((b, i) => ({ name: xmlTag(b, 'name'), order: intOf(xmlTag(b, 'order')) ?? i }))
		.filter((a): a is { name: string; order: number } => !!a.name);
	named.sort((a, b) => a.order - b.order);
	return named.slice(0, cap).map((a) => a.name);
}

// What a rating's `name` attribute means to a person. A SERVER decision so every client prints the
// same word; an unknown source is shown as written.
const RATING_SOURCES: Record<string, string> = {
	imdb: 'IMDb',
	themoviedb: 'TMDB',
	tmdb: 'TMDB',
	tvdb: 'TheTVDB',
	thetvdb: 'TheTVDB',
	trakt: 'Trakt',
	metacritic: 'Metacritic',
	tomatometerallcritics: 'Rotten Tomatoes',
	rottentomatoes: 'Rotten Tomatoes'
};
const round1 = (n: number): number => Math.round(n * 10) / 10;

/** The rating to show: the entry a `<ratings>` block marks default, else its first, else a bare
 *  top-level `<rating>` (what tvshow.nfo files carry). Zero and non-numbers mean "no rating". */
function parseRating(top: string): StoredCredits['rating'] {
	const block = top.match(/<ratings>([\s\S]*?)<\/ratings>/i)?.[1];
	if (block) {
		const entries = [...block.matchAll(/<rating\b([^>]*)>([\s\S]*?)<\/rating>/gi)]
			.map((m) => {
				const attr = (n: string): string | null => m[1].match(new RegExp(`\\b${n}="([^"]*)"`, 'i'))?.[1] ?? null;
				const source = attr('name');
				return {
					source: source ? (RATING_SOURCES[source.toLowerCase()] ?? source) : null,
					max: Number(attr('max') ?? 10),
					isDefault: attr('default') === 'true',
					value: Number(xmlTag(m[2], 'value')),
					votes: intOf(xmlTag(m[2], 'votes'))
				};
			})
			.filter((e) => Number.isFinite(e.value) && e.value > 0 && Number.isFinite(e.max) && e.max > 0);
		const pick = entries.find((e) => e.isDefault) ?? entries[0];
		if (pick) return { value: round1(pick.value), max: pick.max, source: pick.source, votes: pick.votes };
	}
	const rest = top.replace(/<ratings>[\s\S]*?<\/ratings>/gi, '');
	const plain = Number(xmlTag(rest, 'rating'));
	return Number.isFinite(plain) && plain > 0
		? { value: round1(plain), max: 10, source: null, votes: intOf(xmlTag(rest, 'votes')) }
		: null;
}

/**
 * Cast and crew from a movie's `.nfo` or a show's `tvshow.nfo` (credits.ts has the shape and the
 * reasons). Cast is in billing order (`<order>`, else the order written) and capped; everything
 * else is read from OUTSIDE the `<actor>` blocks, so a person's `<name>` or `<thumb>` can never be
 * taken for a title-level tag. Null when the file lists none of it.
 */
export function parseCredits(xml: string, isShow: boolean): StoredCredits | null {
	const actorRe = /<actor(?:\s[^>]*)?>([\s\S]*?)<\/actor>/gi;
	const cast = [...xml.matchAll(actorRe)]
		.map((m, i) => ({
			name: xmlTag(m[1], 'name'),
			role: xmlTag(m[1], 'role') || null,
			thumb: xmlTag(m[1], 'thumb') || null,
			order: intOf(xmlTag(m[1], 'order')) ?? i
		}))
		.filter((a): a is { name: string; role: string | null; thumb: string | null; order: number } => !!a.name)
		.sort((a, b) => a.order - b.order)
		.slice(0, CAST_CAP)
		.map(({ name, role, thumb }) => ({ name, role, thumb }));
	const top = xml.replace(actorRe, '');
	const uniq = (list: string[]): string[] => [...new Set(list.map((s) => s.trim()).filter(Boolean))];
	// "Rated PG-13" and "US:PG-13 / DE:12" are both in the wild: keep the first certificate, bare.
	const certification =
		(xmlTag(top, 'mpaa') ?? '')
			.split('/')[0]
			.replace(/^\s*rated\s+/i, '')
			.replace(/^\s*[A-Za-z]{2}:/, '')
			.trim() || null;
	const credits: StoredCredits = {
		cast,
		directors: uniq(xmlTags(top, 'director')),
		writers: uniq([...xmlTags(top, 'credits'), ...xmlTags(top, 'writer')]),
		studios: uniq(xmlTags(top, 'studio')).slice(0, 3),
		certification,
		rating: parseRating(top),
		status: isShow ? xmlTag(top, 'status') || null : null
	};
	const empty =
		!cast.length &&
		!credits.directors.length &&
		!credits.writers.length &&
		!credits.studios.length &&
		!certification &&
		!credits.rating &&
		!credits.status;
	return empty ? null : credits;
}

function parseMovieNfo(xml: string): MovieMeta {
	const premiered = xmlTag(xml, 'premiered');
	// <set> is either a block with an inner <name> (modern Kodi/Radarr) or bare text (older writers).
	const setBlock = xmlTag(xml, 'set');
	const setName = setBlock ? (xmlTag(setBlock, 'name') ?? (setBlock.includes('<') ? null : setBlock)) : null;
	return {
		title: xmlTag(xml, 'title'),
		year: intOf(xmlTag(xml, 'year')) ?? (premiered ? intOf(premiered.slice(0, 4)) : null),
		premiered,
		plot: xmlTag(xml, 'plot') ?? xmlTag(xml, 'outline'),
		genres: xmlTags(xml, 'genre'),
		people: [...new Set([...movieActors(xml), ...xmlTags(xml, 'director')])],
		credits: parseCredits(xml, false),
		setName,
		runtimeMin: intOf(xmlTag(xml, 'runtime')),
		tmdbId: xmlUniqueId(xml, 'tmdb'),
		imdbId: xmlUniqueId(xml, 'imdb'),
		...streamMeta(xml)
	};
}

// `Heat (1995)` — the Radarr/Kodi naming convention; the parenthesised year is the anchor.
export const NAME_YEAR = /^(.+?)[ .]\(((?:19|20)\d{2})\)/;
// Un-renamed scene releases: dot/underscore-separated with a BARE year token
// (`American.Reunion.2012.UNRATED.BluRay.1080p.DTS-HD…`). GREEDY title so the LAST year-like token
// anchors (`Blade.Runner.2049.2017` → year 2017), and everything after it (edition/quality/group)
// drops. Known tradeoff (same as Plex/Jellyfin): a yearless title ENDING in a year-like number
// (`Wonder Woman 1984`) mis-splits — an NFO or `Name (Year)` naming always wins over this fallback.
const SCENE_YEAR = /^(.+)[. _-]((?:19|20)\d{2})(?=[. _-]|$)/;
// Leading release-site prefix (`www.Site.org - Title 2013`) — pure junk before the real name.
const SITE_PREFIX = /^www\.\S+\s*-\s*/i;
/** Dots/underscores → spaces, collapse runs, drop trailing separators. */
const cleanTitle = (s: string): string =>
	s.replace(/[._]+/g, ' ').replace(/\s+/g, ' ').replace(/[\s-]+$/, '').trim();
function parseMovieFilename(base: string): { title: string | null; year: number | null } {
	const stripped = base.replace(SITE_PREFIX, '');
	const m = stripped.match(NAME_YEAR) ?? stripped.match(SCENE_YEAR);
	if (!m) return { title: cleanTitle(stripped.replace(QUALITY_TAG, '')) || null, year: null };
	return { title: cleanTitle(m[1]) || null, year: parseInt(m[2], 10) };
}

/**
 * Movie art: generic `poster.*`/`fanart.*` in the movie's own folder, else Radarr's per-file
 * `<base>-poster.*`/`<base>-fanart.*` variants. `genericOk=false` for loose files in the library
 * ROOT, where a folder-level poster.jpg would otherwise wrongly attach to every loose movie.
 */
async function movieArt(
	ls: Lister,
	dir: string,
	base: string,
	genericOk: boolean
): Promise<{ poster: string | null; fanart: string | null }> {
	let poster = genericOk ? await firstExisting(ls, dir, POSTER_NAMES) : null;
	let fanart = genericOk ? await firstExisting(ls, dir, FANART_NAMES) : null;
	if (!poster || !fanart) {
		const l = await ls(dir);
		const entries = l ? listedNames(l) : []; // unreadable dir → no art
		const baseL = base.toLowerCase();
		const find = (suffix: string): string | undefined =>
			entries.find((n) => {
				const ext = path.extname(n).toLowerCase();
				if (!THUMB_EXTS.includes(ext)) return false;
				const stem = n.slice(0, n.length - ext.length).toLowerCase();
				return stem === baseL + suffix || (genericOk && stem.endsWith(suffix));
			});
		if (!poster) {
			const p = find('-poster');
			poster = p ? path.join(dir, p) : null;
		}
		if (!fanart) {
			const f = find('-fanart');
			fanart = f ? path.join(dir, f) : null;
		}
	}
	return { poster, fanart };
}

/** The main feature in a movie folder: the LARGEST media file in its root (multi-file folders carry
 *  editions/extras — size beats name heuristics), trailers/samples excluded, subfolders ignored. */
async function mainFeature(ls: Lister, dir: string): Promise<string | null> {
	const l = await ls(dir);
	if (!l) return null;
	const candidates = listedNames(l).filter(
		(n) => MEDIA_EXTS.includes(path.extname(n).toLowerCase()) && !NON_FEATURE.test(path.parse(n).name)
	);
	// The usual folder holds one film: nothing to compare, so its size is not asked for.
	if (candidates.length === 1 && l.kind.get(candidates[0]) === 'f') return path.join(dir, candidates[0]);
	let best: string | null = null;
	let bestSize = -1;
	for (const n of candidates) {
		const p = path.join(dir, n);
		let size: number;
		try {
			size = (await disk(() => fsp.stat(p))).size;
		} catch {
			continue;
		}
		if (size > bestSize) {
			bestSize = size;
			best = p;
		}
	}
	return best;
}

function buildMovieRow(
	meta: MovieMeta | null,
	fname: { title: string | null; year: number | null },
	id: string,
	channelId: string,
	media: string,
	addedSec: number,
	art: { poster: string | null; fanart: string | null },
	infoPath: string,
	mtime: number
): Row {
	return {
		id,
		channel_id: channelId,
		season_number: null,
		episode_number: null,
		year: meta?.year ?? fname.year,
		poster_path: art.poster ? rel(art.poster) : null,
		credits: meta?.credits ? JSON.stringify(meta.credits) : null,
		title: meta?.title ?? fname.title ?? path.parse(media).name,
		description: meta?.plot ?? null,
		upload_date: meta?.premiered ? meta.premiered.replace(/-/g, '') : null,
		// Recent = "recently ADDED" for movies — the DURABLE first-seen date (state.videos_seen; seeded
		// from the file's mtime on first sight, frozen after), NOT the live mtime: a touched/re-encoded
		// file must not resurface as new. The premiere lives in `year`/`upload_date` for display.
		timestamp: Math.trunc(addedSec),
		duration: meta?.duration ?? (meta?.runtimeMin ? meta.runtimeMin * 60 : null),
		view_count: null,
		like_count: null,
		width: meta?.width ?? null,
		height: meta?.height ?? null,
		fps: meta?.fps ?? null,
		vcodec: meta?.vcodec ?? null,
		acodec: meta?.acodec ?? null,
		// Genres ride the tag system (genre browsing via /tag works everywhere for free). Cast/director
		// (`person:`) and collection (`set:`) ride the SAME index as NAMESPACED entries — pure
		// relatedness signals: the idf weighting in moviesRelated naturally ranks a shared collection
		// (df≈3) above a shared actor (df≈10) above a broad genre (df≈100s), and getVideo strips the
		// namespaced entries so tag chips only ever show genres.
		tags: JSON.stringify([
			...(meta?.genres ?? []),
			...(meta?.people ?? []).map((p) => 'person:' + p),
			...(meta?.setName ? ['set:' + meta.setName] : [])
		]),
		chapters: '[]',
		webpage_url: null,
		video_path: rel(media),
		// The 16:9 card-art rule: fanart fills the thumb slot so movie cards look native in Recent's
		// landscape grid; the 2:3 poster is its OWN column for poster-shaped surfaces (library grid,
		// detail). Poster-only folders fall back to the poster rather than no art at all.
		thumb_path: art.fanart ? rel(art.fanart) : art.poster ? rel(art.poster) : null,
		info_path: rel(infoPath),
		mtime
	};
}

function buildEpisodeRow(
	meta: EpisodeMeta | null,
	fname: { season: number | null; episode: number | null; title: string | null },
	id: string,
	seriesId: string,
	media: string,
	thumb: string | null,
	infoPath: string,
	mtime: number
): Row {
	const aired = meta?.aired ?? null;
	let season = meta?.season ?? fname.season;
	let episode = meta?.episode ?? fname.episode;
	let title = meta?.title ?? fname.title ?? path.parse(media).name;
	// Date-coded numbering (season = upload year, episode = MMDD or MMDDnn — what ytdl-sub-style
	// tools write for a creator channel presented as a show): "S2021·E31701" is not a label anyone
	// wants. Drop the numbers (cards then show the date, the page orders by it) and the date prefix
	// such tools put in front of the title.
	if (season != null && episode != null && season >= 1900 && season <= 2100 && episode >= 100) {
		season = null;
		episode = null;
		title = title.replace(/^\d{4}-\d{2}-\d{2}\s*-\s*/, '') || title;
	}
	return {
		id,
		channel_id: seriesId,
		season_number: season,
		episode_number: episode,
		year: null,
		poster_path: null,
		credits: null, // an episode shows its SHOW's cast (credits.ts videoCredits)
		title,
		description: meta?.plot ?? null,
		upload_date: aired ? aired.replace(/-/g, '') : null,
		timestamp: airedToTs(aired),
		duration: meta?.duration ?? null,
		view_count: null,
		like_count: null,
		width: meta?.width ?? null,
		height: meta?.height ?? null,
		fps: meta?.fps ?? null,
		vcodec: meta?.vcodec ?? null,
		acodec: meta?.acodec ?? null,
		tags: '[]',
		chapters: '[]',
		webpage_url: null,
		video_path: rel(media),
		thumb_path: thumb ? rel(thumb) : null,
		info_path: rel(infoPath),
		mtime
	};
}

export interface ScanStats {
	channels: number;
	videos: number;
	indexed: number;
	/** The video ids (re)parsed by this scan (targeted image prebake). */
	indexedIds?: string[];
	pruned: number;
	/** Set when the empty-library safety valve fired: the walk saw 0 videos where the index holds
	 *  some (suspected dead mount), so the prune was skipped. See scan(). */
	pruneSkipped?: boolean;
	elapsed_s: number;
}

/** Live progress of the scan in flight — the server-owned feedback every client renders (contract:
 *  /api/status + /api/v1/status ship it verbatim). `library` is the one currently walking; null =
 *  the end-of-scan cleanup (prune) phase. `videos` counts everything recognized so far this scan
 *  (cached + re-parsed), `indexed` only the re-parsed. */
export interface ScanProgress {
	library: string | null;
	videos: number;
	indexed: number;
	/** Every library of this scan in the order it is read, each with how far along it is. For the
	 *  OWNER's screens only: the status routes leave it out for everyone else, because it names
	 *  libraries an account may have no access to (`publicProgress` below). */
	libraries: LibraryProgress[];
	/** The last few titles this scan added that have a picture, oldest first. Owner only, like
	 *  `libraries`. It is what the progress card shows arriving. */
	found: FoundTitle[];
}

/** A title the scan in flight has just added. `n` counts up through the scan, so a screen can tell
 *  the ones it has already shown. The picture is at `/<art>/<id>` (a show's or a film's poster, a
 *  creator video's thumbnail): an id, never a file path. */
export interface FoundTitle {
	n: number;
	art: 'poster' | 'thumb';
	id: string;
	title: string;
}
const FOUND_KEPT = 12;

/** One library's share of the scan in flight. Counted in the library's top-level folders (channels,
 *  shows, films): the one unit known before anything is opened, from a single listing. It says how
 *  far the walk is, not how long is left: a show of 300 episodes is one folder, like a single film. */
export interface LibraryProgress {
	name: string;
	format: Library['format'];
	state: 'waiting' | 'scanning' | 'done';
	/** Titles recognised in this library so far (unchanged ones included). */
	videos: number;
	done: number;
	total: number;
	/** The top-level folder being read right now (a channel, a show, a film), while `scanning`. */
	current: string | null;
}

/** `progress` as an account that is not the owner may see it: without the list of libraries and
 *  without the titles just found. */
export function publicProgress(p: ScanProgress | null): Omit<ScanProgress, 'libraries' | 'found'> | null {
	return p ? { library: p.library, videos: p.videos, indexed: p.indexed } : null;
}

/** Shared per-scan state threaded into the per-format indexers. */
interface ScanCtx {
	/** Re-read items even when unchanged. Set per library by `scan` before that library's walk. */
	full: boolean;
	existing: Map<string, { id: string; mtime: number }>;
	/** May the copy whose metadata file is `relInfo` write the row for content id `id`? Answers
	 *  null when it may, else the path of the copy that owns the id (this one must not write it). */
	claim: (id: string, relInfo: string) => Promise<string | null>;
	/** Record `relInfo` as a duplicate of `holder` (logged once; not opened again while unchanged). */
	setAside: (id: string, relInfo: string, mtime: number, holder: string) => void;
	/** Was this unchanged file set aside as a duplicate by an earlier scan, and is that still so? */
	shadowed: (relInfo: string, mtime: number) => Promise<boolean>;
	/** The cheap half of `shadowed`, safe to ask AHEAD of an item's turn: was it set aside before and
	 *  is it unchanged? If so its file is not read ahead; `shadowed` decides when its turn comes. */
	maybeShadowed: (relInfo: string, mtime: number) => boolean;
	/** This scan's folder listings (one `readdir` per folder, shared by every lookup). */
	list: Lister;
	/** Hand the event loop back if this scan has held it for a while. With files read ahead, several
	 *  results can be ready at once, and working through them back to back (a creator video's metadata
	 *  file takes 10 to 20 ms to parse) would hold up every request in between. */
	breathe: () => Promise<void>;
	/** A library's walk announces how many top-level folders it has, names each as it starts on it
	 *  and ticks it off when it is done. */
	plan: (lib: Library, total: number) => void;
	enter: (lib: Library, folder: string) => void;
	step: (lib: Library) => void;
	/** A show with a poster was added (films and creator videos are noted as their rows are written). */
	found: (art: FoundTitle['art'], id: string, title: string) => void;
	seenVideos: Set<string>;
	seenChannels: Set<string>;
	upsertBatch: (rows: Row[]) => void;
	stubChannel: Database.Statement;
	enrichChannel: Database.Statement;
	setChannelDescription: Database.Statement; // channel-level description, set whenever one is found (not only on enrich)
	setChannelCredits: Database.Statement; // a show's cast and crew (tvshow.nfo), written when it differs, cleared when gone
	/** Re-read movie metadata files even when unchanged: the index predates INDEX_PARSE_REV. */
	reparseMovies: boolean;
	wasSeenBefore: Database.Statement; // durable state.channels_seen probe — "is this channel new?"
	markSeen: Database.Statement; // record a channel id in state.channels_seen (INSERT OR IGNORE)
	markVideoSeen: Database.Statement; // durable dateAdded: INSERT OR IGNORE into state.videos_seen (seed = file mtime)
	getVideoSeen: Database.Statement; // read the frozen first_seen_at back (ms)
	counters: { indexed: number; processed: number };
	/** Video ids (re)parsed THIS scan — the prebake warms only their art (a full 8k-source stat sweep
	 *  after every 5-min scan was 50 s of NFS metadata I/O for 7 changed files; owner field 2026-09-24). */
	indexedIds: Set<string>;
	/** Called by the walkers at every batch boundary AND at each library's end: refreshes the
	 *  library's channel `video_count`s (so nav tabs/visibility appear while the walk is still
	 *  running — they're gated on video_count > 0) and publishes live ScanProgress. */
	onBatch: (lib: Library) => void;
}

/**
 * Full walk + incremental upsert + prune. Async so it yields between batches.
 *
 * `reread` (libraries.ts `Reread`): `true` = re-parse every item even when its sidecar mtime is
 * unchanged. The default (`false`, incremental) skips unchanged items for speed, but that means a
 * `thumb_path` (or any derived field) recorded when a file existed is never re-checked if the source
 * later renames/removes it — so a vanished thumbnail 404s forever. A full rescan re-runs detection
 * for everything and self-heals such stale references, without deleting index.db. Exposed via
 * `POST /api/scan?full=1`.
 *
 * A LIST of library ids re-parses every item of those libraries and is incremental for the rest:
 * what a library added, edited or deleted needs (the libraries page works the list out with
 * `librariesTouching`). The walk, the same-id-twice rule and the prune are the same in all three:
 * every library is always walked, so `seenVideos` always covers the whole index.
 */
export async function scan(reread: Reread = false, why = ''): Promise<ScanStats> {
	const start = Date.now();
	const database = db();
	const all = reread === true;
	const some = new Set<number>(typeof reread === 'boolean' ? [] : reread);
	diskStats.ops = diskStats.files = diskStats.bytes = 0;

	let ok = false;
	try {
		ok = (await fsp.stat(MEDIA_ROOT)).isDirectory();
	} catch {
		ok = false;
	}
	if (!ok) throw new Error(`MEDIA_ROOT does not exist or is not a directory: ${MEDIA_ROOT}`);

	const upsertVideo = database.prepare(
		`INSERT INTO videos (${VIDEO_COLUMNS.join(', ')}) ` +
			`VALUES (${VIDEO_COLUMNS.map((c) => '@' + c).join(', ')}) ` +
			`ON CONFLICT(id) DO UPDATE SET ` +
			VIDEO_COLUMNS.filter((c) => c !== 'id').map((c) => `${c}=excluded.${c}`).join(', ')
	);
	// Keep the video_tags index in lock-step with each upserted video (replace-in-place).
	const delTags = database.prepare('DELETE FROM video_tags WHERE video_id = ?');
	const insTags = database.prepare(
		'INSERT INTO video_tags (video_id, tag) SELECT ?, value FROM json_each(?)'
	);
	const upsertRows = database.transaction((rows: Row[]) => {
		for (const row of rows) {
			upsertVideo.run(row);
			delTags.run(row.id as string);
			insTags.run(row.id as string, row.tags as string);
		}
	});
	// The titles the progress card shows arriving (FoundTitle), noted AFTER the write so the picture's
	// route finds the row: a film by its poster, a creator video by its thumbnail. An episode is not
	// noted (its show is, once, by indexSeries).
	const found: FoundTitle[] = [];
	let foundCount = 0;
	const noteFound = (art: FoundTitle['art'], id: string, title: string): void => {
		found.push({ n: ++foundCount, art, id, title });
		if (found.length > FOUND_KEPT) found.shift();
	};
	const upsertBatch = (rows: Row[]): void => {
		upsertRows(rows);
		for (const r of rows) {
			if (r.poster_path) noteFound('poster', String(r.id), String(r.title ?? ''));
			else if (r.thumb_path && r.season_number == null && r.episode_number == null) {
				noteFound('thumb', String(r.id), String(r.title ?? ''));
			}
		}
	};

	// Stub: ensure the row exists + refresh kind/poster/fanart from disk, but DON'T touch the
	// display name (so an incremental scan of an all-cached channel keeps its real name).
	// `genres` is COALESCEd in both statements: series pass theirs (tvshow.nfo, known at stub time),
	// the movies channel gets its aggregate at enrich time, ytdl channels always pass null — and a
	// null never wipes a previously-stored list (e.g. an incremental scan that re-parsed nothing).
	const stubChannel = database.prepare(
		`INSERT INTO channels (id, name, kind, library_id, poster_path, fanart_path, genres) VALUES (@id, @id, @kind, @lib, @poster, @fanart, @genres)
		 ON CONFLICT(id) DO UPDATE SET kind=excluded.kind, library_id=excluded.library_id, poster_path=excluded.poster_path, fanart_path=excluded.fanart_path, genres=COALESCE(excluded.genres, channels.genres)`
	);
	// Enrich: run only when we parsed a video this scan (so we have a real name).
	const enrichChannel = database.prepare(
		`INSERT INTO channels (id, name, kind, library_id, yt_channel_id, url, follower_count, poster_path, fanart_path, genres)
		 VALUES (@id, @name, @kind, @lib, @yt, @url, @fc, @poster, @fanart, @genres)
		 ON CONFLICT(id) DO UPDATE SET
		   name=excluded.name,
		   kind=excluded.kind,
		   library_id=excluded.library_id,
		   yt_channel_id=COALESCE(excluded.yt_channel_id, channels.yt_channel_id),
		   url=COALESCE(excluded.url, channels.url),
		   follower_count=COALESCE(excluded.follower_count, channels.follower_count),
		   poster_path=excluded.poster_path,
		   fanart_path=excluded.fanart_path,
		   genres=COALESCE(excluded.genres, channels.genres)`
	);
	// The channel's OWN description (a channel metafile or a tvshow.nfo <plot>): written whenever the
	// walk finds one — independent of enrich (which only runs when a video was parsed), so a metafile
	// that appears later still lands on the next scan.
	const setChannelDescription = database.prepare(
		'UPDATE channels SET description = @d WHERE id = @id AND (description IS NULL OR description != @d)'
	);

	// A show's cast and crew: tvshow.nfo is read on every scan anyway, so this follows the file,
	// including its removal (`IS NOT` so NULL compares as a value).
	const setChannelCredits = database.prepare('UPDATE channels SET credits = @c WHERE id = @id AND credits IS NOT @c');
	// An index written by older parsers gets ONE re-read of the files named at INDEX_PARSE_REV.
	const storedRev = Number(database.pragma('user_version', { simple: true }) ?? 0);
	const reparseMovies = storedRev < INDEX_PARSE_REV;

	// LOCAL rows only (peer_id IS NULL) — mirrored federation rows are sync-owned: they must never
	// feed the incremental-skip map, the prune, or the safety valve (fedsync.ts prunes per-peer).
	const existing = new Map<string, { id: string; mtime: number }>();
	for (const r of database.prepare('SELECT id, info_path, mtime FROM videos WHERE peer_id IS NULL').all() as {
		id: string;
		info_path: string;
		mtime: number;
	}[]) {
		existing.set(r.info_path, { id: r.id, mtime: r.mtime });
	}

	// THE SAME CONTENT ID IN TWO PLACES (a film copied into a second channel folder, a movie kept in
	// two folders or two libraries). A row is keyed by the id, so only one copy can own it. The rule:
	// THE COPY WHOSE METADATA PATH SORTS FIRST (folder by folder) OWNS THE ID, while that file exists. It
	// depends on the disk alone, so it is the same on every scan and after an index rebuild.
	// Before this rule the last copy PARSED won, and since unchanged files are skipped by PATH while
	// the row keeps only its owner's path, the other copy looked new on every scan and took the row:
	// the owner's demo films moved between two channels every five minutes (found 2026-12-23).
	// tests/duplicate-ids.test.ts.
	const ownerPath = new Map<string, string>();
	for (const [infoPath, r] of existing) ownerPath.set(r.id, infoPath);
	const presence = new Map<string, Promise<boolean>>();
	const present = (relPath: string): Promise<boolean> => {
		let p = presence.get(relPath);
		if (!p) presence.set(relPath, (p = isFile(path.join(MEDIA_ROOT, relPath))));
		return p;
	};
	const claim = async (id: string, relInfo: string): Promise<string | null> => {
		const holder = ownerPath.get(id);
		if (holder === undefined || holder === relInfo || pathSortsFirst(relInfo, holder) || !(await present(holder))) {
			ownerPath.set(id, relInfo);
			shadowedCopies.delete(relInfo);
			return null;
		}
		return holder;
	};
	const setAside = (id: string, relInfo: string, mtime: number, holder: string): void => {
		if (!shadowedCopies.has(relInfo)) {
			console.log(`[mytview] scan: "${id}" is in the library twice: using ${holder}, ignoring ${relInfo}`);
		}
		shadowedCopies.set(relInfo, { id, mtime });
	};
	const shadowed = async (relInfo: string, mtime: number): Promise<boolean> => {
		const s = shadowedCopies.get(relInfo);
		if (!s || s.mtime !== mtime) return false; // unknown, or edited since: read it (its id may differ now)
		const holder = ownerPath.get(s.id);
		if (holder !== undefined && holder !== relInfo && pathSortsFirst(holder, relInfo) && (await present(holder))) return true;
		shadowedCopies.delete(relInfo);
		return false;
	};
	const maybeShadowed = (relInfo: string, mtime: number): boolean => shadowedCopies.get(relInfo)?.mtime === mtime;

	// "Is this channel NEW?" is answered from DURABLE state.channels_seen, never from this disposable
	// index: deleting index.db is a documented-safe op, and if the check read the index a rebuild would
	// make every channel "new" again and re-apply the library visibility default over choices the owner
	// already made (a channel opened up on a private-default library would silently flip back private).
	const wasSeenBefore = database.prepare('SELECT 1 FROM state.channels_seen WHERE channel_id = ?');
	// Durable per-video "entered the library" (Plex-style dateAdded): written once, frozen forever —
	// a touched file / upgrade / index rebuild can't resurface an old item as "recently added".
	const markVideoSeen = database.prepare(
		'INSERT OR IGNORE INTO state.videos_seen (video_id, first_seen_at) VALUES (?, ?)'
	);
	const getVideoSeen = database.prepare('SELECT first_seen_at AS t FROM state.videos_seen WHERE video_id = ?');
	const markSeen = database.prepare(
		'INSERT OR IGNORE INTO state.channels_seen (channel_id, first_seen_at) VALUES (?, ?)'
	);

	const seenVideos = new Set<string>();
	const seenChannels = new Set<string>();
	const counters = { indexed: 0, processed: 0 };
	const indexedIds = new Set<string>();
	// `IS ?` (not `= ?`) so the implicit default library (library_id NULL) matches too.
	const refreshCounts = database.prepare(
		'UPDATE channels SET video_count = ' +
			'(SELECT COUNT(*) FROM videos WHERE videos.channel_id = channels.id) WHERE library_id IS ?'
	);
	// Per-library progress (LibraryProgress), filled in once the libraries are known, further down.
	const libraryProgress: LibraryProgress[] = [];
	const progressOf = new Map<Library, LibraryProgress & { startedAt: number }>();
	const publish = (library: string | null): void => {
		_progress = { library, videos: seenVideos.size, indexed: counters.indexed, libraries: libraryProgress, found };
	};
	const onBatch = (lib: Library): void => {
		refreshCounts.run(lib.id);
		const p = progressOf.get(lib);
		if (p) p.videos = seenVideos.size - p.startedAt;
		publish(lib.name);
	};
	const plan = (lib: Library, total: number): void => {
		const p = progressOf.get(lib);
		if (p) p.total = total;
	};
	// The top-level folder being read, timed: one that took long is where a slow scan spent its time,
	// and that is worth a line in the log (a channel of large metadata files on a network disk).
	let folder: { lib: Library; name: string; at: number; videos: number; bytes: number } | null = null;
	const enter = (lib: Library, name: string): void => {
		const p = progressOf.get(lib);
		if (p) p.current = name;
		folder = { lib, name, at: Date.now(), videos: seenVideos.size, bytes: diskStats.bytes };
	};
	const step = (lib: Library): void => {
		const p = progressOf.get(lib);
		if (p && p.done < p.total) p.done++;
		if (folder && folder.lib === lib) {
			const took = Date.now() - folder.at;
			if (took >= SLOW_FOLDER_MS) {
				console.log(
					`[mytview] scan: ${lib.name}: "${folder.name}" took ${secs(took)}s ` +
						`(${seenVideos.size - folder.videos} items, ${byteSize(diskStats.bytes - folder.bytes)} read)`
				);
			}
			folder = null;
		}
	};
	let lastBreath = performance.now();
	const breathe = async (): Promise<void> => {
		if (performance.now() - lastBreath < 12) return;
		await tick();
		lastBreath = performance.now();
	};
	const list = scanLister();

	const ctx: ScanCtx = {
		full: all,
		existing,
		claim,
		setAside,
		shadowed,
		maybeShadowed,
		list,
		breathe,
		plan,
		enter,
		step,
		found: noteFound,
		seenVideos,
		seenChannels,
		upsertBatch,
		stubChannel,
		enrichChannel,
		setChannelDescription,
		setChannelCredits,
		reparseMovies,
		wasSeenBefore,
		markSeen,
		markVideoSeen,
		getVideoSeen,
		counters,
		indexedIds,
		onBatch
	};

	await tick(); // return control to the server before any heavy per-file work

	const libs = resolveLibraries();
	// Never-indexed libraries walk FIRST: right after an owner adds one, its content starts appearing
	// within seconds — the (full) re-parse of the established libraries queues BEHIND it, not in front
	// of it. Order is otherwise stable. First boot (nothing indexed) trivially keeps table order.
	const hasRows = database.prepare(
		// peer_id IS NULL: a mapped library holding only federated content is still NEVER-indexed
		// locally — it must keep the walk-first ordering when its local folder first gets content.
		'SELECT 1 FROM channels c WHERE c.library_id IS ? AND c.peer_id IS NULL AND EXISTS ' +
			'(SELECT 1 FROM videos v WHERE v.channel_id = c.id AND v.peer_id IS NULL) LIMIT 1'
	);
	const isNewLib = (l: Library): boolean => !hasRows.get(l.id);
	const ordered = [...libs.filter(isNewLib), ...libs.filter((l) => !isNewLib(l))];
	const rereading = ordered.filter((l) => some.has(l.id)).map((l) => l.name);
	console.log(
		`[mytview] scan: started${all ? ' (full)' : rereading.length ? ` (re-reading ${rereading.join(', ')})` : ''}` +
			` — ${libs.length} librar${libs.length === 1 ? 'y' : 'ies'}` +
			(ordered.length ? ` [${ordered.map((l) => l.name).join(', ')}]` : ' (nothing to index)') +
			(why ? `; asked for by: ${why}` : '')
	);
	if (reparseMovies && existing.size > 0 && libs.some((l) => l.format === 'movies')) {
		console.log('[mytview] scan: reading movie metadata files again, once, for fields added by this version');
	}
	// How much there is to do, before doing any of it: one listing per library (kept, so the walk
	// below does not list the folder again). A folder that cannot be listed counts as nothing here
	// and is reported where it always was, when its turn comes.
	for (const lib of ordered) {
		const p = { name: lib.name, format: lib.format, state: 'waiting' as const, videos: 0, done: 0, total: 0, current: null, startedAt: 0 };
		progressOf.set(lib, p);
		libraryProgress.push(p);
	}
	publish(ordered[0]?.name ?? null);
	for (const lib of ordered) {
		const l = await list(lib.root);
		if (l) plan(lib, topLevelCount(lib, l, childLibraryDirs(lib, libs)));
	}
	for (const lib of ordered) {
		const p = progressOf.get(lib)!;
		p.state = 'scanning';
		p.startedAt = seenVideos.size;
		publish(lib.name);
		const before = { videos: seenVideos.size, read: counters.indexed, bytes: diskStats.bytes, at: Date.now() };
		ctx.full = all || some.has(lib.id); // this library's items: all of them, or only what changed
		if (lib.format === 'series') await indexSeries(lib, ctx);
		else if (lib.format === 'movies') await indexMovies(lib, ctx);
		else await indexChannels(lib, ctx, childLibraryDirs(lib, libs));
		ctx.onBatch(lib); // final count refresh for libraries smaller than one batch
		p.done = p.total;
		p.state = 'done';
		p.current = null;
		// How many of its items were opened and how much that was: a routine scan that reads gigabytes,
		// or a library that takes minutes, shows here.
		console.log(
			`[mytview] scan: ${lib.name} (${lib.format}) — ${seenVideos.size - before.videos} items, ` +
				`${counters.indexed - before.read} read (${byteSize(diskStats.bytes - before.bytes)}), ` +
				`${secs(Date.now() - before.at)}s`
		);
	}

	// Cleanup phase (prune + counts): no current library.
	publish(null);

	// SAFETY VALVE: a scan that previously indexed videos but now sees NONE is far more likely a dead
	// mount than a deliberately emptied library — the MEDIA_ROOT stat above passes for an EMPTY mount
	// point (the classic unmounted-NAS Docker failure). Pruning here would wipe the whole index for
	// nothing (it self-heals on remount, but watch-state joins, shares, and channel pages all break
	// meanwhile). Keep the stale index, log loudly, and let the owner force a real wipe with the
	// owner-gated POST /api/scan?full=1 if the library truly is empty now.
	if (reread === false && existing.size > 0 && seenVideos.size === 0) {
		console.error(
			`[mytview] scan saw 0 videos where the index holds ${existing.size} — suspected unmounted/` +
				'empty library; skipping prune. If the library really is empty, force with POST /api/scan?full=1.'
		);
		return {
			channels: seenChannels.size,
			videos: seenVideos.size,
			indexed: ctx.counters.indexed,
			indexedIds: [...ctx.indexedIds],
			pruned: 0,
			pruneSkipped: true,
			elapsed_s: Math.round((Date.now() - start) / 10) / 100
		};
	}

	// Prune in CHUNKS, yielding between them: one all-encompassing transaction held the write lock (and
	// the event loop) for the whole sweep, which on a large deletion (library moved/reorganised) froze
	// every request mid-scan. Chunked deletes mean a reader can briefly see a half-pruned index — the
	// same progressive visibility the batched upserts above already have.
	const PRUNE_CHUNK = 200;
	// peer_id IS NULL: the scan prunes only rows the FILESYSTEM walk owns. Mirrored federation rows
	// are pruned by their own sync (per-peer, only after a clean catalog) — a local scan must never
	// touch them (docs/federation-design.md §11).
	const deadVideos = (database.prepare('SELECT id FROM videos WHERE peer_id IS NULL').all() as { id: string }[])
		.map((r) => r.id)
		.filter((id) => !seenVideos.has(id));
	const deadChannels = (database.prepare('SELECT id FROM channels WHERE peer_id IS NULL').all() as { id: string }[])
		.map((r) => r.id)
		.filter((id) => !seenChannels.has(id));
	const delVideo = database.prepare('DELETE FROM videos WHERE id = ?');
	const delChannel = database.prepare('DELETE FROM channels WHERE id = ?');
	const delVideoChunk = database.transaction((ids: string[]) => ids.forEach((id) => delVideo.run(id)));
	const delChannelChunk = database.transaction((ids: string[]) => ids.forEach((id) => delChannel.run(id)));
	for (let i = 0; i < deadVideos.length; i += PRUNE_CHUNK) {
		delVideoChunk(deadVideos.slice(i, i + PRUNE_CHUNK));
		await tick();
	}
	for (let i = 0; i < deadChannels.length; i += PRUNE_CHUNK) {
		delChannelChunk(deadChannels.slice(i, i + PRUNE_CHUNK));
		await tick();
	}
	database
		.prepare(
			'UPDATE channels SET video_count = ' +
				'(SELECT COUNT(*) FROM videos WHERE videos.channel_id = channels.id)'
		)
		.run();
	const pruned = deadVideos.length;
	// Creator support links (supportlinks.ts): re-aggregated over the WHOLE channel after every scan —
	// the recurrence threshold is a channel-level fact an incremental scan can't maintain per video.
	await refreshSupportLinks(database);
	await syncSubtitles(database, list);
	// Only now, after a walk that completed: the early returns above (dead mount) and a thrown error
	// leave the old number in place, so the re-read is simply tried again by the next scan.
	if (reparseMovies) database.pragma(`user_version = ${INDEX_PARSE_REV}`);
	gcShares(); // drop expired share links

	return {
		channels: seenChannels.size,
		videos: seenVideos.size,
		indexed: ctx.counters.indexed,
		indexedIds: [...ctx.indexedIds],
		pruned,
		elapsed_s: Math.round((Date.now() - start) / 10) / 100
	};
}

/**
 * Attach subtitle sidecars sitting next to each media file (subtitles.ts does the naming rules).
 *
 * Runs as its OWN pass over the indexed videos rather than inside the three parse paths, for one
 * reason that matters in practice: subtitles arrive AFTER the video does. Bazarr fetches them hours
 * later, people drop an .srt in by hand. Hanging discovery off the parse would mean an unchanged
 * video is skipped by the incremental scan and its new subtitle never appears until a full rescan —
 * i.e. exactly the case this feature exists for would silently not work.
 *
 * It reads the folder listings the walk already made (`Lister`), so it costs no listing of its own
 * for a folder the walk visited, and rows are only rewritten when the set actually changed: a scan
 * over a library with no new subtitles writes nothing.
 */
async function syncSubtitles(database: Database.Database, ls: Lister): Promise<void> {
	// peer_id IS NULL: mirrored federation rows are sync-owned and their paths aren't ours to read.
	const videos = database
		.prepare('SELECT id, video_path FROM videos WHERE peer_id IS NULL')
		.all() as { id: string; video_path: string }[];
	// This table holds SIDECAR FILES only, and the scan is its only writer — embedded tracks are
	// resolved live at playback (subsembed.ts) rather than stored. The `stream_index IS NULL` filter
	// stays as a belt-and-braces guard: when two writers briefly shared this table, this pass compared
	// a video's full row set against the sidecars on disk, decided they differed, and deleted the lot,
	// wiping every embedded track on each 5-minute rescan.
	const stored = new Map<string, string[]>();
	for (const r of database
		.prepare('SELECT video_id, sub_path FROM video_subtitles WHERE stream_index IS NULL ORDER BY video_id, sub_path')
		.all() as { video_id: string; sub_path: string }[]) {
		(stored.get(r.video_id) ?? stored.set(r.video_id, []).get(r.video_id)!).push(r.sub_path);
	}

	const del = database.prepare('DELETE FROM video_subtitles WHERE video_id = ? AND stream_index IS NULL');
	const ins = database.prepare(
		'INSERT OR REPLACE INTO video_subtitles (video_id, lang, label, kind, forced, sub_path, ord) VALUES (?, ?, ?, ?, ?, ?, ?)'
	);
	const writeChunk = database.transaction(
		(items: { id: string; tracks: { lang: string | null; label: string; kind: string; forced: boolean; path: string }[] }[]) => {
			for (const it of items) {
				del.run(it.id);
				it.tracks.forEach((t, i) =>
					ins.run(it.id, t.lang, t.label, t.kind, t.forced ? 1 : 0, t.path, i)
				);
			}
		}
	);

	const dirCache = new Map<string, string[]>();
	let pending: { id: string; tracks: ReturnType<typeof findSubtitles> }[] = [];
	for (const v of videos) {
		const relDir = path.dirname(v.video_path);
		let entries = dirCache.get(relDir);
		if (entries === undefined) {
			// The walk listed this folder minutes ago at most; that listing is used again here.
			const l = await ls(path.join(MEDIA_ROOT, relDir));
			entries = l ? listedNames(l) : [];
			dirCache.set(relDir, entries);
		}
		const tracks = findSubtitles(entries, path.basename(v.video_path)).map((t) => ({
			...t,
			path: relDir === '.' ? t.path : path.join(relDir, t.path)
		}));
		const before = (stored.get(v.id) ?? []).join('|');
		const after = [...tracks.map((t) => t.path)].sort().join('|');
		if (before === after) continue; // nothing changed for this video — don't touch the rows
		pending.push({ id: v.id, tracks });
		if (pending.length >= SUB_CHUNK) {
			writeChunk(pending);
			pending = [];
			await tick();
		}
	}
	if (pending.length) writeChunk(pending);
}

/** Immediate-child subdir names of a channels library that are themselves ANOTHER library's root, so
 *  channels-at-root + a series subfolder don't collide (the series folder isn't scanned as a channel). */
function childLibraryDirs(lib: Library, all: Library[]): Set<string> {
	const out = new Set<string>();
	const base = lib.prefix ? lib.prefix + '/' : '';
	for (const o of all) {
		if (o === lib || !o.prefix) continue;
		if (base && !o.prefix.startsWith(base)) continue;
		const rest = o.prefix.slice(base.length);
		if (rest && !rest.includes('/')) out.add(rest); // immediate child only
	}
	return out;
}

/**
 * Channels library: each immediate subdir of the library root is a channel; every `.info.json` with a
 * sibling media file is a video. `excluded` holds any immediate subdir that is another library's root
 * (e.g. a series folder under a channels-at-root library), so it isn't mistaken for a channel.
 */
async function indexChannels(lib: Library, ctx: ScanCtx, excluded: Set<string>): Promise<void> {
	const topDirs = channelFolders(await rootListing(ctx.list, lib.root), excluded, (name) =>
		console.warn(`[mytview] scan: skipping reserved-name directory "${name}" in ${lib.name}`)
	);
	ctx.plan(lib, topDirs.length);

	for (const cid of topDirs) {
		ctx.enter(lib, cid);
		await indexChannelDir(lib, ctx, cid, path.join(lib.root, cid), null, null);
		ctx.step(lib);
		await tick();
	}
}

/** A library's own folder, listed. When it cannot be read, a channels or series scan stops with the
 *  disk's own error, as it always has (a movies library is skipped instead): the prune then does not
 *  run, which is what keeps the index when a folder is briefly unreachable. */
async function rootListing(ls: Lister, root: string): Promise<Listing> {
	const l = await ls(root);
	if (l) return l;
	await disk(() => fsp.readdir(root)); // throws the disk's own error
	return (await readListing(root)) ?? { kind: new Map() };
}

/** The channel folders of a channels library: its subfolders, minus those that are another library
 *  and minus the reserved names. Sorted. */
function channelFolders(l: Listing, excluded: Set<string>, onReserved?: (name: string) => void): string[] {
	return filesAndDirs(l).dirs.filter((name) => {
		if (excluded.has(name)) return false;
		// 'fed:' is the reserved mirrored-content namespace (a dir named fed:* would shadow it —
		// design §7). Series/movies are immune (their ids get 'series:'/'movies:' prefixes).
		if (name.startsWith('fed:')) {
			onReserved?.(name);
			return false;
		}
		return true;
	});
}

/** What a movies library holds at its top: a folder per film, and films lying loose as files. */
function movieEntries(l: Listing): { dirs: string[]; loose: string[] } {
	const { files, dirs } = filesAndDirs(l);
	return {
		dirs,
		loose: files.filter((f) => MEDIA_EXTS.includes(path.extname(f).toLowerCase()) && !NON_FEATURE.test(path.parse(f).name))
	};
}

/** How many top-level folders a library's walk will tick off (LibraryProgress.total). Uses the same
 *  functions as the walks themselves, so the two cannot disagree. */
function topLevelCount(lib: Library, l: Listing, excluded: Set<string>): number {
	if (lib.format === 'series') return filesAndDirs(l).dirs.length;
	if (lib.format === 'movies') {
		const m = movieEntries(l);
		return m.dirs.length + m.loose.length;
	}
	return channelFolders(l, excluded).length;
}

/**
 * Channel METAFILES: yt-dlp-style archivers can write the channel's own metadata next to the videos
 * (a playlist-level `.info.json`, `_type: 'playlist'`, with NO media sibling — its `description` is
 * the channel's About text). Parsed only when its mtime moved (it can carry an `entries` array the
 * size of the whole channel), cached for the process lifetime; a restart costs one re-read per
 * channel. Oversized files are ignored rather than parsed on the event loop.
 */
const channelMetaCache = new Map<string, { mtime: number; description: string | null }>();
const CHANNEL_META_MAX_BYTES = 32 * 1024 * 1024;
async function channelMetaDescription(infoPath: string, mtime: number): Promise<string | null> {
	const key = rel(infoPath);
	const hit = channelMetaCache.get(key);
	if (hit && hit.mtime === mtime) return hit.description;
	let description: string | null = null;
	try {
		if ((await disk(() => fsp.stat(infoPath))).size <= CHANNEL_META_MAX_BYTES) {
			const info = JSON.parse(await disk(() => fsp.readFile(infoPath, 'utf-8'))) as Record<string, unknown> | null;
			// Only playlist/channel-level metadata qualifies — a per-video sidecar is never `_type: 'playlist'`.
			if (info && info._type === 'playlist' && typeof info.description === 'string' && info.description.trim()) {
				description = info.description.trim();
			}
		}
	} catch {
		/* unreadable or not JSON — not a metafile */
	}
	channelMetaCache.set(key, { mtime, description });
	return description;
}

/** Where one metadata file stands, as far as the disk alone can say (see `readAhead`). */
type Gathered<Read> =
	| ({ state: 'cached'; id: string } & At) // unchanged since the last scan: nothing to read
	| ({ state: 'maybeCopy' } & At) // set aside as a duplicate before; decided when its turn comes
	| ({ state: 'orphan' } & At) // a creator-video metadata file with no video beside it
	| ({ state: 'read' } & At & Read);
/** `infoPath`: the file that is tracked for changes (absolute), `relInfo`: the same, as stored. */
interface At {
	infoPath: string;
	relInfo: string;
	mtime: number;
}

/** Unchanged, or set aside before? Then nothing is read ahead for it. */
function settled(ctx: ScanCtx, at: At, checkCopy: boolean, incremental: boolean): Gathered<never> | null {
	if (!incremental) return null;
	const cached = ctx.existing.get(at.relInfo);
	if (cached && cached.mtime === at.mtime) return { ...at, state: 'cached', id: cached.id };
	if (checkCopy && ctx.maybeShadowed(at.relInfo, at.mtime)) return { ...at, state: 'maybeCopy' };
	return null;
}

async function mtimeOf(p: string): Promise<number | null> {
	try {
		return (await disk(() => fsp.stat(p))).mtimeMs / 1000;
	} catch {
		return null;
	}
}

/**
 * A metadata file's bytes, or null when it cannot be read. Read with ONE request for the whole
 * file, not `fsp.readFile`: that one asks for 512 KB at a time and needs the main thread between
 * pieces, so every file being read ahead would stand still each time the scan parses one. A creator
 * video's metadata file is megabytes (9 MB on average on the owner's library, 11 GB in all).
 * Bytes, not text: several of these wait in memory for their turn, and text can take twice the room.
 */
function readBytes(p: string): Promise<Buffer | null> {
	return disk(async () => {
		let handle: fs.promises.FileHandle | null = null;
		try {
			handle = await fsp.open(p, 'r');
			const { size } = await handle.stat();
			if (size === 0) return await handle.readFile(); // empty, or a size the disk does not state
			const buf = Buffer.allocUnsafe(size);
			let got = 0;
			while (got < size) {
				const { bytesRead } = await handle.read(buf, got, size - got, got);
				if (bytesRead === 0) break; // shorter than it said (replaced while reading): take what is there
				got += bytesRead;
			}
			diskStats.files++;
			diskStats.bytes += got;
			return got === size ? buf : buf.subarray(0, got);
		} catch {
			return null;
		} finally {
			await handle?.close().catch(() => {});
		}
	});
}

/** `readAhead` for a library's items: twice as many in preparation as the disk takes at once, and
 *  no more finished metadata in memory than HELD_BYTES. */
function gatherAhead<T, R extends { state: string; bytes?: Buffer | null } | null>(
	source: Iterable<T> | AsyncIterable<T>,
	gather: (item: T) => Promise<R>
): AsyncGenerator<R> {
	return readAhead(
		source,
		{ window: scanReadAhead() * 2, maxHeld: HELD_BYTES, weigh: (r) => (r && r.state === 'read' ? (r.bytes?.length ?? 0) : 0) },
		gather
	);
}

type VideoFiles = { base: string; media: string; bytes: Buffer | null; thumb: string | null };

/** One creator video's files: the metadata file's bytes (not parsed here: that is the caller's, in
 *  turn), the video beside it and its thumbnail. `checkCopy` false = read it whatever was noted. */
async function gatherVideo(ctx: ScanCtx, infoPath: string, checkCopy = true): Promise<Gathered<VideoFiles> | null> {
	const mtime = await mtimeOf(infoPath);
	if (mtime === null) return null;
	const at: At = { infoPath, relInfo: rel(infoPath), mtime };
	const known = settled(ctx, at, checkCopy, !ctx.full);
	if (known) return known;
	const base = path.basename(infoPath).slice(0, -INFO_SUFFIX.length);
	const parent = path.dirname(infoPath);
	const media = await firstExisting(ctx.list, parent, MEDIA_EXTS.map((e) => base + e));
	if (!media) return { ...at, state: 'orphan' };
	const bytes = await readBytes(infoPath);
	const thumb = bytes === null ? null : await findThumb(ctx.list, parent, base, path.basename(media));
	return { ...at, state: 'read', base, media, bytes, thumb };
}

/**
 * One creator-channel folder (`.info.json` sidecars): the channels library calls this per top-level
 * dir, and a SERIES library calls it for a show whose episodes carry `.info.json` sidecars (the layout
 * ytdl-sub-style tools write: yt-dlp's sidecar next to each file plus, for some players, an `.nfo`).
 * Same row builder and ids either way, so a folder moved between library types keeps its watch state.
 * `preferredName` (a `tvshow.nfo` title) wins over the sidecars' channel name; `genres` ride on the tile.
 * The channel's own DESCRIPTION comes from a channel metafile (preferred) or the root `tvshow.nfo`'s
 * `<plot>` — it feeds the creator support links (supportlinks.ts) without the recurrence threshold.
 */
async function indexChannelDir(
	lib: Library,
	ctx: ScanCtx,
	cid: string,
	channelDir: string,
	preferredName: string | null,
	genres: string | null
): Promise<void> {
	const poster = await firstExisting(ctx.list, channelDir, POSTER_NAMES);
	const fanart = await firstExisting(ctx.list, channelDir, FANART_NAMES);
	const posterRel = poster ? rel(poster) : null;
	const fanartRel = fanart ? rel(fanart) : null;
	let name = cid;
	let url: string | null = null;
	let followers: number | null = null;
	let ytId: string | null = null;
	let foundAny = false;
	let enriched = false;
	let batch: Row[] = [];
	let metaDescription: string | null = null;

	// Genuinely-new channels get the library's default (lib.newPrivate). "New" is judged against the
	// DURABLE channels_seen record — not this disposable index — so existing channels keep their
	// visibility even across an index.db rebuild. See visibility.ts / state.ts.
	const isNewChannel = !ctx.wasSeenBefore.get(cid);
	ctx.stubChannel.run({ id: cid, kind: 'channel', lib: lib.id, poster: posterRel, fanart: fanartRel, genres });
	ctx.markSeen.run(cid, Date.now());
	if (isNewChannel) applyNewChannelDefault(cid, lib.newPrivate);

	const videos = gatherAhead(walkInfo(ctx.list, channelDir), (infoPath) => gatherVideo(ctx, infoPath));
	for await (const gathered of videos) {
		if (!gathered) continue; // the file went away between the listing and now
		let v = gathered;
		if (v.state === 'maybeCopy' && !(await ctx.shadowed(v.relInfo, v.mtime))) {
			// Set aside before, but no longer a duplicate: read it now, in its turn.
			const again = await gatherVideo(ctx, v.infoPath, false);
			if (!again) continue;
			v = again;
		}
		if (v.state === 'cached') {
			ctx.seenVideos.add(v.id);
			foundAny = true;
		} else if (v.state === 'maybeCopy') {
			// A duplicate of a video another folder owns: nothing of this channel's (see `claim`).
		} else if (v.state === 'read') {
			let info: Record<string, unknown> | null = null;
			try {
				info = v.bytes === null ? null : JSON.parse(v.bytes.toString('utf-8'));
			} catch {
				info = null;
			}
			const vidId = info ? String(info.id ?? v.base) : '';
			const holder = info ? await ctx.claim(vidId, v.relInfo) : null;
			if (holder) ctx.setAside(vidId, v.relInfo, v.mtime, holder);
			if (info && !holder) {
				batch.push(buildVideoRow(info, vidId, cid, v.media, v.thumb, v.infoPath, v.mtime));
				ctx.seenVideos.add(vidId);
				ctx.indexedIds.add(vidId);
				ctx.counters.indexed++;
				foundAny = true;
				enriched = true;
				name = asStr(info.channel) ?? asStr(info.uploader) ?? name;
				url = asStr(info.channel_url) ?? asStr(info.uploader_url) ?? url;
				ytId = asStr(info.channel_id) ?? ytId;
				if (typeof info.channel_follower_count === 'number') {
					followers = Math.trunc(info.channel_follower_count);
				}
			}
			await ctx.breathe();
		} else if (!metaDescription) {
			// No media sibling: a channel metafile, if it says so (else just an orphan sidecar).
			metaDescription = await channelMetaDescription(v.infoPath, v.mtime);
		}
		if (++ctx.counters.processed % BATCH === 0) {
			if (batch.length) {
				ctx.upsertBatch(batch);
				batch = [];
			}
			ctx.onBatch(lib);
			await tick();
		}
	}
	if (batch.length) ctx.upsertBatch(batch);
	if (foundAny) {
		ctx.seenChannels.add(cid);
		if (enriched) {
			ctx.enrichChannel.run({
				id: cid, name: preferredName ?? name, kind: 'channel', lib: lib.id, yt: ytId, url, fc: followers, poster: posterRel, fanart: fanartRel, genres
			});
		}
		// Channel description: the metafile's About text, else the root tvshow.nfo's <plot> (Kodi/Jellyfin
		// presets write that file in creator folders too; a plot is only there if the archiver was told to).
		let description = metaDescription;
		if (!description) {
			const showNfo = path.join(channelDir, 'tvshow.nfo');
			if (await fileIn(ctx.list, channelDir, 'tvshow.nfo')) {
				try {
					description = xmlTag(await disk(() => fsp.readFile(showNfo, 'utf-8')), 'plot')?.trim() || null;
				} catch {
					/* unreadable: no description */
				}
			}
		}
		if (description) ctx.setChannelDescription.run({ id: cid, d: description });
	}
}

/**
 * Series library: each immediate subdir of the library root is a series (a `kind='series'` channel);
 * every media file under it is an episode. Metadata comes from a sibling Kodi/Emby `.nfo` (preferred)
 * or the `SxxExx` filename (fallback); season/episode posters + `-thumb.jpg` come from local images.
 */
async function indexSeries(lib: Library, ctx: ScanCtx): Promise<void> {
	const showDirs = filesAndDirs(await rootListing(ctx.list, lib.root)).dirs;
	ctx.plan(lib, showDirs.length);

	for (const showName of showDirs) {
		ctx.enter(lib, showName);
		const showDir = path.join(lib.root, showName);
		const seriesId = 'series:' + showName; // namespaced so it can't collide with a channel id
		const poster = await firstExisting(ctx.list, showDir, POSTER_NAMES);
		const fanart = await firstExisting(ctx.list, showDir, FANART_NAMES);
		const posterRel = poster ? rel(poster) : null;
		const fanartRel = fanart ? rel(fanart) : null;

		// tvshow.nfo (optional) gives the display name + the show's <genre> list; else the folder name.
		let name = showName;
		let showGenres: string | null = null;
		let showPlot: string | null = null;
		let showCredits: StoredCredits | null = null;
		const showNfo = path.join(showDir, 'tvshow.nfo');
		const hasShowNfo = await fileIn(ctx.list, showDir, 'tvshow.nfo');
		if (hasShowNfo) {
			try {
				const xml = await disk(() => fsp.readFile(showNfo, 'utf-8'));
				name = xmlTag(xml, 'title') ?? showName;
				// Genres live on the CHANNEL (the show) for the shows-grid filter — never exploded onto
				// episodes, which would flood /tag pages with every episode of every drama.
				const g = xmlTags(xml, 'genre');
				showGenres = g.length ? JSON.stringify(g) : null;
				showPlot = xmlTag(xml, 'plot')?.trim() || null;
				showCredits = parseCredits(xml, true);
			} catch {
				/* keep folder name */
			}
		}

		// A show whose episodes carry `.info.json` sidecars (the default output of ytdl-sub-style tools,
		// which also write a tvshow.nfo + episode .nfo for Jellyfin/Kodi) is a CREATOR CHANNEL, not a
		// season/episode show: its "episodes" are uploads numbered by date, and the sidecar carries the
		// real title, upload date, description, tags and counts. Index it through the channel path —
		// same video ids as a Channels library, so the library type a user picks doesn't matter.
		if (!(await walkInfo(ctx.list, showDir).next()).done) {
			const nfoTitle = hasShowNfo ? name : null;
			await indexChannelDir(lib, ctx, seriesId, showDir, nfoTitle === showName ? null : nfoTitle, showGenres);
			ctx.step(lib);
			await tick();
			continue;
		}

		// Same durable "new" check as indexChannels — never the disposable index.
		const isNew = !ctx.wasSeenBefore.get(seriesId);
		ctx.stubChannel.run({ id: seriesId, kind: 'series', lib: lib.id, poster: posterRel, fanart: fanartRel, genres: showGenres });
		ctx.markSeen.run(seriesId, Date.now());
		if (isNew) applyNewChannelDefault(seriesId, lib.newPrivate);
		// The show's own plot and its cast and crew, straight from tvshow.nfo. Until 2026-12-23 a real
		// show had neither: `description` was only ever written on the creator-channel path.
		if (showPlot) ctx.setChannelDescription.run({ id: seriesId, d: showPlot });
		ctx.setChannelCredits.run({ id: seriesId, c: showCredits ? JSON.stringify(showCredits) : null });

		let foundAny = false;
		let batchedAny = false; // an episode of this show was read (not merely found unchanged)
		let batch: Row[] = [];

		const episodes = gatherAhead(walkMedia(ctx.list, showDir), (media) => gatherEpisode(ctx, media));
		for await (const gathered of episodes) {
			if (!gathered) continue; // the file went away between the listing and now
			let e = gathered;
			if (e.state === 'maybeCopy' && !(await ctx.shadowed(e.relInfo, e.mtime))) {
				// Set aside before, but no longer a duplicate: read it now, in its turn.
				const again = await gatherEpisode(ctx, e.media, false);
				if (!again) continue;
				e = again;
			}
			if (e.state === 'cached') {
				ctx.seenVideos.add(e.id);
				foundAny = true;
			} else if (e.state === 'read') {
				const relSidecar = e.relInfo;
				let meta: EpisodeMeta | null = null;
				if (e.bytes !== null) {
					try {
						meta = parseEpisodeNfo(e.bytes.toString('utf-8'));
					} catch {
						meta = null;
					}
				}
				const fname = parseEpisodeFilename(e.base);
				let id = meta?.tvdbId ? 'tvdb-' + meta.tvdbId : pathId(rel(e.media));
				let holder = await ctx.claim(id, relSidecar);
				if (holder && meta?.tvdbId && isAnotherEpisode(holder, fname)) {
					// Two DIFFERENT episodes whose metadata carries one id (the owner's library has
					// neighbouring episodes like that). Both are real, so this one is listed under an
					// id made from its own file instead of standing aside as a copy.
					id = pathId(rel(e.media));
					holder = await ctx.claim(id, relSidecar);
				}
				if (holder) {
					ctx.setAside(id, relSidecar, e.mtime, holder);
				} else {
					batch.push(buildEpisodeRow(meta, fname, id, seriesId, e.media, e.thumb, e.infoPath, e.mtime));
					batchedAny = true;
					ctx.seenVideos.add(id);
					ctx.indexedIds.add(id);
					ctx.counters.indexed++;
					foundAny = true;
				}
				await ctx.breathe();
			}
			// (else: a duplicate of an episode another folder owns, see `claim`)
			if (++ctx.counters.processed % BATCH === 0) {
				if (batch.length) {
					ctx.upsertBatch(batch);
					batch = [];
				}
				ctx.onBatch(lib);
				await tick();
			}
		}
		if (batch.length) ctx.upsertBatch(batch);
		if (foundAny) {
			ctx.seenChannels.add(seriesId);
			ctx.enrichChannel.run({
				id: seriesId, name, kind: 'series', lib: lib.id, yt: null, url: null, fc: null, poster: posterRel, fanart: fanartRel, genres: showGenres
			});
			// For the progress card: the show, once, when this scan read any of its episodes.
			if (posterRel && batchedAny) ctx.found('poster', seriesId, name);
		}
		ctx.step(lib);
		await tick();
	}
}

type EpisodeFiles = { media: string; base: string; bytes: Buffer | null; thumb: string | null };

/** One episode's files: its `.nfo` when it has one (the bytes, parsed by the caller in turn; null when
 *  there is none or it cannot be read) and its thumbnail. What is tracked for changes is the `.nfo`,
 *  else the video itself. A `maybeCopy` answer carries the video's path so it can be asked again. */
async function gatherEpisode(
	ctx: ScanCtx,
	media: string,
	checkCopy = true
): Promise<(Gathered<EpisodeFiles> & { media: string }) | null> {
	const parent = path.dirname(media);
	const base = path.parse(media).name;
	const nfoPath = path.join(parent, base + NFO_SUFFIX);
	const hasNfo = await fileIn(ctx.list, parent, base + NFO_SUFFIX);
	const sidecar = hasNfo ? nfoPath : media; // what we track for the incremental mtime skip
	const mtime = await mtimeOf(sidecar);
	if (mtime === null) return null;
	const at: At = { infoPath: sidecar, relInfo: rel(sidecar), mtime };
	const known = settled(ctx, at, checkCopy, !ctx.full);
	if (known) return { ...known, media };
	const bytes = hasNfo ? await readBytes(nfoPath) : null;
	const thumb = await findThumb(ctx.list, parent, base, path.basename(media));
	return { ...at, state: 'read', media, base, bytes, thumb };
}

/**
 * Movies library: ONE synthetic channel (`kind='movies'`, named after the library) holds every movie —
 * a movies library IS the collection, so it gets a poster wall, not a channels page. Each immediate
 * subdir is a movie folder (Radarr layout: main file + `movie.nfo`/`<base>.nfo` + poster/fanart);
 * loose media files in the library root count too. Extras/ subfolders and `-trailer`/`-sample`
 * files are deliberately skipped. Ids prefer tmdb/imdb uniqueids (stable across moves/renames; two
 * copies of the same movie collide last-scanned-wins, same rule as tvdb episodes) else the path hash.
 */
async function indexMovies(lib: Library, ctx: ScanCtx): Promise<void> {
	// Keyed on the library ROW id (stable across folder renames/moves — watch state survives them).
	const chanId = 'movies:' + lib.id;

	// Same durable "new" check as the other formats — never the disposable index.
	const isNew = !ctx.wasSeenBefore.get(chanId);
	ctx.stubChannel.run({ id: chanId, kind: 'movies', lib: lib.id, poster: null, fanart: null, genres: null });
	ctx.markSeen.run(chanId, Date.now());
	if (isNew) applyNewChannelDefault(chanId, lib.newPrivate);

	const top = await ctx.list(lib.root);
	if (!top) return;
	const { dirs, loose } = movieEntries(top);
	// A folder per film first, then films lying loose in the library's own folder. For those only
	// `<base>-poster` style art may attach: a folder-level poster.jpg would claim every loose film.
	const jobs: MovieJob[] = [
		...dirs.map((d) => ({ dir: path.join(lib.root, d), media: null, genericArtOk: true })),
		...loose.map((f) => ({ dir: lib.root, media: path.join(lib.root, f), genericArtOk: false }))
	];
	ctx.plan(lib, jobs.length);

	let foundAny = false;
	let batch: Row[] = [];

	for await (const gathered of gatherAhead(jobs, (job) => gatherMovie(ctx, job))) {
		if (gathered) ctx.enter(lib, path.basename(gathered.job.media ?? gathered.job.dir));
		ctx.step(lib);
		if (!gathered) continue; // a folder with no film in it, or the file went away
		let m = gathered;
		if (m.state === 'maybeCopy' && !(await ctx.shadowed(m.relInfo, m.mtime))) {
			// Set aside before, but no longer a duplicate: read it now, in its turn.
			const again = await gatherMovie(ctx, m.job, false);
			if (!again) continue;
			m = again;
		}
		if (m.state === 'cached') {
			ctx.seenVideos.add(m.id);
			foundAny = true;
		} else if (m.state === 'read') {
			let meta: MovieMeta | null = null;
			if (m.bytes !== null) {
				try {
					meta = parseMovieNfo(m.bytes.toString('utf-8'));
				} catch {
					meta = null;
				}
			}
			const id = meta?.tmdbId
				? 'tmdb-' + meta.tmdbId
				: meta?.imdbId
					? 'imdb-' + meta.imdbId
					: pathId(rel(m.media));
			const holder = await ctx.claim(id, m.relInfo);
			if (holder) {
				ctx.setAside(id, m.relInfo, m.mtime, holder);
			} else {
				const fname = parseMovieFilename(m.base);
				// Durable dateAdded: record on first sight (seed = the media file's mtime — best backfill
				// estimate), then always read the FROZEN value back for the feed/"added" ordering.
				ctx.markVideoSeen.run(id, Math.trunc(m.mediaMtimeS * 1000));
				const addedSec = ((ctx.getVideoSeen.get(id) as { t: number } | undefined)?.t ?? m.mediaMtimeS * 1000) / 1000;
				batch.push(buildMovieRow(meta, fname, id, chanId, m.media, addedSec, m.art, m.infoPath, m.mtime));
				ctx.seenVideos.add(id);
				ctx.indexedIds.add(id);
				ctx.counters.indexed++;
				foundAny = true;
			}
			await ctx.breathe();
		}
		// (else: a second copy of a movie another folder owns, see `claim`)
		if (++ctx.counters.processed % BATCH === 0) {
			if (batch.length) {
				ctx.upsertBatch(batch);
				batch = [];
			}
			ctx.onBatch(lib);
			await tick();
		}
	}

	if (batch.length) ctx.upsertBatch(batch);
	if (foundAny) {
		ctx.seenChannels.add(chanId);
		// The wall's genre chips: the DISTINCT union of its movies' visible genres, read back from the
		// just-flushed index (authoritative even on incremental scans, where re-parsing touched only
		// some files — a Set built while walking would overwrite the full list with a partial one).
		// Namespaced person:/set: relatedness entries are excluded.
		const genreRows = db()
			.prepare(
				`SELECT DISTINCT value AS g FROM videos v, json_each(v.tags)
				 WHERE v.channel_id = ? AND value NOT LIKE 'person:%' AND value NOT LIKE 'set:%'
				 ORDER BY value COLLATE NOCASE`
			)
			.all(chanId) as { g: string }[];
		ctx.enrichChannel.run({
			id: chanId, name: lib.name, kind: 'movies', lib: lib.id, yt: null, url: null, fc: null, poster: null, fanart: null,
			genres: genreRows.length ? JSON.stringify(genreRows.map((r) => r.g)) : null
		});
	}
	await tick();
}

/** One entry at the top of a movies library: a film's folder (`media` null until its main file is
 *  picked) or a film lying loose in the library's own folder. */
type MovieJob = { dir: string; media: string | null; genericArtOk: boolean };
type MovieFiles = {
	media: string;
	base: string;
	mediaMtimeS: number;
	bytes: Buffer | null;
	art: { poster: string | null; fanart: string | null };
};

/** One film's files: the main video, its `.nfo` when it has one (the bytes, parsed by the caller in
 *  turn) and its art. What is tracked for changes is the `.nfo`, else the video itself. */
async function gatherMovie(
	ctx: ScanCtx,
	job: MovieJob,
	checkCopy = true
): Promise<(Gathered<MovieFiles> & { job: MovieJob }) | null> {
	const media = job.media ?? (await mainFeature(ctx.list, job.dir));
	if (!media) return null;
	const base = path.parse(media).name;
	const nfoPath = await firstExisting(ctx.list, job.dir, [MOVIE_NFO, base + NFO_SUFFIX]);
	const sidecar = nfoPath ?? media; // what we track for the incremental mtime skip
	const mtime = await mtimeOf(sidecar);
	const mediaMtimeS = mtime === null ? null : await mtimeOf(media);
	if (mtime === null || mediaMtimeS === null) return null;
	const at: At = { infoPath: sidecar, relInfo: rel(sidecar), mtime };
	const known = settled(ctx, at, checkCopy, !ctx.full && !ctx.reparseMovies);
	if (known) return { ...known, job };
	const bytes = nfoPath ? await readBytes(nfoPath) : null;
	const art = await movieArt(ctx.list, job.dir, base, job.genericArtOk);
	return { ...at, state: 'read', job, media, base, mediaMtimeS, bytes, art };
}

// --- scan orchestration: a lock + last-run state for status + auto-rescan ------

let _scanning = false;
let _last: ScanStats | null = null;
let _lastError: string | null = null;
let _progress: ScanProgress | null = null;
/** Latched rerun: a runScan that collides with a running scan queues EXACTLY ONE follow-up (what
 *  each asked to re-read, merged) instead of being silently dropped — otherwise adding several
 *  libraries in quick succession indexed only the first (each add fires a background rescan; the
 *  rest hit the lock and vanished, leaving the LAST-added library invisible until the interval
 *  rescan). */
let _pending: { reread: Reread; why: string[] } | null = null;

/** Two requests as one scan: everything if either wants everything, else the libraries either
 *  names; a request that names none (even an empty list) still counts as asked for on purpose. */
export function mergeReread(a: Reread, b: Reread): Reread {
	if (a === true || b === true) return true;
	if (a === false) return b;
	if (b === false) return a;
	return [...new Set([...a, ...b])];
}

/** One line every HEARTBEAT_MS while a scan runs: where it is, how much it has read, how fast over
 *  the last interval, and a plain statement when nothing moved. With the per-library lines this is
 *  what tells a slow disk from a scan that reads more than it should. Returns the stop function. */
function heartbeat(startedAt: number): () => void {
	let last = { at: startedAt, bytes: 0, videos: 0, ops: 0 };
	const timer = setInterval(() => {
		const p = _progress;
		const lib = p?.libraries.find((l) => l.state === 'scanning');
		const now = { at: Date.now(), bytes: diskStats.bytes, videos: p?.videos ?? 0, ops: diskStats.ops };
		const where = lib
			? `reading ${lib.name}, folder ${Math.min(lib.done + 1, lib.total)} of ${lib.total}` +
				(lib.current ? ` ("${lib.current}")` : '')
			: 'finishing up';
		const rate = ((now.bytes - last.bytes) * 1000) / Math.max(1, now.at - last.at);
		const stuck = now.videos === last.videos && now.bytes === last.bytes && now.ops === last.ops;
		console.log(
			`[mytview] scan: ${secs(now.at - startedAt)}s in, ${where}; ${now.videos} items so far, ` +
				`${byteSize(now.bytes)} read (${byteSize(rate)}/s lately)` +
				(stuck ? '; NOTHING has moved since the last line: the disk is not answering' : '')
		);
		last = now;
	}, HEARTBEAT_MS);
	timer.unref();
	return () => clearInterval(timer);
}
/** Monotonic count of completed scans that CHANGED something (indexed or pruned > 0) — clients
 *  invalidate their cached loads when it moves, catching even scans too fast for their poll to see
 *  in the `scanning` flag. */
let _seq = 0;

export interface ScanStatus {
	scanning: boolean;
	everScanned: boolean;
	error: string | null;
	/** Live progress while `scanning`, null otherwise — see ScanProgress. */
	progress: ScanProgress | null;
	/** Bumped by every completed scan that changed the index — see _seq. */
	seq: number;
	last: ScanStats | null;
}

export function scanStatus(): ScanStatus {
	return {
		scanning: _scanning,
		everScanned: _last !== null,
		error: _lastError,
		progress: _scanning ? _progress : null,
		seq: _seq,
		last: _last
	};
}

/** For NON-scan writers that change the index (the federation sync): bump the completed-scan `seq`
 *  so every surface that invalidates on seq movement (web nav, status pollers) picks the change up
 *  without new plumbing. */
export function noteExternalIndexChange(): void {
	_seq++;
}

/** WS-I scan-time prebake: derive the card-size variants (thumb 480 / poster 320, the sizes the web
 *  and phone grids request) for everything indexed, SEQUENTIALLY through the bounded resize pipeline
 *  — so the warmer holds at most one slot and live requests always have capacity. Fire-and-forget
 *  after a scan that parsed anything; hits are single stat()s, failures fall back to originals. */
async function warmImageCache(onlyIds?: string[]): Promise<void> {
	// Local rows only — fed rows carry 'fed:*' path sentinels with no MEDIA_ROOT file behind them
	// (their art is cached by fedart.ts, which does its own warming on fetch).
	// A routine scan warms ONLY the rows it (re)parsed; the full sweep (every source + every channel
	// poster) runs for a big (re)index, where "changed" is most of the library anyway.
	const targeted = onlyIds != null && onlyIds.length > 0 && onlyIds.length <= 200;
	const videos = targeted
		? (onlyIds!.map((id) =>
				db().prepare('SELECT thumb_path, poster_path FROM videos WHERE id = ? AND peer_id IS NULL').get(id)
			).filter(Boolean) as { thumb_path: string | null; poster_path: string | null }[])
		: (db()
				.prepare('SELECT thumb_path, poster_path FROM videos WHERE peer_id IS NULL')
				.all() as { thumb_path: string | null; poster_path: string | null }[]);
	const channels = targeted
		? []
		: (db()
				.prepare('SELECT poster_path FROM channels WHERE peer_id IS NULL')
				.all() as { poster_path: string | null }[]);
	const jobs: [string | null, number][] = [
		...videos.flatMap((v): [string | null, number][] => [[v.thumb_path, 480], [v.poster_path, 320]]),
		...channels.map((c): [string | null, number] => [c.poster_path, 320])
	];
	const start = Date.now();
	let ensured = 0;
	for (const [rel, width] of jobs) {
		if (!rel) continue;
		try {
			const { absPath, stat } = await resolveInMediaRoot(rel);
			await warmImage(absPath, stat, width);
			ensured++;
		} catch {
			/* source vanished/unreadable — the image routes fall back to the original (or 404) anyway */
		}
	}
	if (ensured > 0) {
		console.log(
			`[mytview] prebake: image variants ensured for ${ensured} sources in ${Math.round((Date.now() - start) / 100) / 10}s`
		);
	}
}

/** Run a scan unless one is already in progress — in which case a single follow-up is QUEUED (see
 *  _pending) and null returns immediately. Returns stats, or null if queued/failed. `why` is who
 *  asked, for the log: "why did it start indexing again?" should be answerable from one line.
 *
 *  `queue: false` is for the INTERVAL timer: its scan is "look again in case something changed", and
 *  when a scan is already running that is happening anyway, so it is dropped (the next tick will
 *  look). Queued, it made every first index longer than it needed to be: the timer fired during the
 *  nine-minute first scan and a second full walk of the library started the moment it ended. A scan
 *  somebody ASKED for (a library added or edited, the Rescan button) still queues: it exists because
 *  something changed that the running scan may already have walked past. */
export async function runScan(
	reread: Reread = false,
	opts: { queue?: boolean; why?: string } = {}
): Promise<ScanStats | null> {
	const why = opts.why ?? '';
	if (_scanning) {
		if (opts.queue === false) {
			console.log(`[mytview] scan: ${why || 'a rescan'} skipped, a scan is already running`);
			return null;
		}
		_pending = {
			reread: _pending ? mergeReread(_pending.reread, reread) : reread,
			why: [...(_pending?.why ?? []), ...(why ? [why] : [])]
		};
		console.log(`[mytview] scan: requested while one is running${why ? ` (${why})` : ''} — queued a follow-up`);
		return null;
	}
	_scanning = true;
	_progress = null; // never a previous scan's numbers, not even for the first poll
	const stopHeartbeat = heartbeat(Date.now());
	try {
		_last = await scan(reread, why);
		_lastError = null;
		if (_last.indexed > 0 || _last.pruned > 0) _seq++;
		console.log(
			`[mytview] scan: done — ${_last.videos} videos (${_last.indexed} parsed, ${_last.pruned} pruned)` +
				`${_last.pruneSkipped ? ' [prune SKIPPED — safety valve]' : ''} in ${_last.elapsed_s}s; ` +
				`${diskStats.files} files read (${byteSize(diskStats.bytes)}), ${diskStats.ops} disk operations`
		);
		// Prebake image variants only when the scan actually (re)parsed something — an idle interval
		// rescan (indexed 0) skips even the stat sweep.
		if (_last.indexed > 0) void warmImageCache(_last.indexedIds);
		return _last;
	} catch (e) {
		_lastError = (e as Error).message;
		console.error('[mytview] scan failed:', _lastError);
		return null;
	} finally {
		stopHeartbeat();
		_scanning = false;
		_progress = null;
		if (_pending != null) {
			const next = _pending;
			_pending = null;
			console.log('[mytview] scan: running the queued follow-up');
			void runScan(next.reread, { why: next.why.join('; ') || 'a request made during the last scan' });
		}
	}
}
