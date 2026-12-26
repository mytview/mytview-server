/**
 * Library suggestions: look at the media folder and say which folders inside it look like libraries.
 *
 * Powers the "Found in your media folder" card on /admin/libraries (and through it the desktop app's
 * first run). It SUGGESTS and nothing more: the owner ticks, renames and picks formats, and
 * `addSuggestedLibraries` then writes ordinary `libraries` rows. Nothing here is a second source of
 * truth for the indexer; it only reads what the indexer would read, with the indexer's own patterns.
 *
 * Three kinds of folder:
 *   item        one channel, one show or one movie
 *   collection  most of its subfolders are items of ONE kind: a library candidate
 *   holder      its subfolders are collections (or more holders): look inside, never suggest it
 *
 * How a folder is read: find the first video under it and look at the files beside that video (a
 * fixed depth does not work: one tool writes `Channel/video.mp4`, another
 * `Channel/Season 2024/<a folder per video>/video.mp4`). Folder NAMES are never a signal for the
 * format ("movies", "tv"): only what is inside counts. The one name pattern used is the season folder
 * ("Season 2"), which is how a show without a `tvshow.nfo` is told from a folder of shows.
 *
 * What gets a tick: a collection where at least half the sampled items carry metadata MytView reads
 * (a sidecar, an `.nfo`, a `Name (Year)` film). Without that it is still listed, unticked, with the
 * reason. A folder that fits no format (a mix, loose files, formats that are not listed) is reported
 * under "left out" with one sentence saying why. A folder with no videos is not mentioned at all.
 *
 * Nesting follows what the scan supports and no more:
 *   - a series or movies library is never suggested together with anything inside it;
 *   - a CHANNELS library may sit beside libraries that are its IMMEDIATE subfolders (the scan leaves
 *     those out of it, `childLibraryDirs` in indexer.ts), so `kids` (channels) next to `kids/shows`
 *     and `kids/movies` is a valid set. It is ticked only with two or more channels of its own: one
 *     folder among sub-libraries is thin evidence, and adding a library nobody expected is worse
 *     than leaving one tick to the owner;
 *   - a folder that is already a library is not looked into.
 *
 * Cost: `fs.promises` only (same rule as the scan: nothing here may block the event loop), each
 * folder judged from a SAMPLE of its subfolders, a cap on entries read per folder, and one budget of
 * folder reads and seconds for the whole run. Over budget the result is marked `partial` and holds
 * what was found until then. Measured on the owner's library over NFS (about 2,500 folders at the
 * levels that count): 50 ms with the mount's cache warm; a first look after mounting takes longer.
 */
import fsp from 'node:fs/promises';
import path from 'node:path';
import { MEDIA_ROOT } from './config';
import { INFO_SUFFIX, MEDIA_EXTS, MOVIE_NFO, NAME_YEAR, NFO_SUFFIX, NON_FEATURE, SXXEXX } from './indexer';
import { addLibrary, listLibraries, normalizeLibraryPath, type LibraryFormat } from './libraries';
import { showsInRecentByDefault } from '$lib/libraryDefaults';

export interface LibrarySuggestion {
	/** MEDIA_ROOT-relative folder; '' = the media folder itself. */
	path: string;
	/** Proposed display name (the owner can change it before adding). */
	name: string;
	format: LibraryFormat;
	/** Ticked by default. False = listed, but the owner decides (the reason says what is missing). */
	confident: boolean;
	/** Channels, shows or movies counted (an estimate when the folder was sampled). */
	items: number;
	/** One plain sentence for the owner. */
	reason: string;
	/** A few of the channels, shows or movies found, by folder name, so the owner sees WHAT it is. */
	examples: string[];
	/** Proposed "show in Recent" for this format (libraryDefaults.ts): off for movies. */
	showInRecent: boolean;
}

export interface LeftOutFolder {
	path: string;
	reason: string;
}

export interface SuggestResult {
	suggestions: LibrarySuggestion[];
	leftOut: LeftOutFolder[];
	/** The run hit its budget: what is listed is right, but the folder was not read to the end. */
	partial: boolean;
	ms: number;
}

// --- limits ---------------------------------------------------------------------------------------

/** Subfolders looked at when judging the media folder or a folder directly inside it (where
 *  libraries usually are). */
const SAMPLE_TOP = 24;
/** Subfolders looked at when judging a folder further down. */
const SAMPLE_NESTED = 8;
/** A library can sit this many folders below the media folder (`a/b/c`). */
const MAX_DEPTH = 3;
/** How far below a folder its first video is searched for. */
const VIDEO_DEPTH = 4;
/** Entries read from one folder: enough to count a big library's subfolders and to see every file
 *  of a channel kept flat. */
const PER_DIR = 10_000;
const MAX_READS = 6000;
const BUDGET_MS = 20_000;
const PARALLEL = 6;
/** Share of a folder's items that must be of one kind for it to be a collection of that kind. */
const ONE_KIND = 0.8;
/** Share that must carry metadata for the suggestion to be ticked. */
const WITH_METADATA = 0.5;
const SIDECAR_MAX_BYTES = 8 * 1024 * 1024;
/** Folder names shown with a suggestion, so the owner recognises what was found. */
const EXAMPLES = 4;

/** Season folders, as the tools that write shows name them. See the header: the only name pattern. */
const SEASON_DIR = /^(season|series|temporada|staffel|saison|stagione|seizoen)[ ._-]*\d+$|^specials$|^(19|20)\d{2}$|^s\d{1,2}$/i;
/** Video files the scan does not list. Seen only to say WHY a folder full of them is left out. */
const OTHER_VIDEO = ['.avi', '.mov', '.ts', '.m2ts', '.mpg', '.mpeg', '.wmv', '.flv'];
/** Folders a NAS or an operating system keeps for itself. */
const isJunk = (name: string): boolean =>
	name.startsWith('.') ||
	name.startsWith('@') ||
	name.startsWith('#') ||
	name.startsWith('$') ||
	name === 'lost+found' ||
	name === 'System Volume Information';

type ItemKind = 'channel' | 'show' | 'movie' | 'video' | 'loose';
type Family = 'channel' | 'show' | 'movie';
const FORMAT: Record<Family, LibraryFormat> = { channel: 'channels', show: 'series', movie: 'movies' };
const label = (k: Family, n: number): string => (n === 1 ? k : k + 's');

interface Entry {
	name: string;
	dir: boolean;
}

interface Ctx {
	/** Folders that are libraries already (path → format). */
	taken: Map<string, LibraryFormat>;
	out: LibrarySuggestion[];
	leftOut: LeftOutFolder[];
	reads: number;
	started: number;
	partial: boolean;
}

/** What one folder is, going by its own files. */
interface Probe {
	/** `video` = exactly one video with its sidecar (a folder per video, or a channel of one).
	 *  `films` = two or more films lying directly in the folder: a movies library on its own.
	 *  `deeper` = its videos are in subfolders that are not seasons: the subfolders decide. */
	kind: ItemKind | 'films' | 'deeper' | 'none';
	strong: boolean;
	/** A sidecar beside its first video, to tell one channel from several. */
	sidecar: string | null;
	subdirs: string[];
	/** Films lying directly in the folder (a movies library may hold them beside film folders). */
	films: number;
	/** The first few of those films, by file name without the extension. */
	filmNames: string[];
	/** An extension of video files the scan does not list, when that is all there is. */
	other: string | null;
}

type Verdict =
	| { is: 'item'; kind: ItemKind; strong: boolean; sidecar: string | null; name: string }
	| { is: 'library'; path: string }
	| { is: 'holder' }
	| { is: 'none'; other: string | null };

// --- reading folders ------------------------------------------------------------------------------

const overBudget = (ctx: Ctx): boolean => {
	if (ctx.reads >= MAX_READS || Date.now() - ctx.started >= BUDGET_MS) ctx.partial = true;
	return ctx.partial;
};

/** Up to PER_DIR entries of a folder, junk left out. Empty when unreadable or over budget. */
async function list(ctx: Ctx, dir: string): Promise<Entry[]> {
	if (overBudget(ctx)) return [];
	ctx.reads++;
	const out: Entry[] = [];
	try {
		const handle = await fsp.opendir(dir, { bufferSize: 128 });
		let seen = 0;
		for await (const e of handle) {
			if (++seen > PER_DIR) break; // leaving the loop closes the handle
			if (isJunk(e.name)) continue;
			if (e.isDirectory()) out.push({ name: e.name, dir: true });
			else if (e.isFile()) out.push({ name: e.name, dir: false });
		}
	} catch {
		/* unreadable: nothing to say about it */
	}
	return out;
}

const ext = (name: string): string => path.extname(name).toLowerCase();
const stem = (name: string): string => path.parse(name).name;
/** A video the scan would list (trailers and samples beside a film are not the film). */
const isVideo = (name: string): boolean => MEDIA_EXTS.includes(ext(name)) && !NON_FEATURE.test(stem(name));
const otherVideo = (names: string[]): string | null => {
	for (const n of names) if (OTHER_VIDEO.includes(ext(n))) return ext(n);
	return null;
};
/** The sidecar that belongs to one of these videos (a channel's own metafile has no video beside it). */
function pairedSidecar(names: string[], videos: string[]): string | null {
	const stems = new Set(videos.map(stem));
	for (const n of names) if (n.endsWith(INFO_SUFFIX) && stems.has(n.slice(0, -INFO_SUFFIX.length))) return n;
	return null;
}

interface Found {
	dir: string;
	/** File names beside the video. */
	names: string[];
	/** Folder names walked from the start folder down to it; empty = the start folder itself. */
	trail: string[];
}

/** The first video under a folder, breadth first, following the first three subfolders per level. */
async function firstVideo(
	ctx: Ctx,
	dir: string,
	here: Entry[]
): Promise<{ found: Found | null; other: string | null }> {
	let other: string | null = null;
	const queue: { dir: string; entries: Entry[] | null; trail: string[] }[] = [{ dir, entries: here, trail: [] }];
	while (queue.length) {
		const at = queue.shift()!;
		const entries = at.entries ?? (await list(ctx, at.dir));
		const names = entries.filter((e) => !e.dir).map((e) => e.name);
		if (names.some(isVideo)) return { found: { dir: at.dir, names, trail: at.trail }, other };
		other ??= otherVideo(names);
		if (at.trail.length >= VIDEO_DEPTH) continue;
		const subs = entries
			.filter((e) => e.dir)
			.map((e) => e.name)
			.sort()
			.slice(0, 3);
		for (const s of subs) queue.push({ dir: path.join(at.dir, s), entries: null, trail: [...at.trail, s] });
	}
	return { found: null, other };
}

// --- one folder -----------------------------------------------------------------------------------

async function probe(ctx: Ctx, dir: string, name: string): Promise<Probe> {
	const here = await list(ctx, dir);
	const names = here.filter((e) => !e.dir).map((e) => e.name);
	const lower = new Set(names.map((n) => n.toLowerCase()));
	const subdirs = here
		.filter((e) => e.dir)
		.map((e) => e.name)
		.sort();
	const videos = names.filter(isVideo);
	const hasNfo = (video: string): boolean => lower.has((stem(video) + NFO_SUFFIX).toLowerCase());
	const base = { sidecar: null as string | null, subdirs, films: 0, filmNames: [] as string[], other: null as string | null };

	// A show's own metadata file settles it: one show, or one creator channel laid out as a show
	// (the scan reads such a folder as a channel when its videos carry sidecars).
	if (lower.has('tvshow.nfo')) {
		const { found, other } = await firstVideo(ctx, dir, here);
		if (!found) return { ...base, kind: 'none', strong: false, other };
		const side = pairedSidecar(found.names, found.names.filter(isVideo));
		return {
			...base,
			kind: side ? 'channel' : 'show',
			strong: true,
			sidecar: side ? path.join(found.dir, side) : null
		};
	}

	if (videos.length) {
		const side = pairedSidecar(names, videos);
		if (side) {
			return { ...base, kind: videos.length === 1 ? 'video' : 'channel', strong: true, sidecar: path.join(dir, side) };
		}
		if (lower.has(MOVIE_NFO)) return { ...base, kind: 'movie', strong: true };
		const episodes = videos.filter((v) => SXXEXX.test(v));
		if (episodes.length) return { ...base, kind: 'show', strong: episodes.some(hasNfo) };
		if (NAME_YEAR.test(name)) return { ...base, kind: 'movie', strong: true };
		// Films lying in the folder: each named `Title (Year)` or with its own `.nfo`.
		const filmFiles = videos.filter((v) => NAME_YEAR.test(v) || hasNfo(v)).sort();
		const films = filmFiles.length;
		const filmNames = filmFiles.slice(0, EXAMPLES).map(stem);
		const below = subdirs.length ? (await firstVideo(ctx, dir, here.filter((e) => e.dir))).found : null;
		if (below) return { ...base, kind: 'deeper', strong: false, films, filmNames }; // the subfolders decide
		if (videos.length === 1) return { ...base, kind: 'movie', strong: films === 1 };
		if (films / videos.length >= ONE_KIND) return { ...base, kind: 'films', strong: true, films, filmNames };
		return { ...base, kind: 'loose', strong: false };
	}

	if (!subdirs.length) return { ...base, kind: 'none', strong: false, other: otherVideo(names) };
	const { found, other } = await firstVideo(ctx, dir, here);
	if (!found) return { ...base, kind: 'none', strong: false, other: other ?? otherVideo(names) };
	if (SEASON_DIR.test(found.trail[0])) {
		const vids = found.names.filter(isVideo);
		const side = pairedSidecar(found.names, vids);
		if (side) return { ...base, kind: 'channel', strong: true, sidecar: path.join(found.dir, side) };
		const beside = new Set(found.names.map((n) => n.toLowerCase()));
		const strong = vids.some((v) => SXXEXX.test(v) && beside.has((stem(v) + NFO_SUFFIX).toLowerCase()));
		return { ...base, kind: 'show', strong };
	}
	return { ...base, kind: 'deeper', strong: false };
}

/** Which channel a sidecar says its video belongs to (text search: no need to parse the whole file). */
async function channelOf(ctx: Ctx, sidecar: string): Promise<string | null> {
	if (overBudget(ctx)) return null;
	ctx.reads++;
	try {
		if ((await fsp.stat(sidecar)).size > SIDECAR_MAX_BYTES) return null;
		const text = await fsp.readFile(sidecar, 'utf-8');
		for (const key of ['channel_id', 'uploader_id', 'channel', 'uploader']) {
			const m = new RegExp(`"${key}"\\s*:\\s*"([^"]+)"`).exec(text);
			if (m) return key + ':' + m[1];
		}
	} catch {
		/* unreadable: unknown */
	}
	return null;
}

/** Folders that each hold ONE video with its sidecar: are they one channel (a folder per video) or
 *  several channels of one video each? The sidecars say. Unknown counts as one channel. */
async function oneChannel(ctx: Ctx, sidecars: (string | null)[]): Promise<boolean> {
	const ids = new Set<string>();
	for (const s of sidecars.filter((x): x is string => !!x).slice(0, 3)) {
		const id = await channelOf(ctx, s);
		if (id) ids.add(id);
	}
	return ids.size <= 1;
}

// --- a folder and what is inside it ---------------------------------------------------------------

function sample<T>(all: T[], n: number): T[] {
	if (all.length <= n) return all;
	const out: T[] = [];
	for (let i = 0; i < n; i++) out.push(all[Math.floor((i * all.length) / n)]);
	return out;
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
	const out = new Array<R>(items.length);
	let next = 0;
	const worker = async (): Promise<void> => {
		while (next < items.length) {
			const i = next++;
			out[i] = await fn(items[i]);
		}
	};
	await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
	return out;
}

const join = (rel: string, name: string): string => (rel ? rel + '/' + name : name);
const show = (rel: string): string => rel || 'the media folder';
function listOf(parts: string[]): string {
	if (parts.length <= 1) return parts.join('');
	return parts.slice(0, -1).join(', ') + ' and ' + parts[parts.length - 1];
}

/** Proposed library name: the folder's path as words, each word's FIRST letter raised and the rest
 *  left alone (the label rule in docs/api-client-contract.md §libraries). */
export function suggestedName(rel: string, format: LibraryFormat): string {
	const words = rel
		.split('/')
		.join(' ')
		.replace(/_+/g, ' ')
		.split(/\s+/)
		.filter(Boolean);
	if (!words.length) return format === 'series' ? 'Shows' : format === 'movies' ? 'Movies' : 'Channels';
	return words.map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
}

/** Forget what was found under a folder that turned out to be a library itself. */
function dropInside(ctx: Ctx, rel: string): void {
	const inside = (p: string): boolean => (rel ? p.startsWith(rel + '/') : p !== '');
	ctx.out = ctx.out.filter((s) => !inside(s.path));
	ctx.leftOut = ctx.leftOut.filter((s) => !inside(s.path));
}

async function inspect(ctx: Ctx, dir: string, rel: string, depth: number, known?: Probe): Promise<Verdict> {
	const name = path.basename(dir);
	const p = known ?? (await probe(ctx, dir, name));
	if (p.kind === 'none') return { is: 'none', other: p.other };
	if (p.kind === 'films') {
		ctx.out.push({
			path: rel,
			name: suggestedName(rel, 'movies'),
			format: 'movies',
			confident: true,
			items: p.films,
			reason: `${p.films} movies, as files in this folder.`,
			examples: p.filmNames,
			showInRecent: showsInRecentByDefault('movies')
		});
		return { is: 'library', path: rel };
	}
	if (p.kind !== 'deeper') return { is: 'item', kind: p.kind, strong: p.strong, sidecar: p.sidecar, name };
	if (depth > MAX_DEPTH) return { is: 'none', other: null }; // further down than a library is looked for

	// First a shallow look at a sample of the subfolders ...
	const picks = sample(p.subdirs, depth <= 1 ? SAMPLE_TOP : SAMPLE_NESTED);
	const looks = await mapLimit(picks, PARALLEL, async (n) => {
		const childRel = join(rel, n);
		if (ctx.taken.has(childRel)) return { n, childRel, taken: true, probe: null as Probe | null };
		return { n, childRel, taken: false, probe: await probe(ctx, path.join(dir, n), n) };
	});

	const items: Extract<Verdict, { is: 'item' }>[] = [];
	const unresolved: typeof looks = [];
	const libs: string[] = [];
	let holders = 0;
	let takenInside = false;
	const unlisted: { path: string; ext: string }[] = [];
	for (const l of looks) {
		if (l.taken) {
			libs.push(l.childRel);
			takenInside = true;
		} else if (l.probe!.kind === 'none') {
			if (l.probe!.other) unlisted.push({ path: l.childRel, ext: l.probe!.other });
		} else if (l.probe!.kind === 'deeper' || l.probe!.kind === 'films') {
			unresolved.push(l);
		} else {
			items.push({ is: 'item', kind: l.probe!.kind, strong: l.probe!.strong, sidecar: l.probe!.sidecar, name: l.n });
		}
	}

	// ... which is enough when the folder is plainly a collection of shows or of movies: the odd
	// subfolder that is something else stays inside it and is not looked into.
	const early = tally(items, p.films);
	const settled =
		!takenInside &&
		early.best != null &&
		early.best !== 'channel' &&
		early.count[early.best] / early.n >= ONE_KIND &&
		items.length >= unresolved.length;

	if (!settled) {
		// Otherwise the subfolders that are not plain items are read the same way, one level down.
		for (const l of unresolved) {
			const v = await inspect(ctx, path.join(dir, l.n), l.childRel, depth + 1, l.probe!);
			if (v.is === 'item') items.push(v);
			else if (v.is === 'library') libs.push(v.path);
			else if (v.is === 'holder') holders++;
			else if (v.other) unlisted.push({ path: l.childRel, ext: v.other });
		}
	}
	const inner = libs.length + holders;
	const explain = (): void => {
		for (const u of unlisted) {
			ctx.leftOut.push({ path: u.path, reason: `Only video formats MytView does not list (${u.ext}).` });
		}
	};

	if (!items.length && !p.films) {
		explain();
		return inner || unlisted.length ? { is: 'holder' } : { is: 'none', other: null };
	}

	// Subfolders that each hold one video with its sidecar: this folder is ONE channel.
	if (!inner && !p.films && items.length >= 2 && items.every((i) => i.kind === 'video')) {
		if (await oneChannel(ctx, items.map((i) => i.sidecar))) {
			return { is: 'item', kind: 'channel', strong: true, sidecar: items[0].sidecar, name };
		}
	}

	const t = tally(items, p.films);
	if (!t.best) {
		explain();
		ctx.leftOut.push({ path: rel, reason: 'The videos here follow no layout MytView reads.' });
		return { is: 'holder' };
	}
	const share = t.count[t.best] / t.n;
	if (share < ONE_KIND) {
		const parts = (['channel', 'show', 'movie'] as Family[])
			.filter((k) => t.count[k])
			.map((k) => `${t.count[k]} ${label(k, t.count[k])}`);
		if (t.loose) parts.push(`${t.loose} with no layout MytView reads`);
		explain();
		ctx.leftOut.push({
			path: rel,
			reason: `A mix (${listOf(parts)}). A library holds one kind: give each kind a folder of its own.`
		});
		return { is: 'holder' };
	}

	const format = FORMAT[t.best];
	const count = t.count[t.best];
	const what = label(t.best, count);
	if (format !== 'channels' && inner) {
		if (takenInside || inner > count) {
			// The libraries inside win: a shows or movies library cannot hold another library.
			explain();
			ctx.leftOut.push({
				path: rel,
				reason: `${count} ${what} beside the libraries inside this folder. Move ${count === 1 ? 'it' : 'them'} into a folder of ${count === 1 ? 'its' : 'their'} own to list ${count === 1 ? 'it' : 'them'}.`
			});
			return { is: 'holder' };
		}
		dropInside(ctx, rel); // this folder wins: what was found inside it stays inside it
	}

	const sampledAll = picks.length === p.subdirs.length;
	const total = sampledAll
		? count
		: Math.max(count, Math.round((p.subdirs.length * (count - (t.best === 'movie' ? p.films : 0))) / picks.length)) +
			(t.best === 'movie' ? p.films : 0);
	let confident = t.strong[t.best] / t.n >= WITH_METADATA;
	let title = suggestedName(rel, format);
	const examples = [
		...items.filter((i) => (i.kind === 'video' ? 'channel' : i.kind) === t.best).map((i) => i.name),
		...(t.best === 'movie' ? p.filmNames : [])
	].slice(0, EXAMPLES);
	let reason = sampledAll
		? `${count} ${what}.`
		: `About ${total} ${label(t.best, total)}, going by the ${picks.length} folders looked at.`;
	if (!confident) {
		const s = t.strong[t.best];
		reason =
			`Looks like ${label(t.best, 2)}, but ${s === 0 ? 'none' : 'only ' + s} of the ${t.n} looked at ` +
			`${s === 1 ? 'carries' : 'carry'} metadata MytView reads.`;
	} else if (format === 'channels' && inner) {
		// Channels beside libraries that sit directly in this folder: see the header.
		const beside = libs.length ? listOf(libs.map((l) => path.basename(l))) : 'the folders listed here';
		if (holders) {
			confident = false;
			reason = `${count} ${what} here, beside folders that hold libraries further down. Those folders would show up as empty channels.`;
		} else if (count < 2) {
			// The owner thinks of the CHANNEL ("singalong"), not of its parent folder: the row is
			// named after it and says in so many words what ticking does.
			confident = false;
			const one = items.find((i) => i.kind === 'channel' || i.kind === 'video')?.name;
			if (one) title = suggestedName(join(rel, one), format);
			reason =
				`One channel on its own${one ? `: ${one}` : ''}. A channels library is the folder that holds channels, ` +
				`so ticking this adds ${rel ? 'the folder ' + rel : 'the media folder'} as a library that lists it; ${beside} ${libs.length === 1 ? 'stays a library' : 'stay libraries'} of ${libs.length === 1 ? 'its' : 'their'} own.`;
		} else {
			reason = `${reason.slice(0, -1)}, beside ${beside}, which ${libs.length === 1 ? 'stays a library' : 'stay libraries'} of ${libs.length === 1 ? 'its' : 'their'} own.`;
		}
	}

	ctx.out.push({
		path: rel,
		name: title,
		format,
		confident,
		items: total,
		reason,
		examples,
		showInRecent: showsInRecentByDefault(format)
	});
	return { is: 'library', path: rel };
}

function tally(
	items: Extract<Verdict, { is: 'item' }>[],
	films: number
): { count: Record<Family, number>; strong: Record<Family, number>; loose: number; n: number; best: Family | null } {
	const count: Record<Family, number> = { channel: 0, show: 0, movie: films };
	const strong: Record<Family, number> = { channel: 0, show: 0, movie: films };
	let loose = 0;
	for (const i of items) {
		if (i.kind === 'loose') {
			loose++;
			continue;
		}
		const k: Family = i.kind === 'video' ? 'channel' : i.kind;
		count[k]++;
		if (i.strong) strong[k]++;
	}
	let best: Family | null = null;
	for (const k of ['channel', 'show', 'movie'] as Family[]) {
		if (!count[k]) continue;
		if (!best || count[k] > count[best] || (count[k] === count[best] && strong[k] > strong[best])) best = k;
	}
	return { count, strong, loose, n: count.channel + count.show + count.movie + loose, best };
}

// --- entry points ---------------------------------------------------------------------------------

let running: Promise<SuggestResult> | null = null;

/** Look at the media folder and suggest libraries. Never throws; one run at a time (a second caller
 *  gets the run in progress). Reads only. */
export function suggestLibraries(): Promise<SuggestResult> {
	running ??= run().finally(() => {
		running = null;
	});
	return running;
}

async function run(): Promise<SuggestResult> {
	const taken = new Map<string, LibraryFormat>();
	for (const l of listLibraries()) if (l.path != null) taken.set(l.path, l.format);
	const ctx: Ctx = { taken, out: [], leftOut: [], reads: 0, started: Date.now(), partial: false };
	try {
		if (!taken.has('')) {
			const v = await inspect(ctx, MEDIA_ROOT, '', 0);
			if (v.is === 'item') {
				const kind = v.kind === 'video' || v.kind === 'channel' ? 'channel' : v.kind === 'loose' ? null : v.kind;
				ctx.leftOut.push({
					path: '',
					reason: kind
						? `This folder is one ${kind} on its own. A library is the folder that holds ${kind}s: choose the folder above it.`
						: 'The videos here follow no layout MytView reads.'
				});
			} else if (v.is === 'none' && v.other) {
				ctx.leftOut.push({ path: '', reason: `Only video formats MytView does not list (${v.other}).` });
			}
		}
	} catch (e) {
		console.warn('[mytview] library suggestions stopped early:', e instanceof Error ? e.message : e);
		ctx.partial = true;
	}
	const byPath = (a: { path: string }, b: { path: string }): number => a.path.localeCompare(b.path);
	return {
		// The ticked ones first, then the ones left to the owner; by folder within each.
		suggestions: ctx.out.sort((a, b) => Number(b.confident) - Number(a.confident) || byPath(a, b)),
		leftOut: ctx.leftOut.sort(byPath),
		partial: ctx.partial,
		ms: Date.now() - ctx.started
	};
}

export interface SuggestedPick {
	path: string;
	name: string;
	format: string;
	/** Left out = the format's default (libraryDefaults.ts). */
	showInRecent?: boolean;
}

/** Add the libraries the owner ticked. Each row stands alone: a bad one is reported and the rest are
 *  still added. The caller starts the scan. */
export function addSuggestedLibraries(picks: SuggestedPick[]): { added: string[]; errors: string[] } {
	const added: string[] = [];
	const errors: string[] = [];
	for (const pick of picks) {
		const where = pick.path ? `"${pick.path}"` : 'the media folder';
		const name = pick.name.trim();
		const rel = normalizeLibraryPath(pick.path);
		if (!name) errors.push(`${where}: a name is required.`);
		else if (pick.format !== 'channels' && pick.format !== 'series' && pick.format !== 'movies') {
			errors.push(`${where}: pick a format.`);
		} else if (rel == null) errors.push(`${where} is outside the media folder.`);
		else {
			try {
				addLibrary(name, rel, pick.format, false, pick.showInRecent ?? showsInRecentByDefault(pick.format));
				added.push(name);
			} catch {
				errors.push(`${where}: another library already uses that folder.`); // UNIQUE(path)
			}
		}
	}
	return { added, errors };
}
