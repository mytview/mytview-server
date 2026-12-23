/**
 * The same content id in two places (a film copied into a second channel folder, a movie kept in
 * two folders). One copy must own the id and KEEP it: the owner is the copy whose metadata file
 * sorts first by path (folder by folder), the same on every scan and after an index rebuild.
 *
 * Found on the owner's demo library (2026-12-23): five films sat in two channel folders with the
 * same ids, and every scan handed them to the other folder, so a channel showed five videos, then
 * none, then five again, every five minutes. Cause: the scan skips unchanged files by PATH, the
 * row keeps only the current owner's path, so the other copy always looked new and took the row.
 */
import { describe, it, expect, afterAll } from 'vitest';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { tempEnv, writeChannelVideo, writeMovie } from './helpers';

const env = tempEnv();
const { scan } = await import('../src/lib/server/indexer');
const { db } = await import('../src/lib/server/db');
const { addLibrary } = await import('../src/lib/server/libraries');

addLibrary('Channels', 'Tube', 'channels', false);
addLibrary('Films', 'Movies', 'movies', false);
addLibrary('Shows', 'Shows', 'series', false);
for (const dir of ['Tube', 'Movies', 'Shows']) mkdirSync(path.join(env.mediaRoot, dir), { recursive: true });

afterAll(() => env.cleanup());

const owner = (id: string) =>
	(db().prepare('SELECT channel_id, info_path FROM videos WHERE id = ?').get(id) as
		| { channel_id: string; info_path: string }
		| undefined);
const count = (channel: string) =>
	(db().prepare('SELECT video_count AS c FROM channels WHERE id = ?').get(channel) as { c: number }).c;

const NFO = (title: string) => `<movie><title>${title}</title><year>2010</year><uniqueid type="tmdb">45745</uniqueid></movie>`;

describe('the same id in two places', () => {
	it('a creator video in two channel folders keeps one owner across scans', async () => {
		writeChannelVideo(env.mediaRoot, 'Tube/Open Movies', 'sintel');
		writeChannelVideo(env.mediaRoot, 'Tube/Open Movies', 'sprite-fright');
		writeChannelVideo(env.mediaRoot, 'Tube/showcase', 'sintel');
		writeChannelVideo(env.mediaRoot, 'Tube/showcase', 'spring');

		const seen: string[] = [];
		for (let i = 0; i < 4; i++) {
			await scan();
			seen.push(owner('sintel')!.channel_id);
		}
		// One owner, every time: the copy whose path sorts first.
		expect(seen).toEqual(['Open Movies', 'Open Movies', 'Open Movies', 'Open Movies']);
		expect(owner('sintel')!.info_path).toBe('Tube/Open Movies/sintel.info.json');
		expect(count('Open Movies')).toBe(2);
		expect(count('showcase')).toBe(1);
	});

	it('an unchanged duplicate is not parsed again on every scan', async () => {
		const stats = await scan();
		expect(stats.indexed).toBe(0);
	});

	it('the other copy takes over when the owner is deleted, and gives it back when it returns', async () => {
		rmSync(path.join(env.mediaRoot, 'Tube/Open Movies/sintel.info.json'));
		rmSync(path.join(env.mediaRoot, 'Tube/Open Movies/sintel.mp4'));
		await scan();
		expect(owner('sintel')!.channel_id).toBe('showcase');
		await scan();
		expect(owner('sintel')!.channel_id).toBe('showcase');

		writeChannelVideo(env.mediaRoot, 'Tube/Open Movies', 'sintel');
		await scan();
		expect(owner('sintel')!.channel_id).toBe('Open Movies');
		await scan();
		expect(owner('sintel')!.channel_id).toBe('Open Movies');
	});

	it('a rebuilt index picks the same owner', async () => {
		db().exec('DELETE FROM videos');
		await scan();
		expect(owner('sintel')!.channel_id).toBe('Open Movies');
	});

	it('a folder that holds nothing but duplicates is not listed as an empty channel', async () => {
		writeChannelVideo(env.mediaRoot, 'Tube/zz copies', 'sintel');
		writeChannelVideo(env.mediaRoot, 'Tube/zz copies', 'spring');
		await scan();
		await scan();
		const row = db().prepare('SELECT id FROM channels WHERE id = ?').get('zz copies');
		expect(row).toBeUndefined();
		expect(owner('sintel')!.channel_id).toBe('Open Movies');
		expect(owner('spring')!.channel_id).toBe('showcase');
	});

	it('a movie kept in two folders keeps one file across scans', async () => {
		writeMovie(env.mediaRoot, 'Movies', 'Sintel (2010)', { nfo: NFO('Sintel') });
		writeMovie(env.mediaRoot, 'Movies', 'Sintel (2010) 4K', { nfo: NFO('Sintel') });
		const seen: string[] = [];
		for (let i = 0; i < 4; i++) {
			await scan();
			seen.push((db().prepare('SELECT video_path FROM videos WHERE id = ?').get('tmdb-45745') as { video_path: string }).video_path);
		}
		expect(new Set(seen).size).toBe(1);
		expect(seen[0]).toBe('Movies/Sintel (2010)/Sintel (2010).mkv');
		const stats = await scan();
		expect(stats.indexed).toBe(0);
	});

	// Seen on a real library: neighbouring episodes of one show whose metadata gives both the same id.
	// They are different episodes, so both must be listed (before, they replaced each other).
	it('two different episodes with one id in their metadata are both listed, and stay', async () => {
		const season = path.join(env.mediaRoot, 'Shows', 'Twins', 'Season 2');
		mkdirSync(season, { recursive: true });
		writeFileSync(path.join(env.mediaRoot, 'Shows', 'Twins', 'tvshow.nfo'), '<tvshow><title>Twins</title></tvshow>');
		const episode = (n: number, title: string) => {
			const base = `Twins - S02E${n} - ${title}`;
			writeFileSync(path.join(season, base + '.mkv'), 'x');
			writeFileSync(
				path.join(season, base + '.nfo'),
				`<episodedetails><title>${title}</title><season>2</season><episode>${n}</episode><uniqueid type="tvdb">900001</uniqueid></episodedetails>`
			);
		};
		episode(18, 'Part Two');
		episode(19, 'Secret');
		const listed = () =>
			(db().prepare("SELECT id, episode_number AS e FROM videos WHERE video_path LIKE 'Shows/Twins/%' ORDER BY e").all() as {
				id: string;
				e: number;
			}[]);
		for (let i = 0; i < 3; i++) {
			await scan();
			const rows = listed();
			expect(rows.map((r) => r.e)).toEqual([18, 19]);
			expect(rows[0].id).toBe('tvdb-900001'); // the first by path keeps the id from the metadata
			expect(rows[1].id).toMatch(/^ep-/); // the other is listed under an id made from its file
		}
		const stats = await scan();
		expect(stats.indexed).toBe(0);
	});

	it('the same episode kept twice is one episode', async () => {
		const season = path.join(env.mediaRoot, 'Shows', 'Twins', 'Season 2');
		const base = 'Twins - S02E18 - Part Two 1080p';
		writeFileSync(path.join(season, base + '.mkv'), 'x');
		writeFileSync(
			path.join(season, base + '.nfo'),
			'<episodedetails><title>Part Two</title><season>2</season><episode>18</episode><uniqueid type="tvdb">900001</uniqueid></episodedetails>'
		);
		for (let i = 0; i < 3; i++) {
			await scan();
			const rows = db().prepare("SELECT video_path FROM videos WHERE id = 'tvdb-900001'").all() as { video_path: string }[];
			expect(rows).toHaveLength(1);
			// "Part Two 1080p.nfo" sorts before "Part Two.nfo" (a space comes before a dot), as in a file listing.
			expect(rows[0].video_path).toBe('Shows/Twins/Season 2/Twins - S02E18 - Part Two 1080p.mkv');
		}
		const n = (db().prepare("SELECT COUNT(*) AS c FROM videos WHERE video_path LIKE 'Shows/Twins/%'").get() as { c: number }).c;
		expect(n).toBe(2);
	});
});
