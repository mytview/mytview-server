/**
 * Cast and crew ("credits") for movies and shows, and the cast photos the server fetches.
 *
 * What must hold:
 *  - the indexer reads cast (billing order, capped), crew, certification and rating from a movie's
 *    .nfo and a show's tvshow.nfo; an episode shows its show's cast; a creator video has none;
 *  - the address a metadata file names for a photo NEVER leaves the server: clients get a signed path
 *    on this server, or null;
 *  - the server only fetches from known image hosts over https, only for a viewer who may see the
 *    title, once per photo, and not at all when the owner turned photos off;
 *  - an index written before the feature fills in by itself, once.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { tempEnv, writeMovie, writeShow, writeChannelVideo } from './helpers';

const env = tempEnv();
// Cast photos are kept under the image cache; give this file its own so nothing is shared with
// another run (with the cache off they would land in one OS temp dir for the whole machine).
process.env.IMAGE_CACHE_DIR = path.join(env.base, 'imgcache');

const { scan, INDEX_PARSE_REV } = await import('../src/lib/server/indexer');
const { db } = await import('../src/lib/server/db');
const { addLibrary, listLibraries } = await import('../src/lib/server/libraries');
const { createUser } = await import('../src/lib/server/auth');
const { setChannelPrivate } = await import('../src/lib/server/visibility');
const { verifyMedia } = await import('../src/lib/server/mediaToken');
const { setCastFetch, setCastImages, castFetchUrl, CAST_CAP } = await import('../src/lib/server/credits');
const { handle } = await import('../src/hooks.server');
const videoRoute = await import('../src/routes/api/v1/videos/[id]/+server');
const channelRoute = await import('../src/routes/api/v1/channels/[id]/+server');
const castRoute = await import('../src/routes/cast/[id]/[n]/+server');
const peopleRoute = await import('../src/routes/api/v1/people/[name]/+server');

type User = { id: number; username: string };
let owner: User;
let friend: User;
let moviesChan = '';

const actor = (name: string, role: string | null, order: number | null, thumb: string | null) =>
	`<actor><name>${name}</name>${role ? `<role>${role}</role>` : ''}` +
	`${order != null ? `<order>${order}</order>` : ''}${thumb ? `<thumb>${thumb}</thumb>` : ''}</actor>`;

// Written OUT of billing order, with more people than the cap, and with every kind of photo
// address: a followed host, a second followed host, a LAN address, and none.
const HEAT_NFO = `<movie>
  <title>Heat</title><year>1995</year>
  <plot>A crew of thieves and the detective obsessed with catching them.</plot>
  <genre>Crime</genre>
  <director>Michael Mann</director>
  <credits>Michael Mann</credits><credits>Second Writer</credits>
  <studio>Regency Enterprises</studio>
  <mpaa>Rated R</mpaa>
  <ratings>
    <rating name="themoviedb" max="10"><value>7.9</value><votes>7000</votes></rating>
    <rating name="imdb" max="10" default="true"><value>8.34</value><votes>712345</votes></rating>
    <rating name="tomatometerallcritics" max="100"><value>83</value></rating>
  </ratings>
  <rating>7.9</rating>
  ${actor('Val Kilmer', 'Chris Shiherlis', 2, 'http://192.168.1.1/admin/photo.jpg')}
  ${actor('Robert De Niro', 'Neil McCauley', 1, 'https://artworks.thetvdb.com/banners/person/1/photo.jpg')}
  ${actor('Al Pacino', 'Lt. Vincent Hanna', 0, 'https://image.tmdb.org/t/p/original/pacino.jpg')}
  ${actor('Jon Voight', null, 3, null)}
  ${Array.from({ length: 30 }, (_, i) => actor(`Extra ${i}`, null, 10 + i, null)).join('\n  ')}
  <uniqueid type="tmdb" default="true">949</uniqueid>
</movie>`;

const SHOW_NFO = `<tvshow>
  <title>Severance</title>
  <plot>Mark leads a team whose memories have been divided between work and home.</plot>
  <genre>Drama</genre>
  <mpaa>TV-MA</mpaa>
  <rating>8.3</rating>
  <status>Continuing</status>
  <studio>Apple TV+</studio>
  ${actor('Adam Scott', 'Mark Scout', null, 'https://image.tmdb.org/t/p/h632/scott.jpg')}
  ${actor('Britt Lower', 'Helly Riggs', null, 'https://evil.example.org/x.jpg')}
</tvshow>`;

// A second film: one of the show's cast in it, a director who also wrote it, and somebody whose
// PART is called by another film's actor's name.
const STEP_NFO = `<movie>
  <title>Step Brothers</title><year>2008</year>
  <director>Adam McKay</director><credits>Adam McKay</credits>
  ${actor('Adam Scott', 'Derek Huff', 0, null)}
  ${actor('An Impersonator', 'Al Pacino', 1, null)}
  <uniqueid type="tmdb" default="true">12133</uniqueid>
</movie>`;

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0xff, 0xd9]);
let fetched: { url: string; redirect: string }[] = [];
const serveJpeg = () =>
	setCastFetch(async (url, init) => {
		fetched.push({ url, redirect: init.redirect });
		return new Response(JPEG, { status: 200, headers: { 'content-type': 'image/jpeg' } });
	});

const detail = async (id: string, user: User = owner) =>
	(await videoRoute.GET({ params: { id }, locals: { user } } as never)).json();
const photo = async (pathAndQuery: string, user?: User): Promise<Response> => {
	const url = new URL('http://t' + pathAndQuery);
	const [, , id, n] = url.pathname.split('/');
	try {
		return await castRoute.GET({
			params: { id: decodeURIComponent(id), n },
			url,
			request: new Request(url),
			locals: { user }
		} as never);
	} catch (e) {
		return new Response(null, { status: (e as { status?: number }).status ?? 500 });
	}
};
type PersonBody = {
	status?: number;
	name: string;
	imageUrl: string | null;
	movies: { title: string; poster: string | null; credit: { role: string | null; jobs: string[] } }[];
	shows: { id: string; poster: string | null; credit: { role: string | null; jobs: string[] } }[];
};
const person = async (name: string, user: User = owner): Promise<PersonBody> => {
	try {
		return await (await peopleRoute.GET({ params: { name }, locals: { user } } as never)).json();
	} catch (e) {
		return { status: (e as { status?: number }).status ?? 500 } as PersonBody;
	}
};
const hookStatus = async (u: string) =>
	(
		await handle({
			event: {
				url: new URL(u),
				request: new Request(u),
				cookies: { get: () => undefined },
				locals: {},
				getClientAddress: () => '198.51.100.9'
			},
			resolve: async () => new Response('ok')
		} as never)
	).status;

beforeAll(async () => {
	owner = await createUser('owner', 'pw123456');
	friend = await createUser('friend', 'pw123456');
	writeMovie(env.mediaRoot, 'Movies', 'Heat (1995)', { nfo: HEAT_NFO });
	writeMovie(env.mediaRoot, 'Movies', 'Step Brothers (2008)', { nfo: STEP_NFO });
	writeMovie(env.mediaRoot, 'Movies', 'Bare (2001)', { nfo: '<movie><title>Bare</title><year>2001</year></movie>' });
	writeShow(env.mediaRoot, 'Shows', 'Severance', ['Drama']);
	writeFileSync(path.join(env.mediaRoot, 'Shows', 'Severance', 'tvshow.nfo'), SHOW_NFO);
	writeChannelVideo(env.mediaRoot, 'Chans/Creator', 'cv1');
	addLibrary('Films', 'Movies', 'movies', false);
	addLibrary('Shows', 'Shows', 'series', false);
	addLibrary('Chans', 'Chans', 'channels', false);
	moviesChan = 'movies:' + listLibraries().find((l) => l.path === 'Movies')!.id;
	await scan();
});
afterAll(() => {
	setCastFetch(null);
	env.cleanup();
});
beforeEach(() => {
	fetched = [];
	setCastImages(true);
	serveJpeg();
});

describe('reading credits from the metadata files', () => {
	it('a movie: cast in billing order and capped, crew, bare certification, the default rating', async () => {
		const c = (await detail('tmdb-949')).credits;
		expect(c.cast).toHaveLength(CAST_CAP);
		expect(c.cast.slice(0, 4).map((p: { name: string }) => p.name)).toEqual([
			'Al Pacino',
			'Robert De Niro',
			'Val Kilmer',
			'Jon Voight'
		]);
		expect(c.cast[0].role).toBe('Lt. Vincent Hanna');
		expect(c.cast[3].role).toBeNull();
		expect(c.directors).toEqual(['Michael Mann']);
		expect(c.writers).toEqual(['Michael Mann', 'Second Writer']);
		expect(c.studios).toEqual(['Regency Enterprises']);
		expect(c.certification).toBe('R');
		expect(c.rating).toEqual({ value: 8.3, max: 10, source: 'IMDb', votes: 712345 });
		expect(c.status).toBeNull();
	});

	it('a show: its own page carries plot, cast, certification, bare rating and status', async () => {
		const body = await (
			await channelRoute.GET({
				params: { id: 'series:Severance' },
				url: new URL('http://t/api/v1/channels/x'),
				locals: { user: owner }
			} as never)
		).json();
		expect(body.channel.description).toMatch(/memories have been divided/);
		const c = body.channel.credits;
		expect(c.cast.map((p: { name: string; role: string }) => [p.name, p.role])).toEqual([
			['Adam Scott', 'Mark Scout'],
			['Britt Lower', 'Helly Riggs']
		]);
		expect(c.certification).toBe('TV-MA');
		expect(c.rating).toEqual({ value: 8.3, max: 10, source: null, votes: null });
		expect(c.status).toBe('Continuing');
		expect(c.studios).toEqual(['Apple TV+']);
	});

	it("an episode shows its SHOW's cast, with photos served under the show's id", async () => {
		const ep = db().prepare("SELECT id FROM videos WHERE channel_id = 'series:Severance'").get() as { id: string };
		const c = (await detail(ep.id)).credits;
		expect(c.cast[0].name).toBe('Adam Scott');
		expect(c.cast[0].imageUrl).toMatch(/^\/cast\/series%3ASeverance\/0\?k=/);
		// What holds for every episode comes along; the show's score and status do not (under an
		// episode's title a score would read as that episode's).
		expect(c.certification).toBe('TV-MA');
		expect(c.studios).toEqual(['Apple TV+']);
		expect(c.rating).toBeNull();
		expect(c.status).toBeNull();
	});

	it('nothing to show is null: a creator video, a movie whose file lists no one, the movies channel', async () => {
		expect((await detail('cv1')).credits).toBeNull();
		const bare = db().prepare("SELECT id FROM videos WHERE title = 'Bare'").get() as { id: string };
		expect((await detail(bare.id)).credits).toBeNull();
		const wall = await (
			await channelRoute.GET({
				params: { id: moviesChan },
				url: new URL('http://t/api/v1/channels/x'),
				locals: { user: owner }
			} as never)
		).json();
		expect(wall.channel.credits).toBeNull();
	});
});

describe('photo addresses', () => {
	it('clients get a signed path on this server, or null; the file\'s own address never leaves', async () => {
		const body = await detail('tmdb-949');
		const cast = body.credits.cast;
		expect(cast[0].imageUrl).toMatch(/^\/cast\/tmdb-949\/0\?k=.+&exp=\d+$/);
		expect(verifyMedia('cast', 'tmdb-949', new URL('http://t' + cast[0].imageUrl))).toBe(true);
		expect(cast[1].imageUrl).toMatch(/^\/cast\/tmdb-949\/1\?/); // the second followed host
		expect(cast[2].imageUrl).toBeNull(); // a LAN address is not followed
		expect(cast[3].imageUrl).toBeNull(); // the file names no photo
		// A person is exactly name, role and imageUrl: the stored `thumb` address is not among them.
		for (const p of cast) expect(Object.keys(p).sort()).toEqual(['imageUrl', 'name', 'role']);
		expect(JSON.stringify(body)).not.toMatch(/image\.tmdb\.org|thetvdb|192\.168/);
		const show = await (
			await channelRoute.GET({
				params: { id: 'series:Severance' },
				url: new URL('http://t/api/v1/channels/x'),
				locals: { user: owner }
			} as never)
		).text();
		expect(show).not.toMatch(/image\.tmdb\.org|evil\.example/);
		for (const p of JSON.parse(show).channel.credits.cast) {
			expect(Object.keys(p).sort()).toEqual(['imageUrl', 'name', 'role']);
		}
	});

	it('only https addresses on known image hosts are followed; TMDB is asked for the small size', () => {
		expect(castFetchUrl('https://image.tmdb.org/t/p/original/a.jpg')).toBe('https://image.tmdb.org/t/p/w185/a.jpg');
		expect(castFetchUrl('https://image.tmdb.org/t/p/h632/a.jpg')).toBe('https://image.tmdb.org/t/p/w185/a.jpg');
		expect(castFetchUrl('https://artworks.thetvdb.com/banners/person/1/p.jpg')).toBe(
			'https://artworks.thetvdb.com/banners/person/1/p.jpg'
		);
		for (const bad of [
			'http://image.tmdb.org/t/p/original/a.jpg', // not https
			'https://image.tmdb.org:8443/t/p/original/a.jpg', // a port
			'https://user:pw@image.tmdb.org/t/p/original/a.jpg', // credentials
			'https://image.tmdb.org.evil.example/a.jpg', // a look-alike host
			'https://192.168.1.1/a.jpg',
			'https://localhost/a.jpg',
			'file:///etc/passwd',
			'/config/metadata/People/a.jpg',
			'',
			null
		]) {
			expect(castFetchUrl(bad)).toBeNull();
		}
	});
});

describe('serving cast photos', () => {
	it('fetches a photo once, in the small size, refusing redirects, then serves it from disk', async () => {
		const url = (await detail('tmdb-949')).credits.cast[0].imageUrl as string;
		const first = await photo(url, owner);
		expect(first.status).toBe(200);
		expect(first.headers.get('content-type')).toBe('image/jpeg');
		expect(Buffer.from(await first.arrayBuffer()).equals(JPEG)).toBe(true);
		expect(fetched).toEqual([{ url: 'https://image.tmdb.org/t/p/w185/pacino.jpg', redirect: 'error' }]);
		expect((await photo(url, owner)).status).toBe(200);
		expect(fetched).toHaveLength(1);
	});

	it('answers 404 without fetching for a person with no followed address, or out of range', async () => {
		expect((await photo('/cast/tmdb-949/2', owner)).status).toBe(404); // the LAN address
		expect((await photo('/cast/tmdb-949/3', owner)).status).toBe(404); // none named
		expect((await photo('/cast/tmdb-949/999', owner)).status).toBe(404);
		expect((await photo('/cast/tmdb-949/-1', owner)).status).toBe(404);
		expect((await photo('/cast/nope/0', owner)).status).toBe(404);
		expect(fetched).toHaveLength(0);
	});

	it('a failed fetch is a 404 and is not tried again straight away', async () => {
		let calls = 0;
		setCastFetch(async () => {
			calls++;
			return new Response('<html>not found</html>', { status: 200, headers: { 'content-type': 'text/html' } });
		});
		expect((await photo('/cast/tmdb-949/1', owner)).status).toBe(404);
		expect((await photo('/cast/tmdb-949/1', owner)).status).toBe(404);
		expect(calls).toBe(1);
	});

	it('follows channel visibility, and never fetches for someone who may not see the title', async () => {
		setChannelPrivate('series:Severance', true);
		try {
			expect((await photo('/cast/series%3ASeverance/0', friend)).status).toBe(404);
			expect((await photo('/cast/series%3ASeverance/0', undefined)).status).toBe(404);
			expect(fetched).toHaveLength(0);
			expect((await photo('/cast/series%3ASeverance/0', owner)).status).toBe(200);
		} finally {
			setChannelPrivate('series:Severance', false);
		}
	});

	it('a signed address is its own credential (the apps send no cookie); an unsigned one is not', async () => {
		const url = (await detail('tmdb-949')).credits.cast[0].imageUrl as string;
		expect(await hookStatus('http://t' + url)).toBe(200);
		expect(await hookStatus('http://t/cast/tmdb-949/0')).toBe(401);
		// One signature is for one title's cast, not another's.
		expect(await hookStatus('http://t' + url.replace('tmdb-949', 'series%3ASeverance'))).toBe(401);
		expect((await photo(url, undefined)).status).toBe(200);
	});
});

describe("the owner's switch", () => {
	it('off: no photo address is published and nothing is fetched or served; on again restores it', async () => {
		setCastImages(false);
		const off = (await detail('tmdb-949')).credits;
		expect(off.cast[0].name).toBe('Al Pacino'); // names and roles stay
		expect(off.cast.every((p: { imageUrl: string | null }) => p.imageUrl === null)).toBe(true);
		expect((await photo('/cast/tmdb-949/1', owner)).status).toBe(404);
		expect(fetched).toHaveLength(0);
		setCastImages(true);
		expect((await detail('tmdb-949')).credits.cast[0].imageUrl).toMatch(/^\/cast\//);
	});
});

describe('one person across the library', () => {
	it('lists the movies and the shows they are credited on, with the part played', async () => {
		const p = await person('adam scott'); // matched whatever the case
		expect(p.name).toBe('Adam Scott'); // spelled as the library spells it
		expect(p.movies.map((m) => [m.title, m.credit.role, m.credit.jobs])).toEqual([
			['Step Brothers', 'Derek Huff', ['cast']]
		]);
		expect(p.shows.map((c) => [c.id, c.credit.role, c.credit.jobs])).toEqual([
			['series:Severance', 'Mark Scout', ['cast']]
		]);
		// The film names no photo of his; the show does, so the page still has one, on this server.
		expect(p.imageUrl).toMatch(/^\/cast\/series%3ASeverance\/0\?k=/);
	});

	it('finds a director and writer, each job once, with no part and no photo', async () => {
		const p = await person('Michael Mann');
		expect(p.movies.map((m) => [m.title, m.credit.role, m.credit.jobs])).toEqual([
			['Heat', null, ['director', 'writer']]
		]);
		expect(p.shows).toEqual([]);
		expect(p.imageUrl).toBeNull();
	});

	it("a name that is only somebody's PART on a title does not put them on it", async () => {
		const p = await person('Al Pacino');
		expect(p.movies.map((m) => m.title)).toEqual(['Heat']); // not Step Brothers
	});

	it('is 404 for a name nobody has, and for one whose only titles the viewer may not see', async () => {
		expect((await person('Nobody Atall')).status).toBe(404);
		expect((await person('   ')).status).toBe(404);
		setChannelPrivate('series:Severance', true);
		try {
			expect((await person('Britt Lower', friend)).status).toBe(404);
			expect((await person('Britt Lower', owner)).shows).toHaveLength(1);
			// Someone on a private show AND a public film: the film only, and no photo from the show.
			const p = await person('Adam Scott', friend);
			expect(p.movies).toHaveLength(1);
			expect(p.shows).toEqual([]);
			expect(p.imageUrl).toBeNull();
		} finally {
			setChannelPrivate('series:Severance', false);
		}
	});

	it('with cast photos off the page has no photo address', async () => {
		setCastImages(false);
		expect((await person('Adam Scott')).imageUrl).toBeNull();
	});
});

describe('an index from before the feature', () => {
	it('re-reads unchanged movie files once, fills credits in, and does not repeat', async () => {
		// The shape an upgrade finds: rows present, no credits, an older parser revision.
		db().prepare('UPDATE videos SET credits = NULL').run();
		db().pragma('user_version = 0');
		const first = await scan(); // an ordinary incremental scan, nothing on disk changed
		expect(first.indexed).toBeGreaterThanOrEqual(2); // both movies were read again
		expect((await detail('tmdb-949')).credits.cast[0].name).toBe('Al Pacino');
		expect(db().pragma('user_version', { simple: true })).toBe(INDEX_PARSE_REV);
		expect((await scan()).indexed).toBe(0);
	});

	it("a show's credits follow its tvshow.nfo, including losing them", async () => {
		writeFileSync(
			path.join(env.mediaRoot, 'Shows', 'Severance', 'tvshow.nfo'),
			'<tvshow><title>Severance</title></tvshow>'
		);
		await scan();
		const row = db().prepare("SELECT credits FROM channels WHERE id = 'series:Severance'").get() as {
			credits: string | null;
		};
		expect(row.credits).toBeNull();
	});
});
