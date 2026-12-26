/**
 * The scan reads several items' files at once and lists each folder once (indexer.ts: `readAhead`,
 * `Lister`). Neither may change what ends up in the index:
 *
 *  - results are handled in the order of the walk, however the reads finish, because the rule for
 *    the same id in two places depends on that order;
 *  - the index is the same row for row whether 2 items are read at once or 8;
 *  - a lookup answered from a folder's listing agrees with asking the disk, including for the
 *    things a listing cannot say (a symlink);
 *  - a scan asks for each folder's listing once.
 *
 * Plus the per-library progress the owner's screens draw (contract §status): every library of the
 * scan with its top-level folders counted up front and ticked off, sent to the owner only.
 */
import { describe, it, expect, afterAll, vi } from 'vitest';
import fs, { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { tempEnv, writeChannelVideo, writeMovie, writeShow } from './helpers';

const env = tempEnv();
const { scan, runScan, scanStatus, scanReadAhead, publicProgress } = await import('../src/lib/server/indexer');
const { db } = await import('../src/lib/server/db');
const { addLibrary } = await import('../src/lib/server/libraries');
const { createUser } = await import('../src/lib/server/auth');
const statusRoute = await import('../src/routes/api/status/+server');
const statusRouteV1 = await import('../src/routes/api/v1/status/+server');

afterAll(() => env.cleanup());

const M = env.mediaRoot;
const tmdb = (title: string, id: number) =>
	`<movie><title>${title}</title><year>2011</year><genre>Drama</genre><uniqueid type="tmdb">${id}</uniqueid></movie>`;
const episode = (title: string, tvdb: number, s: number, e: number) =>
	`<episodedetails><title>${title}</title><season>${s}</season><episode>${e}</episode><uniqueid type="tvdb">${tvdb}</uniqueid></episodedetails>`;

/** A library with everything the walks treat specially. */
function buildLibrary(): void {
	// Channels: videos of very different sizes (a large metadata file takes longer to read than the
	// small ones after it), the same video in two channels, a thumbnail per naming variant, a
	// metadata file with no video beside it, one that is not JSON.
	for (let c = 0; c < 4; c++) {
		for (let v = 0; v < 12; v++) {
			const id = `c${c}v${v}`;
			writeChannelVideo(M, `Tube/chan${c}`, id, {
				channel: `Channel ${c}`,
				tags: ['t' + (v % 3)],
				// every fourth file is large
				description: v % 4 === 0 ? 'x'.repeat(400_000) : 'short'
			});
			if (v % 3 === 0) writeFileSync(path.join(M, `Tube/chan${c}/${id}.jpg`), '');
			if (v % 3 === 1) writeFileSync(path.join(M, `Tube/chan${c}/${id}.mp4.webp`), '');
			if (v % 3 === 2) writeFileSync(path.join(M, `Tube/chan${c}/${id}-thumb.png`), '');
		}
	}
	writeChannelVideo(M, 'Tube/chan0', 'shared'); // also in chan2: chan0 sorts first and owns it
	writeChannelVideo(M, 'Tube/chan2', 'shared');
	writeFileSync(path.join(M, 'Tube/chan1/orphan.info.json'), JSON.stringify({ id: 'orphan' }));
	writeFileSync(path.join(M, 'Tube/chan1/broken.info.json'), '{ not json');
	writeFileSync(path.join(M, 'Tube/chan1/broken.mp4'), '');
	writeFileSync(path.join(M, 'Tube/chan3/poster.jpg'), '');

	// Shows: episodes with and without metadata, two different episodes stating one id, the same
	// episode in two shows, an episode whose metadata file is a symlink, a season poster.
	for (let s = 0; s < 3; s++) {
		writeShow(M, 'Shows', `Show ${s}`, ['Drama']);
		const season = path.join(M, 'Shows', `Show ${s}`, 'Season 1');
		for (let e = 2; e <= 9; e++) {
			const base = `Show ${s} - S01E0${e} - Part ${e}`;
			writeFileSync(path.join(season, base + '.mkv'), 'x');
			if (e % 2 === 0) writeFileSync(path.join(season, base + '.nfo'), episode(`Part ${e}`, 1000 * (s + 1) + e, 1, e));
			if (e % 3 === 0) writeFileSync(path.join(season, base + '-thumb.jpg'), '');
		}
	}
	const s0 = path.join(M, 'Shows', 'Show 0', 'Season 1');
	writeFileSync(path.join(s0, 'Show 0 - S01E10 - Twin A.mkv'), 'x');
	writeFileSync(path.join(s0, 'Show 0 - S01E10 - Twin A.nfo'), episode('Twin A', 777, 1, 10));
	writeFileSync(path.join(s0, 'Show 0 - S01E11 - Twin B.mkv'), 'x');
	writeFileSync(path.join(s0, 'Show 0 - S01E11 - Twin B.nfo'), episode('Twin B', 777, 1, 11));
	const s2 = path.join(M, 'Shows', 'Show 2', 'Season 1');
	writeFileSync(path.join(s2, 'Show 2 - S01E02 - Copy.mkv'), 'x'); // Show 0's episode 2, a second time
	writeFileSync(path.join(s2, 'Show 2 - S01E02 - Copy.nfo'), episode('Copy', 1002, 1, 2));
	mkdirSync(path.join(M, 'elsewhere'), { recursive: true });
	writeFileSync(path.join(M, 'elsewhere', 'linked.nfo'), episode('Linked', 4242, 1, 12));
	writeFileSync(path.join(s0, 'Show 0 - S01E12 - Linked.mkv'), 'x');
	symlinkSync(path.join(M, 'elsewhere', 'linked.nfo'), path.join(s0, 'Show 0 - S01E12 - Linked.nfo'));

	// Movies: with and without metadata, per-file art, two files in one folder, the same film in
	// two folders, a folder with no film, films lying loose, a trailer.
	for (let i = 0; i < 30; i++) {
		writeMovie(M, 'Movies', `Film ${String(i).padStart(2, '0')} (2011)`, {
			nfo: i % 5 === 4 ? null : tmdb(`Film ${i}`, 5000 + i),
			poster: i % 2 === 0,
			fanart: i % 3 === 0
		});
	}
	writeMovie(M, 'Movies', 'Film 03 (2011) 4K', { nfo: tmdb('Film 3', 5003) }); // a second copy of Film 03
	const multi = path.join(M, 'Movies', 'Film 07 (2011)');
	writeFileSync(path.join(multi, 'Film 07 (2011) - extended.mkv'), 'x'.repeat(5000)); // the larger file wins
	writeFileSync(path.join(multi, 'Film 07 (2011)-trailer.mkv'), 'x'.repeat(9000));
	writeFileSync(path.join(M, 'Movies', 'Film 11 (2011)', 'Film 11 (2011)-poster.jpg'), '');
	mkdirSync(path.join(M, 'Movies', 'Empty Folder'), { recursive: true });
	writeFileSync(path.join(M, 'Movies', 'Loose Film (1999).mkv'), 'x');
	writeFileSync(path.join(M, 'Movies', 'Loose Film (1999)-poster.jpg'), '');
	writeFileSync(path.join(M, 'Movies', 'Another-trailer.mkv'), 'x');
}

/** Everything a scan writes, in a stable order, without the columns that only say when. */
function dumpIndex(): string {
	const d = db();
	const videos = d
		.prepare(
			`SELECT id, channel_id, season_number, episode_number, year, poster_path, credits, title, description,
			        upload_date, duration, tags, chapters, video_path, thumb_path, info_path, mtime
			 FROM videos ORDER BY id`
		)
		.all();
	const channels = d
		.prepare('SELECT id, name, kind, library_id, poster_path, fanart_path, genres, description, credits, video_count FROM channels ORDER BY id')
		.all();
	const tags = d.prepare('SELECT video_id, tag FROM video_tags ORDER BY video_id, tag').all();
	const subs = d.prepare('SELECT video_id, sub_path FROM video_subtitles ORDER BY video_id, sub_path').all();
	return JSON.stringify({ videos, channels, tags, subs });
}

buildLibrary();
addLibrary('Tube', 'Tube', 'channels', false);
addLibrary('Shows', 'Shows', 'series', false);
addLibrary('Movies', 'Movies', 'movies', false);

describe('reading several items at once', () => {
	it('reads at most half the thread pool, and never fewer than 2', () => {
		const was = process.env.UV_THREADPOOL_SIZE;
		try {
			delete process.env.UV_THREADPOOL_SIZE;
			expect(scanReadAhead()).toBe(2);
			process.env.UV_THREADPOOL_SIZE = '16';
			expect(scanReadAhead()).toBe(8);
			process.env.UV_THREADPOOL_SIZE = '128';
			expect(scanReadAhead()).toBe(8);
			process.env.UV_THREADPOOL_SIZE = '1';
			expect(scanReadAhead()).toBe(2);
			process.env.UV_THREADPOOL_SIZE = 'lots';
			expect(scanReadAhead()).toBe(2);
		} finally {
			if (was === undefined) delete process.env.UV_THREADPOOL_SIZE;
			else process.env.UV_THREADPOOL_SIZE = was;
		}
	});

	it('writes the same index whether 2 or 8 items are read at once, with reads finishing out of order', async () => {
		// Make reads finish out of order on purpose: a large file's read is held back, so with 8 in
		// flight the small files after it are ready first.
		const realOpen = fs.promises.open.bind(fs.promises);
		const slowRead = vi.spyOn(fs.promises, 'open').mockImplementation((async (...args: Parameters<typeof realOpen>) => {
			const handle = await realOpen(...args);
			if ((await handle.stat()).size > 100_000) await new Promise((r) => setTimeout(r, 15));
			return handle;
		}) as typeof fs.promises.open);
		try {
			process.env.UV_THREADPOOL_SIZE = '4'; // 2 at once
			const first = await scan(true);
			const two = dumpIndex();

			process.env.UV_THREADPOOL_SIZE = '16'; // 8 at once
			const second = await scan(true);
			const eight = dumpIndex();

			expect(second.videos).toBe(first.videos);
			expect(second.indexed).toBe(first.indexed);
			expect(eight).toBe(two);
		} finally {
			slowRead.mockRestore();
		}

		const row = (id: string) =>
			db().prepare('SELECT channel_id, info_path, thumb_path, video_path, poster_path FROM videos WHERE id = ?').get(id) as
				| Record<string, string | null>
				| undefined;
		// The same id twice: the copy whose path sorts first owns it, as before.
		expect(row('shared')!.channel_id).toBe('chan0');
		expect(row('tmdb-5003')!.info_path).toBe('Movies/Film 03 (2011)/movie.nfo');
		expect(row('tvdb-1002')!.channel_id).toBe('series:Show 0');
		// Two different episodes stating one id are both listed.
		const twins = db().prepare(`SELECT title FROM videos WHERE channel_id = 'series:Show 0' AND title LIKE 'Twin %' ORDER BY title`).all();
		expect(twins).toEqual([{ title: 'Twin A' }, { title: 'Twin B' }]);
		// Lookups answered from a listing: each thumbnail naming, per-file art, the larger of two files.
		expect(row('c0v0')!.thumb_path).toBe('Tube/chan0/c0v0.jpg');
		expect(row('c0v1')!.thumb_path).toBe('Tube/chan0/c0v1.mp4.webp');
		expect(row('c0v2')!.thumb_path).toBe('Tube/chan0/c0v2-thumb.png');
		expect(row('tmdb-5007')!.video_path).toBe('Movies/Film 07 (2011)/Film 07 (2011) - extended.mkv');
		expect(row('tmdb-5011')!.poster_path).toBe('Movies/Film 11 (2011)/Film 11 (2011)-poster.jpg');
		expect(row('tmdb-5000')!.poster_path).toBe('Movies/Film 00 (2011)/poster.jpg');
		const loose = db().prepare(`SELECT poster_path FROM videos WHERE video_path = 'Movies/Loose Film (1999).mkv'`).get();
		expect(loose).toEqual({ poster_path: 'Movies/Loose Film (1999)-poster.jpg' });
		// What a listing cannot say is still asked of the disk: metadata that is a symlink is read.
		expect(db().prepare(`SELECT id FROM videos WHERE title = 'Linked'`).get()).toEqual({ id: 'tvdb-4242' });
		// Not videos: a metadata file with no video, one that is not JSON, a trailer, an empty folder.
		expect(row('orphan')).toBeUndefined();
		expect(db().prepare(`SELECT COUNT(*) AS n FROM videos WHERE video_path LIKE '%trailer%' OR video_path LIKE '%broken%'`).get()).toEqual({ n: 0 });
	}, 60_000);

	it('an unchanged library is walked again without opening the metadata of anything it holds', async () => {
		const reads = vi.spyOn(fs.promises, 'readFile');
		const opens = vi.spyOn(fs.promises, 'open');
		try {
			const stats = await scan();
			expect(stats.indexed).toBe(0);
			// Opened, as before this change: each show's tvshow.nfo (read on every scan, by design)
			// and the one file that is not JSON (it never became a video, so it is tried again).
			const opened = [...reads.mock.calls, ...opens.mock.calls].map((c) => path.basename(String(c[0])));
			expect(opened.sort()).toEqual(['broken.info.json', 'tvshow.nfo', 'tvshow.nfo', 'tvshow.nfo']);
		} finally {
			reads.mockRestore();
			opens.mockRestore();
		}
	});

	it('lists each folder once per scan', async () => {
		const lists = vi.spyOn(fs.promises, 'readdir');
		try {
			await scan(true);
			const asked = lists.mock.calls.map((c) => String(c[0]));
			const twice = asked.filter((d, i) => asked.indexOf(d) !== i);
			expect(twice).toEqual([]);
		} finally {
			lists.mockRestore();
		}
	});
});

describe('per-library progress', () => {
	it('counts every library up front, ticks its folders off, and ends complete', async () => {
		const run = runScan(true);
		type Lib = { name: string; state: string; done: number; total: number; videos: number };
		const snapshots: Lib[][] = [];
		let live: Lib[] = [];
		while (scanStatus().scanning) {
			const p = scanStatus().progress;
			if (p?.libraries.length) {
				live = p.libraries;
				snapshots.push(p.libraries.map((l) => ({ ...l })));
			}
			await new Promise((r) => setTimeout(r, 1));
		}
		expect(await run).not.toBeNull();
		expect(snapshots.length).toBeGreaterThan(2);
		snapshots.push(live.map((l) => ({ ...l }))); // how the scan left it (it can end between two polls)

		// Every snapshot lists the three libraries, in scan order, with the totals known from the start.
		for (const snap of snapshots) {
			expect(snap.map((l) => l.name)).toEqual(['Tube', 'Shows', 'Movies']);
			for (const l of snap) expect(l.done).toBeLessThanOrEqual(l.total);
		}
		const afterCount = snapshots.find((s) => s.every((l) => l.total > 0))!;
		expect(afterCount.map((l) => l.total)).toEqual([
			4, // channels
			3, // shows
			33 // 31 film folders + the empty folder + the loose film (the trailer is not counted)
		]);
		// Progress only moves forward, and one library is read at a time.
		for (let i = 1; i < snapshots.length; i++) {
			snapshots[i].forEach((l, n) => expect(l.done).toBeGreaterThanOrEqual(snapshots[i - 1][n].done));
			expect(snapshots[i].filter((l) => l.state === 'scanning').length).toBeLessThanOrEqual(1);
		}
		const last = snapshots[snapshots.length - 1];
		expect(last.map((l) => [l.state, l.done === l.total])).toEqual([['done', true], ['done', true], ['done', true]]);
		expect(last.map((l) => l.videos)).toEqual([
			49, // 48 videos + the one in two channels, counted once
			30, // 12 in Show 0 (pilot, 8, the twins, the linked one), 9 in each of the others; the copy stands aside
			31 // 30 folders with a film (the 4K copy stands aside) + the loose film
		]);
		expect(scanStatus().progress).toBeNull();
	}, 60_000);

	it('is sent to the owner only', async () => {
		const owner = await createUser('owner', 'password-1');
		const other = await createUser('viewer', 'password-2');
		const run = runScan(true);
		type Route = { GET: (event: never) => Response | Promise<Response> };
		const ask = async (route: Route, user: unknown) =>
			(await (await route.GET({ locals: { user } } as never)).json()).progress as Record<string, unknown> | null;
		let ownerSaw = false;
		let otherSaw = false;
		while (scanStatus().scanning) {
			for (const route of [statusRoute, statusRouteV1] as Route[]) {
				const o = await ask(route, owner);
				const v = await ask(route, other);
				if (o) {
					ownerSaw = true;
					expect(Array.isArray(o.libraries)).toBe(true);
				}
				if (v) {
					otherSaw = true;
					expect(v).not.toHaveProperty('libraries');
					expect(Object.keys(v).sort()).toEqual(['indexed', 'library', 'videos']);
				}
			}
			await new Promise((r) => setTimeout(r, 1));
		}
		await run;
		expect(ownerSaw && otherSaw).toBe(true);
		expect(publicProgress(null)).toBeNull();
	}, 60_000);

	it('a timer scan that meets a running scan is dropped, one that was asked for is queued', async () => {
		const seq0 = scanStatus().seq;
		const first = runScan(true);
		expect(await runScan(false, { queue: false })).toBeNull(); // the interval timer
		expect(await first).not.toBeNull();
		await new Promise((r) => setTimeout(r, 50));
		expect(scanStatus().scanning).toBe(false); // nothing was queued behind it
		expect(scanStatus().seq).toBe(seq0 + 1);
	}, 60_000);
});
