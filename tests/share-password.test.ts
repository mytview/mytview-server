/**
 * The sharing round of 2026-12-26 (contract §Share links): a password on a link, the picture a link
 * is shown with, "sharing again" handing back the link that is already there, and the two cookies a
 * viewer holds being values only this server can make.
 *
 * What must never happen: a link whose maker asked for a password being made without one; anything
 * to WATCH of a protected video (stream, captions, and the description with them) reaching a
 * browser that has not entered the password, which sees the title and the preview picture and no
 * more (owner, 2026-12-27); a password being guessable by trying; a cookie somebody wrote for
 * themselves standing in for a counted viewer or an entered password; a movie being shown by a wide
 * still when it has a poster.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { tempEnv, writeChannelVideo, writeMovie, writeShow } from './helpers';

const env = tempEnv();
const { scan } = await import('../src/lib/server/indexer');
const { addLibrary } = await import('../src/lib/server/libraries');
const { createUser } = await import('../src/lib/server/auth');
const { db } = await import('../src/lib/server/db');
const { stateDb } = await import('../src/lib/server/state');
const share = await import('../src/lib/server/share');
const sharesRoute = await import('../src/routes/api/v1/shares/+server');
const webShareRoute = await import('../src/routes/api/share/+server');
const statusRoute = await import('../src/routes/api/v1/status/+server');
const page = await import('../src/routes/s/[token]/+page.server');
const imageRoute = await import('../src/routes/s/[token]/image/+server');

type User = { id: number; username: string };
let owner: User;
let friend: User;
let movieId: string;
let bareMovieId: string;
let episodeId: string;

const ev = (user: User | undefined, body?: unknown) =>
	({
		locals: { user },
		url: new URL('http://internal:3000/api/v1/shares'),
		request: new Request('http://internal:3000/api/v1/shares', {
			method: body === undefined ? 'GET' : 'POST',
			headers: { 'x-forwarded-host': 'tv.example.org', 'x-forwarded-proto': 'https' },
			body: body === undefined ? undefined : JSON.stringify(body)
		})
	}) as never;
const create = async (user: User, body: unknown) => {
	const res = await sharesRoute.POST(ev(user, body));
	return { status: res.status, ...((await res.json()) as Record<string, unknown>) } as Record<string, unknown> & {
		status: number;
		token: string;
	};
};
const status = async (run: () => Promise<Response> | Response) => {
	try {
		return (await run()).status;
	} catch (e) {
		return (e as { status?: number }).status ?? 500;
	}
};
const count = () => (stateDb().prepare('SELECT COUNT(*) AS c FROM shares').get() as { c: number }).c;

/** A browser's cookies. */
const jar = (held: Record<string, string> = {}) => {
	const m = new Map(Object.entries(held));
	return { get: (n: string) => m.get(n), set: (n: string, v: string) => void m.set(n, v), held: m };
};
type Jar = ReturnType<typeof jar>;
const open = (token: string, cookies: Jar, ua = 'Mozilla/5.0 (a person)') =>
	page.load({
		params: { token },
		cookies,
		url: new URL(`http://internal:3000/s/${token}`),
		request: new Request(`http://internal:3000/s/${token}`, {
			headers: { 'user-agent': ua, 'x-forwarded-host': 'tv.example.org', 'x-forwarded-proto': 'https' }
		})
	} as never) as Promise<Record<string, unknown>>;
/** Send the password form. Answers what the action did: `{ redirect }`, or the failure's status + data. */
const enter = async (token: string, password: string, cookies: Jar) => {
	const body = new FormData();
	body.set('password', password);
	try {
		const r = (await page.actions.unlock({
			params: { token },
			cookies,
			request: new Request(`http://internal:3000/s/${token}?/unlock`, { method: 'POST', body })
		} as never)) as { status: number; data: Record<string, unknown> };
		return { status: r.status, ...r.data };
	} catch (e) {
		const r = e as { status?: number; location?: string };
		if (r.status === 303) return { status: 303, redirect: r.location };
		throw e;
	}
};
const image = (token: string, cookies: Jar) =>
	imageRoute.GET({
		params: { token },
		cookies,
		request: new Request(`http://internal:3000/s/${token}/image`)
	} as never);
const bytes = async (res: Response) => Buffer.from(await res.arrayBuffer()).toString();

beforeAll(async () => {
	addLibrary('Videos', 'videos', 'channels', false);
	addLibrary('Films', 'films', 'movies', false);
	addLibrary('Shows', 'shows', 'series', false);
	writeChannelVideo(path.join(env.mediaRoot, 'videos'), 'Open', 'pub1', { title: 'A creator video' });
	writeFileSync(path.join(env.mediaRoot, 'videos', 'Open', 'pub1.jpg'), 'STILL-OF-PUB1');
	writeChannelVideo(path.join(env.mediaRoot, 'videos'), 'Open', 'pub2');
	// In a folder of its own: the scan takes a folder's ONE picture for a video that has none.
	writeChannelVideo(path.join(env.mediaRoot, 'videos'), 'Bare', 'noart');
	writeMovie(env.mediaRoot, 'films', 'Heat (1995)', { poster: true, fanart: true });
	writeFileSync(path.join(env.mediaRoot, 'films', 'Heat (1995)', 'poster.jpg'), 'POSTER-OF-HEAT');
	writeFileSync(path.join(env.mediaRoot, 'films', 'Heat (1995)', 'fanart.jpg'), 'FANART-OF-HEAT');
	writeMovie(env.mediaRoot, 'films', 'Ronin (1998)', { fanart: true });
	writeFileSync(path.join(env.mediaRoot, 'films', 'Ronin (1998)', 'fanart.jpg'), 'FANART-OF-RONIN');
	writeShow(env.mediaRoot, 'shows', 'Severance');
	writeFileSync(path.join(env.mediaRoot, 'shows', 'Severance', 'poster.jpg'), 'POSTER-OF-SEVERANCE');
	await scan();
	owner = await createUser('owner', 'pw123456');
	friend = await createUser('friend', 'pw123456');
	const id = (like: string) =>
		(db().prepare('SELECT id FROM videos WHERE video_path LIKE ?').get(like) as { id: string }).id;
	movieId = id('%Heat (1995)%');
	bareMovieId = id('%Ronin (1998)%');
	episodeId = id('%Severance%');
});
afterAll(() => env.cleanup());

describe('a password on a link: making one', () => {
	it('the server says it can (`sharepassword`), so an app may offer the field', async () => {
		const s = await (await statusRoute.GET({ locals: { user: owner }, url: new URL('http://x/api/v1/status') } as never)).json();
		expect(s.capabilities).toContain('sharepassword');
	});

	it('stores a hash, says `hasPassword`, and never sends the password or the hash back', async () => {
		const made = await create(friend, { videoId: 'pub1', password: 'tulip-42' });
		expect(made.status).toBe(201);
		expect(made.hasPassword).toBe(true);
		expect(JSON.stringify(made)).not.toContain('tulip-42');
		const row = share.getShare(made.token)!;
		expect(row.password_hash).toMatch(/^[0-9a-f]+:[0-9a-f]+$/);
		expect(JSON.stringify(made)).not.toContain(row.password_hash!);
		const listed = (await (await sharesRoute.GET(ev(friend))).json()).items as Record<string, unknown>[];
		expect(listed.find((s) => s.token === made.token)?.hasPassword).toBe(true);
		expect(JSON.stringify(listed)).not.toContain(row.password_hash!);
		// No password asked for: the link is what it always was.
		expect((await create(friend, { videoId: 'pub1' })).hasPassword).toBe(false);
		expect((await create(friend, { videoId: 'pub1', password: null })).hasPassword).toBe(false);
		expect((await create(friend, { videoId: 'pub1', password: '' })).hasPassword).toBe(false);
	});

	it('a password that cannot be used is a 400 on BOTH routes, never a link without one', async () => {
		const n = count();
		for (const password of ['abc', 'x'.repeat(129), 1234, true, ['abcd'], { a: 1 }]) {
			expect(await status(() => sharesRoute.POST(ev(friend, { videoId: 'pub1', password })))).toBe(400);
			expect(await status(() => webShareRoute.POST(ev(friend, { videoId: 'pub1', password })))).toBe(400);
		}
		expect(count()).toBe(n);
		// The web dialog's route makes one too, and says so.
		const web = await (await webShareRoute.POST(ev(friend, { videoId: 'pub1', password: 'abcd' }))).json();
		expect(web.hasPassword).toBe(true);
		expect(share.getShare(web.token)?.password_hash).toBeTruthy();
	});
});

describe('a password on a link: opening one', () => {
	let token: string;
	beforeAll(async () => {
		token = (await create(owner, { videoId: movieId, password: 'tulip-42' })).token;
	});

	it('before the password: the title, where it is from and the picture; nothing to watch, no viewer counted', async () => {
		const nobody = jar();
		const data = await open(token, nobody);
		// Exactly this and nothing else: no video, no description, no token, no stream or caption address.
		const locked = {
			state: 'locked',
			title: 'Heat (1995)',
			channel: 'Films',
			picture: `/s/${token}/image`,
			ogImage: `https://tv.example.org/s/${token}/image`,
			ogTall: true
		};
		expect(data).toEqual(locked);
		// A chat app fetching the page for its preview card gets the same, and can load the picture.
		expect(await open(token, jar(), 'WhatsApp/2.23')).toEqual(locked);
		expect((await image(token, nobody)).status).toBe(200);
		expect(share.getShare(token)!.used_count).toBe(0);
		expect(nobody.held.size).toBe(0);
		// The picture is the one thing served: the stream, the captions and the artwork by id stay closed.
		expect(share.shareGrantsMedia(token, movieId, nobody)).toBe(false);
		expect(share.shareGrantsThumb(token, movieId, nobody)).toBe(false);
	});

	it('a protected video with no picture is its title alone', async () => {
		const bare = (await create(owner, { videoId: 'noart', password: 'abcd' })).token; // no art on disk
		const data = await open(bare, jar());
		expect(data).toEqual({ state: 'locked', title: data.title, channel: 'Bare', picture: null, ogImage: null, ogTall: false });
		expect(data.title).toBeTruthy();
		expect(await status(() => image(bare, jar()))).toBe(404);
	});

	it('a cookie somebody wrote for themselves is not the password', async () => {
		const row = share.getShare(token)!;
		for (const forged of ['1', 'true', share.viewProof(row), row.password_hash!, token]) {
			const j = jar({ [share.unlockCookie(token)]: forged });
			expect((await open(token, j)).state).toBe('locked');
			expect(share.shareGrantsMedia(token, movieId, j)).toBe(false);
			expect(share.shareGrantsThumb(token, movieId, j)).toBe(false);
		}
		// The proof of ANOTHER protected link is not this one's.
		const other = share.getShare((await create(owner, { videoId: movieId, password: 'tulip-42' })).token)!;
		const j = jar({ [share.unlockCookie(token)]: share.unlockProof(other) });
		expect((await open(token, j)).state).toBe('locked');
	});

	it('the right password opens it, for that browser, and only then is the viewer counted', async () => {
		const me = jar();
		expect(await enter(token, 'tulip-43', me)).toMatchObject({ status: 400, wrong: true, left: 4 });
		expect(me.held.size).toBe(0);
		expect(await enter(token, 'tulip-42', me)).toEqual({ status: 303, redirect: `/s/${token}` });
		expect(me.held.get(share.unlockCookie(token))).toBe(share.unlockProof(share.getShare(token)!));

		const data = await open(token, me);
		expect(data.state).toBe('ok');
		expect((data.video as { title: string }).title).toBe('Heat (1995)');
		expect(share.getShare(token)!.used_count).toBe(1);
		expect(share.shareGrantsMedia(token, movieId, me)).toBe(true);
		expect(share.shareGrantsThumb(token, movieId, me)).toBe(true);
		expect((await image(token, me)).status).toBe(200);
		// Another browser is still asked.
		expect((await open(token, jar())).state).toBe('locked');
	});

	it('five wrong passwords in a row and nobody may try for fifteen minutes, the right one included', async () => {
		const t = (await create(owner, { videoId: 'pub1', password: 'correct horse' })).token;
		const j = jar();
		for (const left of [4, 3, 2, 1]) {
			expect(await enter(t, 'nope', j)).toMatchObject({ status: 400, wrong: true, left });
		}
		expect(await enter(t, 'nope', j)).toMatchObject({ status: 429, waitMinutes: 15 });
		expect(await enter(t, 'correct horse', j)).toMatchObject({ status: 429 });
		expect(await enter(t, 'correct horse', jar())).toMatchObject({ status: 429 }); // per link, not per browser
		expect(j.held.size).toBe(0);

		vi.useFakeTimers({ toFake: ['Date'] });
		try {
			vi.setSystemTime(Date.now() + 16 * 60_000);
			expect(await enter(t, 'nope', j)).toMatchObject({ status: 400, left: 4 }); // the count starts again
			expect(await enter(t, 'correct horse', j)).toMatchObject({ status: 303 });
			// A right password forgets the wrong ones.
			expect(await enter(t, 'nope', jar())).toMatchObject({ status: 400, left: 4 });
		} finally {
			vi.useRealTimers();
		}
	});

	it('a link with no password has no form to send, and a dead one says so', async () => {
		const plain = (await create(owner, { videoId: 'pub1' })).token;
		expect(await enter(plain, 'anything', jar())).toEqual({ status: 303, redirect: `/s/${plain}` });
		expect(await enter('n0-such-token-but-well-formed', 'x', jar())).toMatchObject({ status: 404, gone: true });
	});

	it('a view limit and a password hold together: unlock first, then be counted', async () => {
		const t = (await create(owner, { videoId: 'pub1', password: 'abcd', maxUses: 1 })).token;
		const first = jar();
		await enter(t, 'abcd', first);
		expect(share.shareGrantsMedia(t, 'pub1', first)).toBe(false); // unlocked, not yet counted
		expect((await open(t, first)).state).toBe('ok');
		expect(share.shareGrantsMedia(t, 'pub1', first)).toBe(true);
		const second = jar();
		await enter(t, 'abcd', second);
		expect((await open(t, second)).state).toBe('limit');
		expect(share.shareGrantsMedia(t, 'pub1', second)).toBe(false);
	});
});

describe('the view limit rests on a value only the server can make', () => {
	it('a counted viewer keeps watching; a cookie written by hand counts for nothing', async () => {
		const t = (await create(owner, { videoId: 'pub2', maxUses: 1 })).token;
		const viewer = jar();
		expect((await open(t, viewer)).state).toBe('ok');
		expect(viewer.held.get(share.viewCookie(t))).toBe(share.viewProof(share.getShare(t)!));
		expect(share.shareGrantsMedia(t, 'pub2', viewer)).toBe(true);
		expect((await open(t, viewer)).state).toBe('ok'); // a refresh is not a second view
		expect(share.getShare(t)!.used_count).toBe(1);

		for (const forged of ['1', 'true', share.getShare(t)!.token]) {
			const j = jar({ [share.viewCookie(t)]: forged });
			expect((await open(t, j)).state).toBe('limit');
			expect(share.shareGrantsMedia(t, 'pub2', j)).toBe(false);
		}
	});

	it('a link made BEFORE this server knew better still accepts the old fixed value', async () => {
		const t = (await create(owner, { videoId: 'pub2', maxUses: 1 })).token;
		const since = Number(
			(stateDb().prepare(`SELECT value FROM app_meta WHERE key = 'share_proof_since'`).get() as { value: string }).value
		);
		expect(since).toBeGreaterThan(0);
		const old = jar({ [share.viewCookie(t)]: '1' });
		expect(share.shareGrantsMedia(t, 'pub2', old)).toBe(false);
		stateDb().prepare('UPDATE shares SET created_at = ?, used_count = 1 WHERE token = ?').run(since - 1000, t);
		expect(share.shareGrantsMedia(t, 'pub2', old)).toBe(true); // counted long ago: not cut off
		expect((await open(t, old)).state).toBe('ok');
		expect(share.getShare(t)!.used_count).toBe(1);
	});
});

describe('sharing again hands back the link that is already there', () => {
	it('the same video, the same way: one link, and the answer says it was there', async () => {
		const first = await create(friend, { videoId: 'pub2', reuse: true });
		expect(first).toMatchObject({ status: 201, reused: false });
		const again = await create(friend, { videoId: 'pub2', reuse: true });
		expect(again).toMatchObject({ status: 200, reused: true, token: first.token });
		expect(again.url).toBe(`https://tv.example.org/s/${first.token}`);
		// Without `reuse` every call is a new link, as before.
		const plain = await create(friend, { videoId: 'pub2' });
		expect(plain).toMatchObject({ status: 201, reused: false });
		expect(plain.token).not.toBe(first.token);
	});

	it('another expiry, a view limit or a password is always a new link', async () => {
		const base = await create(friend, { videoId: movieId, reuse: true });
		expect((await create(friend, { videoId: movieId, reuse: true, ttl: '30d' })).token).not.toBe(base.token);
		const capped = await create(friend, { videoId: movieId, reuse: true, maxUses: 5 });
		expect((await create(friend, { videoId: movieId, reuse: true, maxUses: 5 })).token).not.toBe(capped.token);
		const locked = await create(friend, { videoId: movieId, reuse: true, password: 'abcd' });
		expect((await create(friend, { videoId: movieId, reuse: true, password: 'abcd' })).token).not.toBe(locked.token);
		// …and none of those is what a plain share is handed.
		expect((await create(friend, { videoId: movieId, reuse: true })).token).toBe(base.token);
		const forever = await create(friend, { videoId: movieId, reuse: true, ttl: 'never' });
		expect((await create(friend, { videoId: movieId, reuse: true, ttl: 'never' })).token).toBe(forever.token);
	});

	it('not a link in the second half of its life, not a dead one, not somebody else\'s', async () => {
		const mine = await create(friend, { videoId: bareMovieId, reuse: true });
		expect((await create(owner, { videoId: bareMovieId, reuse: true })).token).not.toBe(mine.token);

		const day = 86_400_000;
		const made = Date.now() - 4 * day; // 3 of its 7 days left
		stateDb().prepare('UPDATE shares SET created_at = ?, expires_at = ? WHERE token = ?').run(made, made + 7 * day, mine.token);
		const fresh = await create(friend, { videoId: bareMovieId, reuse: true });
		expect(fresh).toMatchObject({ status: 201, reused: false });
		expect(fresh.token).not.toBe(mine.token);

		// The newest one that qualifies is the one handed out; a revoked link is gone.
		expect((await create(friend, { videoId: bareMovieId, reuse: true })).token).toBe(fresh.token);
		share.revokeShare(fresh.token, friend.id);
		expect((await create(friend, { videoId: bareMovieId, reuse: true })).reused).toBe(false);
	});

	it('`reuse` that is not true or false is a 400', async () => {
		expect(await status(() => sharesRoute.POST(ev(friend, { videoId: 'pub1', reuse: 'yes' })))).toBe(400);
		expect(await status(() => sharesRoute.POST(ev(friend, { videoId: 'pub1', reuse: 1 })))).toBe(400);
	});
});

describe('the picture a link is shown with', () => {
	const shown = async (videoId: string) => {
		const token = (await create(owner, { videoId })).token;
		const data = await open(token, jar(), 'WhatsApp/2.23');
		expect(data.ogImage).toBe(`https://tv.example.org/s/${token}/image`);
		return { tall: data.ogTall, picture: await bytes(await image(token, jar())) };
	};

	it('a movie is its poster', async () => {
		expect(await shown(movieId)).toEqual({ tall: true, picture: 'POSTER-OF-HEAT' });
		expect(share.sharePreviewArt(movieId)).toMatchObject({ tall: true });
	});

	it('an episode is its show\'s poster', async () => {
		expect(await shown(episodeId)).toEqual({ tall: true, picture: 'POSTER-OF-SEVERANCE' });
	});

	it('a creator video is its own wide still', async () => {
		expect(await shown('pub1')).toEqual({ tall: false, picture: 'STILL-OF-PUB1' });
	});

	it('a movie with no poster falls back to its wide art; nothing at all is no picture', async () => {
		expect(await shown(bareMovieId)).toEqual({ tall: false, picture: 'FANART-OF-RONIN' });
		const token = (await create(owner, { videoId: 'noart' })).token; // no art on disk
		expect((await open(token, jar())).ogImage).toBeNull();
		expect(await status(() => image(token, jar()))).toBe(404);
		expect(share.sharePreviewArt('no-such-video')).toBeNull();
	});

	it('the picture goes with the link: a dead or unknown link has none', async () => {
		const token = (await create(owner, { videoId: movieId })).token;
		expect((await image(token, jar())).status).toBe(200);
		share.revokeShare(token, owner.id);
		expect(await status(() => image(token, jar()))).toBe(404);
		expect(await status(() => image('n0-such-token-but-well-formed', jar()))).toBe(404);
	});

	it('the card\'s text joins with a middle dot', async () => {
		const token = (await create(owner, { videoId: 'pub1' })).token;
		const d = await open(token, jar());
		expect(String(d.ogDescription ?? '')).not.toContain('\u2014');
	});
});

describe('the password as a request states it', () => {
	it('none, usable, or not usable', () => {
		const { sharePasswordFrom } = share;
		expect(sharePasswordFrom(undefined)).toBeNull();
		expect(sharePasswordFrom(null)).toBeNull();
		expect(sharePasswordFrom('')).toBeNull();
		expect(sharePasswordFrom('abcd')).toBe('abcd');
		expect(sharePasswordFrom(' a b ')).toBe(' a b '); // exactly as typed
		expect(sharePasswordFrom('abc')).toBeUndefined();
		expect(sharePasswordFrom('x'.repeat(129))).toBeUndefined();
		expect(sharePasswordFrom(1234)).toBeUndefined();
	});
});
