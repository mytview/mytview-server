/**
 * A change to ONE library re-reads that library, not all of them (libraries.ts `Reread`,
 * `librariesTouching`, `rereadAfterEdit`; indexer.ts `scan`).
 *
 * Before this, adding, editing or deleting any library re-read every file of every library: on
 * the owner's disk two minutes and 11 GB of metadata for unticking a box (2026-12-24). Now:
 *
 *  - the libraries a change touches (the one changed, plus any whose folder overlaps it) are read
 *    in full, the others only where a file changed, which opens none of their metadata;
 *  - where folders overlap, the result is the same index a full scan writes;
 *  - an edit that changes neither folder nor format starts no scan, except a renamed movies library
 *    (the routine scan puts the new name on its tile);
 *  - a deleted library's rows go, down to an empty index, although a routine scan that sees nothing
 *    keeps the index (the dead-mount valve).
 *
 * Plus what the scan now says in the log and in the owner's progress: who asked for it, the folder
 * being read, the titles just added.
 */
import { describe, it, expect, afterAll, vi } from 'vitest';
import fs, { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { tempEnv, writeChannelVideo, writeMovie, writeShow } from './helpers';

const env = tempEnv();
const { scan, runScan, scanStatus, mergeReread } = await import('../src/lib/server/indexer');
const { db } = await import('../src/lib/server/db');
const { addLibrary, updateLibrary, deleteLibrary, getLibrary, listLibraries, librariesTouching, rereadAfterEdit } =
	await import('../src/lib/server/libraries');

afterAll(() => env.cleanup());

const M = env.mediaRoot;
const film = (title: string, id: number) =>
	`<movie><title>${title}</title><year>2011</year><genre>Drama</genre><uniqueid type="tmdb">${id}</uniqueid></movie>`;

// Three libraries side by side, a folder of films that is not a library yet, a spare folder, and a
// folder ("Mixed") that will hold a library inside a library.
for (const v of ['a1', 'a2', 'a3']) writeChannelVideo(M, 'Tube/chanA', v, { channel: 'Channel A' });
for (const v of ['b1', 'b2']) writeChannelVideo(M, 'Tube/chanB', v, { channel: 'Channel B' });
for (const v of ['a1', 'a2']) writeFileSync(path.join(M, 'Tube/chanA', v + '.jpg'), '');
writeShow(M, 'Shows', 'Show One', ['Drama']);
writeFileSync(path.join(M, 'Shows', 'Show One', 'poster.jpg'), '');
for (let i = 0; i < 4; i++) writeMovie(M, 'Films', `Film ${i} (2011)`, { nfo: film(`Film ${i}`, 100 + i), poster: true });
for (let i = 0; i < 2; i++) writeMovie(M, 'More', `More ${i} (2011)`, { nfo: film(`More ${i}`, 200 + i) });
writeMovie(M, 'Spare', 'Spare (2011)', { nfo: film('Spare', 300) });
for (const v of ['x1', 'x2']) writeChannelVideo(M, 'Mixed/chanX', v, { channel: 'Channel X' });
for (const v of ['k1', 'k2']) writeChannelVideo(M, 'Mixed/kids/chanK', v, { channel: 'Channel K' });

addLibrary('Tube', 'Tube', 'channels', false);
addLibrary('Shows', 'Shows', 'series', false);
addLibrary('Films', 'Films', 'movies', false);
const lib = (name: string) => listLibraries().find((l) => l.name === name)!;

/** The files a scan opens, relative to the media folder. */
async function opened(run: () => Promise<unknown>): Promise<string[]> {
	const reads = vi.spyOn(fs.promises, 'readFile');
	const opens = vi.spyOn(fs.promises, 'open');
	try {
		await run();
		return [...reads.mock.calls, ...opens.mock.calls].map((c) => path.relative(M, String(c[0]))).sort();
	} finally {
		reads.mockRestore();
		opens.mockRestore();
	}
}
/** Every show's tvshow.nfo is read on every scan, by design: not what these tests are about. */
const withoutShowFiles = (files: string[]) => files.filter((f) => path.basename(f) !== 'tvshow.nfo');

const videosOf = (channelId: string): string[] =>
	(db().prepare('SELECT id FROM videos WHERE channel_id = ? ORDER BY id').all(channelId) as { id: string }[]).map((r) => r.id);
const count = (table: 'videos' | 'channels'): number =>
	(db().prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
function dumpIndex(): string {
	const d = db();
	return JSON.stringify({
		videos: d.prepare('SELECT id, channel_id, title, year, poster_path, video_path, thumb_path, info_path FROM videos ORDER BY id').all(),
		channels: d.prepare('SELECT id, name, kind, library_id, video_count FROM channels ORDER BY id').all(),
		tags: d.prepare('SELECT video_id, tag FROM video_tags ORDER BY video_id, tag').all()
	});
}

describe('which libraries a change touches', () => {
	it('is the library at that folder, any library holding it and any library inside it', () => {
		const ids = (names: string[]) => names.map((n) => lib(n).id).sort();
		expect(librariesTouching(['Films']).sort()).toEqual(ids(['Films']));
		expect(librariesTouching(['Tube/chanA']).sort()).toEqual(ids(['Tube'])); // a folder inside a library
		expect(librariesTouching(['']).sort()).toEqual(ids(['Tube', 'Shows', 'Films'])); // the media folder holds them all
		expect(librariesTouching(['Film'])).toEqual([]); // a name that merely starts the same is another folder
		expect(librariesTouching(['Nowhere', null, undefined])).toEqual([]);
		expect(librariesTouching(['Shows', 'Tube']).sort()).toEqual(ids(['Tube', 'Shows']));
	});

	it('two requests merge into one scan', () => {
		expect(mergeReread(false, false)).toBe(false);
		expect(mergeReread(false, [3])).toEqual([3]);
		expect(mergeReread([], false)).toEqual([]); // still asked for on purpose
		expect(mergeReread([1, 2], [2, 3])).toEqual([1, 2, 3]);
		expect(mergeReread([1], true)).toBe(true);
	});
});

describe('a change to one library', () => {
	it('adding a library reads its files and none of the other libraries', async () => {
		await scan(true);
		expect(count('videos')).toBe(3 + 2 + 1 + 4);

		addLibrary('More', 'More', 'movies', false);
		let stats: Awaited<ReturnType<typeof scan>> | undefined;
		const files = withoutShowFiles(await opened(async () => (stats = await scan(librariesTouching(['More'])))));
		expect(files).toEqual(['More/More 0 (2011)/movie.nfo', 'More/More 1 (2011)/movie.nfo']);
		expect(stats!.indexed).toBe(2);
		expect(stats!.pruned).toBe(0);
		expect(videosOf('movies:' + lib('More').id)).toEqual(['tmdb-200', 'tmdb-201']);
		expect(count('videos')).toBe(12);
	});

	it('a box ticked or a name changed starts no scan; a renamed movies library gets the routine one', async () => {
		const films = lib('Films');
		const edit = (id: number, to: { name?: string; newPrivate?: boolean; showInRecent?: boolean }) => {
			const before = getLibrary(id)!;
			updateLibrary(
				id,
				to.name ?? before.name,
				before.path!,
				before.format,
				to.newPrivate ?? before.newPrivate,
				to.showInRecent ?? before.showInRecent
			);
			return rereadAfterEdit(before, getLibrary(id));
		};
		expect(edit(films.id, { showInRecent: false })).toBeNull();
		expect(edit(films.id, { newPrivate: true })).toBeNull();
		expect(edit(lib('Shows').id, { name: 'TV' })).toBeNull(); // the index holds no show library's name
		expect(edit(lib('TV').id, { name: 'Shows' })).toBeNull();

		const reread = edit(films.id, { name: 'Cinema' });
		expect(reread).toBe(false);
		const files = withoutShowFiles(await opened(() => scan(reread!)));
		expect(files).toEqual([]); // nothing re-read: the routine scan is enough
		const tile = db().prepare('SELECT name FROM channels WHERE id = ?').get('movies:' + films.id) as { name: string };
		expect(tile.name).toBe('Cinema');
	});

	it('a new folder re-reads that library alone: its old rows go, the new ones come', async () => {
		const more = lib('More');
		const before = getLibrary(more.id)!;
		updateLibrary(more.id, 'More', 'Spare', 'movies', false, true);
		const reread = rereadAfterEdit(before, getLibrary(more.id));
		expect(reread).toEqual([more.id]);

		let stats: Awaited<ReturnType<typeof scan>> | undefined;
		const files = withoutShowFiles(await opened(async () => (stats = await scan(reread!))));
		expect(files).toEqual(['Spare/Spare (2011)/movie.nfo']);
		expect(stats!.pruned).toBe(2);
		expect(videosOf('movies:' + more.id)).toEqual(['tmdb-300']);
		expect(videosOf('movies:' + lib('Cinema').id)).toHaveLength(4); // untouched
	});

	it('a new format re-reads that library alone', async () => {
		const more = lib('More');
		const before = getLibrary(more.id)!;
		updateLibrary(more.id, 'More', 'Spare', 'channels', false, true);
		expect(rereadAfterEdit(before, getLibrary(more.id))).toEqual([more.id]);
		// As channels, the folder holds no creator video: the film's row goes with its collection.
		const stats = await scan([more.id]);
		expect(stats.pruned).toBe(1);
		expect(db().prepare('SELECT 1 FROM channels WHERE id = ?').get('movies:' + more.id)).toBeUndefined();
	});

	it('a library added inside another is read with it, and the index is what a full scan writes', async () => {
		addLibrary('Mixed', 'Mixed', 'channels', false);
		await scan(librariesTouching(['Mixed']));
		// As one library, "kids" is a channel holding both videos.
		expect(videosOf('kids')).toEqual(['k1', 'k2']);

		addLibrary('Kids', path.join('Mixed', 'kids'), 'channels', false);
		const touched = librariesTouching([path.join('Mixed', 'kids')]);
		expect(touched.sort()).toEqual([lib('Mixed').id, lib('Kids').id].sort());
		const files = withoutShowFiles(await opened(() => scan(touched)));
		// Both overlapping libraries are read again, and nothing of Tube, Shows, Cinema or More.
		expect(files.every((f) => f.startsWith('Mixed' + path.sep))).toBe(true);
		expect(files).toHaveLength(4);
		// The videos moved to the channel they are in now; the old "kids" channel is gone.
		expect(videosOf('chanK')).toEqual(['k1', 'k2']);
		expect(videosOf('kids')).toEqual([]);
		expect(db().prepare('SELECT 1 FROM channels WHERE id = ?').get('kids')).toBeUndefined();

		const targeted = dumpIndex();
		await scan(true);
		expect(dumpIndex()).toBe(targeted);
	});

	it('a deleted library loses its rows without the others being read, down to an empty index', async () => {
		const kids = lib('Kids');
		const folder = kids.path;
		deleteLibrary(kids.id);
		// The library that held its folder takes the videos back, so that one is read again.
		const touched = librariesTouching([folder]);
		expect(touched).toEqual([lib('Mixed').id]);
		const files = withoutShowFiles(await opened(() => scan(touched)));
		expect(files.every((f) => f.startsWith('Mixed' + path.sep))).toBe(true);
		expect(videosOf('kids')).toEqual(['k1', 'k2']);

		const tube = lib('Tube');
		deleteLibrary(tube.id);
		expect(librariesTouching([tube.path])).toEqual([]); // nothing overlaps it
		const none = withoutShowFiles(await opened(() => scan([])));
		expect(none).toEqual([]);
		expect(videosOf('chanA')).toEqual([]);
		expect(count('videos')).toBeGreaterThan(0);

		for (const l of listLibraries()) deleteLibrary(l.id);
		// The routine scan refuses to empty an index (a dead mount looks the same)...
		const routine = await scan(false);
		expect(routine.pruneSkipped).toBe(true);
		expect(count('videos')).toBeGreaterThan(0);
		// ...the scan a deletion asks for does not.
		const asked = await scan([]);
		expect(asked.pruneSkipped).toBeUndefined();
		expect(count('videos')).toBe(0);
		expect(count('channels')).toBe(0);
	});
});

describe('what a scan says while it runs', () => {
	it('logs who asked, per library what it read, and merges the requests made meanwhile', async () => {
		addLibrary('Tube', 'Tube', 'channels', false);
		addLibrary('Films', 'Films', 'movies', false);
		const lines: string[] = [];
		const log = vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => void lines.push(a.join(' ')));
		try {
			const first = runScan(librariesTouching(['Tube', 'Films']), { why: 'libraries added: Tube, Films' });
			expect(await runScan([lib('Tube').id], { why: 'library edited: Tube' })).toBeNull();
			expect(await runScan(false, { why: 'rescan request' })).toBeNull();
			expect(await runScan(false, { queue: false, why: 'timer' })).toBeNull();
			await first;
			while (scanStatus().scanning) await new Promise((r) => setTimeout(r, 5)); // the follow-up
			await new Promise((r) => setTimeout(r, 20));
		} finally {
			log.mockRestore();
		}
		const started = lines.filter((l) => l.includes('scan: started'));
		expect(started).toHaveLength(2);
		expect(started[0]).toContain('(re-reading Tube, Films)');
		expect(started[0]).toContain('asked for by: libraries added: Tube, Films');
		// One follow-up for the two requests that queued; the timer's was dropped, and said so.
		expect(started[1]).toContain('(re-reading Tube)');
		expect(started[1]).toContain('asked for by: library edited: Tube; rescan request');
		expect(lines.some((l) => l.includes('timer skipped, a scan is already running'))).toBe(true);
		expect(lines.some((l) => /scan: Tube \(channels\) — 5 items, 5 read \(.+\), [\d.]+s/.test(l))).toBe(true);
		expect(lines.some((l) => /scan: done — 9 videos \(9 parsed, 0 pruned\) in [\d.]+s; 9 files read/.test(l))).toBe(true);
	}, 60_000);

	it("the owner's progress names the folder being read and the titles just added", async () => {
		mkdirSync(path.join(M, 'Shows'), { recursive: true });
		addLibrary('Shows', 'Shows', 'series', false);
		const current = new Set<string>();
		const found = new Map<number, { art: string; id: string; title: string }>();
		const run = runScan(true);
		while (scanStatus().scanning) {
			const p = scanStatus().progress;
			for (const l of p?.libraries ?? []) if (l.current) current.add(`${l.name}/${l.current}`);
			for (const f of p?.found ?? []) found.set(f.n, f);
			await new Promise((r) => setImmediate(r));
		}
		await run;
		expect(scanStatus().progress).toBeNull();
		// Whatever was caught in passing is a real folder of that library...
		expect(current.size).toBeGreaterThan(0);
		for (const c of current) expect(fs.existsSync(path.join(M, c))).toBe(true);
		// ...and a title that has the picture it is said to have: a film or a show by its poster, a
		// creator video by its thumbnail. Never an episode, never a video without a picture.
		expect(found.size).toBeGreaterThan(0);
		const art = (table: string, column: string, id: string) =>
			(db().prepare(`SELECT ${column} AS p FROM ${table} WHERE id = ?`).get(id) as { p: string | null } | undefined)?.p;
		for (const f of found.values()) {
			const picture = f.art === 'thumb' ? art('videos', 'thumb_path', f.id) : (art('channels', 'poster_path', f.id) ?? art('videos', 'poster_path', f.id));
			expect(picture, `${f.art} of ${f.id}`).toBeTruthy();
			expect(f.title).not.toBe('');
		}
		const ids = [...found.values()].map((f) => f.id);
		expect(ids).not.toContain('a3'); // a video with no thumbnail
		expect(ids.some((id) => id.startsWith('tvdb-'))).toBe(false);
	}, 60_000);
});
