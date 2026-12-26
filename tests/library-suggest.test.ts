/**
 * Library suggestions (librarysuggest.ts): which folders of the media folder look like libraries.
 *
 * Every case builds a real folder tree in the temp MEDIA_ROOT and reads it the way the page does.
 * The first case is the owner's own layout (libraries one level down AND two levels down, a channel
 * with a folder per video, recordings in a format the scan does not list) and ends by ADDING what
 * was suggested and scanning, so the promise the card makes ("kids as channels next to kids/shows
 * and kids/movies") is checked against the indexer, not against this file's idea of it.
 */
import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import { mkdirSync, writeFileSync, readdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { tempEnv, writeChannelVideo, writeShow, writeMovie } from './helpers';

const env = tempEnv();
const { suggestLibraries, addSuggestedLibraries, suggestedName } = await import('../src/lib/server/librarysuggest');
const { showsInRecentByDefault } = await import('../src/lib/libraryDefaults');
const { addLibrary, listLibraries } = await import('../src/lib/server/libraries');
const { stateDb } = await import('../src/lib/server/state');
const { scan } = await import('../src/lib/server/indexer');
const { db } = await import('../src/lib/server/db');
const { createUser, createWebLoginCode } = await import('../src/lib/server/auth');
const linkWeb = await import('../src/routes/link/web/+server');

const root = env.mediaRoot;
const file = (rel: string, content = 'x'): void => {
	mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
	writeFileSync(path.join(root, rel), content);
};
const sidecar = (id: string, channelId: string): string =>
	JSON.stringify({ id, title: id, duration: 100, channel_id: channelId, channel: 'Channel ' + channelId });

/** A creator channel laid out as a show, a folder per video: the layout of the owner's library. */
function showStyleChannel(lib: string, channel: string, ids: string[]): void {
	file(`${lib}/${channel}/tvshow.nfo`, `<tvshow><title>${channel}</title></tvshow>`);
	for (const id of ids) {
		file(`${lib}/${channel}/Season 2024/${id}/${id}.mp4`);
		file(`${lib}/${channel}/Season 2024/${id}/${id}.info.json`, sidecar(id, channel));
	}
}
/** One channel kept as a folder per video, with no file of its own at the top. */
function folderPerVideo(dir: string, channelId: string, ids: string[]): void {
	for (const id of ids) {
		file(`${dir}/${id}/${id}.mp4`);
		file(`${dir}/${id}/${id}.info.json`, sidecar(id, channelId));
	}
}
/** A show with season folders and numbered episodes, but no metadata files at all. */
function bareShow(lib: string, show: string): void {
	file(`${lib}/${show}/Season 1/${show} - S01E01.mkv`);
	file(`${lib}/${show}/Season 1/${show} - S01E02.mkv`);
}

const byPath = <T extends { path: string }>(list: T[]): Record<string, T> =>
	Object.fromEntries(list.map((s) => [s.path, s]));

beforeEach(() => {
	for (const n of readdirSync(root)) rmSync(path.join(root, n), { recursive: true, force: true });
	stateDb().prepare('DELETE FROM libraries').run();
});
afterAll(() => env.cleanup());

describe('the owner\u2019s layout', () => {
	function build(): void {
		showStyleChannel('youtube', 'Makers', ['m1', 'm2']);
		showStyleChannel('youtube', 'Science', ['s1', 's2', 's3']);
		for (const id of ['f1', 'f2', 'f3']) writeChannelVideo(root, 'youtube/Flat Channel', id);
		for (const s of ['Alpha', 'Beta', 'Gamma']) writeShow(root, 'shows', s);
		for (const m of ['Heat (1995)', 'Alien (1979)', 'Ronin (1998)']) writeMovie(root, 'movies', m);
		for (const s of ['Bluey', 'Pocoyo']) writeShow(root, 'kids/shows', s);
		for (const m of ['Up (2009)', 'Cars (2006)']) writeMovie(root, 'kids/movies', m);
		folderPerVideo('kids/singalong', 'UC-sing', ['song1', 'song2', 'song3']);
		file('dvr/Noticias (2019)/Noticias (2019) - S2024E01.ts');
		writeChannelVideo(root, 'downloads/Some Channel', 'd1');
		writeChannelVideo(root, 'downloads/Some Channel', 'd2');
		bareShow('downloads', 'Show One');
		bareShow('downloads', 'Show Two');
		file('images/cover.jpg');
		mkdirSync(path.join(root, 'empty'));
		mkdirSync(path.join(root, '@eaDir/junk'), { recursive: true });
	}

	it('finds the five libraries, one and two levels down, each with the right format', async () => {
		build();
		const r = await suggestLibraries();
		const s = byPath(r.suggestions);
		expect(r.partial).toBe(false);
		expect(s['youtube']).toMatchObject({ format: 'channels', confident: true, items: 3, name: 'Youtube' });
		expect(s['shows']).toMatchObject({ format: 'series', confident: true, items: 3, name: 'Shows' });
		expect(s['movies']).toMatchObject({ format: 'movies', confident: true, items: 3, name: 'Movies' });
		expect(s['kids/shows']).toMatchObject({ format: 'series', confident: true, items: 2, name: 'Kids Shows' });
		expect(s['kids/movies']).toMatchObject({ format: 'movies', confident: true, items: 2, name: 'Kids Movies' });
		// Each row names a few of the things it found, so the owner can tell what the folder is.
		expect(s['shows'].examples).toEqual(['Alpha', 'Beta', 'Gamma']);
		expect(s['movies'].examples.sort()).toEqual(['Alien (1979)', 'Heat (1995)', 'Ronin (1998)']);
		expect(s['youtube'].examples).toHaveLength(3);
	});

	it('proposes movies out of the Recent feed, everything else in it', async () => {
		build();
		const s = byPath((await suggestLibraries()).suggestions);
		expect(Object.fromEntries(Object.entries(s).map(([p, x]) => [p, x.showInRecent]))).toEqual({
			youtube: true,
			shows: true,
			movies: false,
			'kids/shows': true,
			'kids/movies': false,
			kids: true
		});
		expect(showsInRecentByDefault('movies')).toBe(false);
		expect(showsInRecentByDefault('series')).toBe(true);
		expect(showsInRecentByDefault('channels')).toBe(true);
	});

	it('lists the lone channel through its parent, unticked, and says which channel it is', async () => {
		build();
		const s = byPath((await suggestLibraries()).suggestions);
		expect(s['kids']).toMatchObject({ format: 'channels', confident: false, items: 1 });
		// The owner thinks of the channel, not of the folder above it: the row is named after it,
		// shows it by name, and says what ticking does.
		expect(s['kids'].name).toBe('Kids Singalong');
		expect(s['kids'].examples).toEqual(['singalong']);
		expect(s['kids'].reason).toContain('singalong');
		expect(s['kids'].reason).toContain('ticking this adds the folder kids as a library that lists it; movies and shows stay libraries of their own');
		// Ticked ones first, the one left to the owner last.
		expect((await suggestLibraries()).suggestions.map((x) => x.path)).toEqual([
			'kids/movies',
			'kids/shows',
			'movies',
			'shows',
			'youtube',
			'kids'
		]);
	});

	it('says why a folder was left out, and says nothing about folders with no videos', async () => {
		build();
		const out = byPath((await suggestLibraries()).leftOut);
		expect(Object.keys(out).sort()).toEqual(['downloads', 'dvr']);
		expect(out['dvr'].reason).toContain('.ts');
		expect(out['downloads'].reason).toMatch(/mix/i);
		expect(out['downloads'].reason).toContain('1 channel');
		expect(out['downloads'].reason).toContain('2 shows');
	});

	it('adding everything suggested gives the scan exactly what the card promised', async () => {
		build();
		const { suggestions } = await suggestLibraries();
		const res = addSuggestedLibraries(suggestions.map((x) => ({ path: x.path, name: x.name, format: x.format })));
		expect(res.errors).toEqual([]);
		expect(res.added).toHaveLength(6);
		// A row that does not say takes its format's default: movies stay out of Recent.
		expect(Object.fromEntries(listLibraries().map((l) => [l.path, l.showInRecent]))).toEqual({
			youtube: true,
			shows: true,
			movies: false,
			'kids/shows': true,
			'kids/movies': false,
			kids: true
		});
		await scan(true);
		const lib = (p: string): number => listLibraries().find((l) => l.path === p)!.id;
		const channelsOf = (p: string): string[] =>
			(db().prepare('SELECT id FROM channels WHERE library_id = ? AND video_count > 0 ORDER BY id').all(lib(p)) as { id: string }[]).map((c) => c.id);
		// kids (channels) holds the one channel; the two libraries inside it are not read as channels.
		expect(channelsOf('kids')).toEqual(['singalong']);
		expect(db().prepare('SELECT COUNT(*) AS n FROM channels WHERE library_id = ?').get(lib('kids'))).toEqual({ n: 1 });
		expect(channelsOf('youtube')).toHaveLength(3);
		expect(channelsOf('kids/shows')).toHaveLength(2);
		expect(channelsOf('shows')).toHaveLength(3);
		const movies = db().prepare("SELECT COUNT(*) AS n FROM videos v JOIN channels c ON c.id = v.channel_id WHERE c.kind = 'movies'").get() as { n: number };
		expect(movies.n).toBe(5);
		// Nothing is suggested twice.
		expect((await suggestLibraries()).suggestions).toEqual([]);
	});
});

describe('other shapes', () => {
	it('the media folder itself can be the library', async () => {
		for (const id of ['a1', 'a2']) writeChannelVideo(root, 'Channel A', id);
		for (const id of ['b1', 'b2']) writeChannelVideo(root, 'Channel B', id);
		const r = await suggestLibraries();
		expect(r.suggestions).toHaveLength(1);
		expect(r.suggestions[0]).toMatchObject({ path: '', format: 'channels', confident: true, items: 2, name: 'Channels' });
	});

	it('films lying in the media folder as files are a movies library', async () => {
		file('Heat (1995).mkv');
		file('Alien (1979).mkv');
		file('Ronin (1998).mp4');
		const r = await suggestLibraries();
		expect(r.suggestions).toEqual([expect.objectContaining({ path: '', format: 'movies', confident: true, items: 3 })]);
	});

	it('channels in the media folder beside a movies folder: both are suggested', async () => {
		for (const c of ['One', 'Two', 'Three']) for (const id of ['x', 'y']) writeChannelVideo(root, c, c + id);
		for (const m of ['Heat (1995)', 'Alien (1979)']) writeMovie(root, 'films', m);
		const s = byPath((await suggestLibraries()).suggestions);
		expect(s['']).toMatchObject({ format: 'channels', confident: true, items: 3 });
		expect(s[''].reason).toContain('films');
		expect(s['films']).toMatchObject({ format: 'movies', confident: true, items: 2 });
	});

	it('shows with no metadata are listed, but not ticked', async () => {
		for (const s of ['One', 'Two', 'Three']) bareShow('tv', s);
		const r = await suggestLibraries();
		expect(r.suggestions).toEqual([expect.objectContaining({ path: 'tv', format: 'series', confident: false })]);
		expect(r.suggestions[0].reason).toMatch(/none of the 3/);
	});

	it('several channels of one video each are a collection, not one channel', async () => {
		for (const c of ['A', 'B', 'C']) {
			file(`yt/Chan ${c}/only.mp4`);
			file(`yt/Chan ${c}/only.info.json`, sidecar('only' + c, 'UC-' + c));
		}
		const r = await suggestLibraries();
		expect(r.suggestions).toEqual([expect.objectContaining({ path: 'yt', format: 'channels', confident: true, items: 3 })]);
	});

	it('a shows folder with an odd subfolder stays one library', async () => {
		for (const s of ['One', 'Two', 'Three', 'Four']) writeShow(root, 'shows', s);
		file('shows/extras/clips/a.mp4');
		file('shows/extras/clips/b.mp4');
		const r = await suggestLibraries();
		expect(r.suggestions.map((x) => x.path)).toEqual(['shows']);
		expect(r.leftOut).toEqual([]);
	});

	it('a film file beside film folders counts as a film', async () => {
		writeMovie(root, 'films', 'Heat (1995)');
		writeMovie(root, 'films', 'Ronin (1998)', { nfo: null });
		file('films/Alien (1979).mkv');
		const r = await suggestLibraries();
		expect(r.suggestions).toEqual([expect.objectContaining({ path: 'films', format: 'movies', confident: true, items: 3 })]);
	});

	it('a folder that is one show says so instead of suggesting itself', async () => {
		file('tvshow.nfo', '<tvshow><title>Only</title></tvshow>');
		file('Season 1/Only - S01E01.mkv');
		const r = await suggestLibraries();
		expect(r.suggestions).toEqual([]);
		expect(r.leftOut).toEqual([expect.objectContaining({ path: '' })]);
		expect(r.leftOut[0].reason).toContain('one show');
	});

	it('an empty media folder gives nothing, and no error', async () => {
		expect(await suggestLibraries()).toMatchObject({ suggestions: [], leftOut: [], partial: false });
	});

	it('a folder that is already a library is not suggested and not looked into', async () => {
		for (const s of ['One', 'Two']) writeShow(root, 'shows', s);
		for (const m of ['Heat (1995)', 'Alien (1979)']) writeMovie(root, 'movies', m);
		for (const s of ['Bluey', 'Pocoyo']) writeShow(root, 'kids/shows', s);
		for (const m of ['Up (2009)', 'Cars (2006)']) writeMovie(root, 'kids/movies', m);
		addLibrary('Shows', 'shows', 'series', false);
		addLibrary('Kids Shows', 'kids/shows', 'series', false);
		const r = await suggestLibraries();
		expect(r.suggestions.map((x) => x.path)).toEqual(['kids/movies', 'movies']);
	});

	it('names follow the label rule: first letters raised, the rest left alone', () => {
		expect(suggestedName('kids/shows', 'series')).toBe('Kids Shows');
		expect(suggestedName('YouTube', 'channels')).toBe('YouTube');
		expect(suggestedName('home_videos', 'channels')).toBe('Home Videos');
		expect(suggestedName('', 'series')).toBe('Shows');
		expect(suggestedName('', 'movies')).toBe('Movies');
	});
});

describe('adding what was ticked', () => {
	it('each row stands alone: bad ones are reported, good ones are added', () => {
		addLibrary('Existing', 'shows', 'series', false);
		const res = addSuggestedLibraries([
			{ path: 'movies', name: 'Movies', format: 'movies' },
			{ path: 'shows', name: 'Shows again', format: 'series' },
			{ path: 'kids', name: '   ', format: 'channels' },
			{ path: 'kids', name: 'Kids', format: 'films' },
			{ path: '../outside', name: 'Outside', format: 'movies' }
		]);
		expect(res.added).toEqual(['Movies']);
		expect(res.errors).toHaveLength(4);
		expect(listLibraries().map((l) => l.path).sort()).toEqual(['movies', 'shows']);
	});

	it('the owner\u2019s tick on "in Recent" wins over the format\u2019s default, both ways', () => {
		for (const d of ['movies', 'kids/movies', 'shows']) mkdirSync(path.join(root, d), { recursive: true });
		addSuggestedLibraries([
			{ path: 'movies', name: 'Movies', format: 'movies', showInRecent: true },
			{ path: 'kids/movies', name: 'Kids Movies', format: 'movies' },
			{ path: 'shows', name: 'Shows', format: 'series', showInRecent: false }
		]);
		expect(Object.fromEntries(listLibraries().map((l) => [l.path, l.showInRecent]))).toEqual({
			movies: true,
			'kids/movies': false,
			shows: false
		});
	});
});

describe('the sign-in link', () => {
	const open = (userId: number, to?: string): string => {
		const url = new URL('http://localhost/link/web?code=' + createWebLoginCode(userId) + (to ? '&to=' + to : ''));
		try {
			linkWeb.GET({ url, cookies: { set: () => {} }, request: new Request(url) } as never);
		} catch (e) {
			return (e as { location: string }).location;
		}
		throw new Error('no redirect');
	};

	it('lands an owner with no libraries where libraries are added, and nobody else', async () => {
		const owner = (await createUser('owner', 'password-1234')).id;
		const guest = (await createUser('guest', 'password-1234')).id;
		expect(open(owner)).toBe('/admin/libraries');
		expect(open(guest)).toBe('/');
		expect(open(owner, '/shares')).toBe('/shares'); // an asked-for page is kept
		addLibrary('Shows', 'shows', 'series', false);
		expect(open(owner)).toBe('/');
	});
});

describe('where the owner is taken when the first index is done', () => {
	it('Recent when anything shows there, else the first library\u2019s own page', async () => {
		const { afterFirstIndex, libraryHref } = await import('../src/lib/libraryHref');
		const lib = (id: number, name: string, format: 'channels' | 'series' | 'movies', showInRecent: boolean) => ({ id, name, format, showInRecent });
		expect(afterFirstIndex([lib(1, 'Movies', 'movies', false), lib(2, 'Shows', 'series', true)])).toEqual({ href: '/', label: 'Recent' });
		// Only films, which stay out of Recent by default: an empty feed is no place to land.
		expect(afterFirstIndex([lib(7, 'Films', 'movies', false), lib(8, 'Kids Films', 'movies', false)])).toEqual({
			href: '/channel/movies%3A7',
			label: 'Films'
		});
		expect(afterFirstIndex([lib(3, 'Shows', 'series', false)])).toEqual({ href: '/channels?library=3', label: 'Shows' });
		expect(afterFirstIndex([])).toEqual({ href: '/', label: 'Recent' });
		expect(libraryHref({ id: 4, format: 'channels' })).toBe('/channels?library=4');
	});
});
