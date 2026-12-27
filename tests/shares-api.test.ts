/**
 * Share links for native clients (/api/v1/shares): create, list, revoke — the same links the web
 * dialog makes, under the same rules, plus the two decisions every client reads instead of guessing:
 * the descriptor's `canShare` and the `sharelinks` capability.
 *
 * What must never happen: a link for a video the caller cannot see, a link for a federated video (the
 * file is the peer's), a mangled body minting a never-expiring unlimited link, one account revoking
 * or listing another's links, or a share token opening the API.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { tempEnv, writeChannelVideo } from './helpers';

const env = tempEnv();
const { scan } = await import('../src/lib/server/indexer');
const { addLibrary } = await import('../src/lib/server/libraries');
const { createUser } = await import('../src/lib/server/auth');
const { db } = await import('../src/lib/server/db');
const { setChannelPrivate } = await import('../src/lib/server/visibility');
const { getShare, shareGrantsMedia: grants, shareState, shareable } = await import('../src/lib/server/share');
/** The grant for a browser that holds no cookie of the link (`_counted` is always false here). */
const shareGrantsMedia = (token: string, videoId: string, _counted: false) => grants(token, videoId, { get: () => undefined });
const { verifyMedia } = await import('../src/lib/server/mediaToken');
const { handle } = await import('../src/hooks.server');
const sharesRoute = await import('../src/routes/api/v1/shares/+server');
const shareRoute = await import('../src/routes/api/v1/shares/[token]/+server');
const webShareRoute = await import('../src/routes/api/share/+server');
const detailRoute = await import('../src/routes/api/v1/videos/[id]/+server');
const statusRoute = await import('../src/routes/api/v1/status/+server');

type User = { id: number; username: string };
let owner: User;
let friend: User;

const ev = (user: User | undefined, method: string, body?: unknown, extra: Record<string, unknown> = {}) =>
	({
		locals: { user },
		url: new URL('http://internal:3000/api/v1/shares'),
		request: new Request('http://internal:3000/api/v1/shares', {
			method,
			headers: { 'x-forwarded-host': 'tv.example.org', 'x-forwarded-proto': 'https' },
			body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body)
		}),
		...extra
	}) as never;
const create = (user: User, body: unknown) => sharesRoute.POST(ev(user, 'POST', body));
const list = async (user: User) => (await (await sharesRoute.GET(ev(user, 'GET'))).json()).items as Record<string, unknown>[];
/** SvelteKit `error()` throws: the status of whatever the call threw, or of its Response. */
const status = async (run: () => Promise<Response> | Response) => {
	try {
		return (await run()).status;
	} catch (e) {
		return (e as { status?: number }).status ?? 500;
	}
};

beforeAll(async () => {
	addLibrary('Videos', '', 'channels', false);
	writeChannelVideo(env.mediaRoot, 'Open', 'pub1', { title: 'A public video' });
	writeChannelVideo(env.mediaRoot, 'Open', 'pub2');
	writeChannelVideo(env.mediaRoot, 'Closed', 'priv1', { title: 'A private video' });
	await scan();
	owner = await createUser('owner', 'pw123456'); // the first account is the owner
	friend = await createUser('friend', 'pw123456');
	const closed = (db().prepare("SELECT channel_id FROM videos WHERE id = 'priv1'").get() as { channel_id: string }).channel_id;
	setChannelPrivate(closed, true);
	// A federated row: mirrored catalog, no local file (fed-sync writes these; here by hand).
	const open = (db().prepare("SELECT channel_id FROM videos WHERE id = 'pub1'").get() as { channel_id: string }).channel_id;
	db().prepare(
		"INSERT INTO videos (id, channel_id, title, video_path, info_path, mtime, peer_id) VALUES ('fed:peer1:x1', ?, 'A peer video', 'fed:peer1/x1', 'fed:peer1/x1', 0, 'peer1')"
	).run(open);
});
afterAll(() => env.cleanup());

const sharesState = await import('../src/lib/server/state');

describe('POST /api/v1/shares', () => {
	it('creates a link with the defaults (7 days, unlimited) on the EXTERNAL origin', async () => {
		const before = Date.now();
		const res = await create(friend, { videoId: 'pub1' });
		expect(res.status).toBe(201);
		const s = await res.json();
		expect(s.url).toBe(`https://tv.example.org/s/${s.token}`); // the proxy's host, not internal:3000
		expect(s).toMatchObject({ videoId: 'pub1', videoTitle: 'A public video', maxUses: null, usedCount: 0, state: 'live' });
		expect(s.expiresAt).toBeGreaterThanOrEqual(before + 7 * 86_400_000);
		expect(s.expiresAt).toBeLessThanOrEqual(Date.now() + 7 * 86_400_000);
		// It is a real share: the token grants exactly this video's media, and no other's.
		expect(getShare(s.token)?.created_by).toBe(friend.id);
		expect(shareGrantsMedia(s.token, 'pub1', false)).toBe(true);
		expect(shareGrantsMedia(s.token, 'pub2', false)).toBe(false);
	});

	it('honours every offered expiry and view limit', async () => {
		for (const ttl of ['1h', '24h', '7d', '30d']) {
			const s = await (await create(friend, { videoId: 'pub2', ttl })).json();
			expect(s.expiresAt).toBeGreaterThan(Date.now());
		}
		const never = await (await create(friend, { videoId: 'pub2', ttl: 'never', maxUses: 1 })).json();
		expect(never.expiresAt).toBeNull();
		expect(never.maxUses).toBe(1);
		expect((await (await create(friend, { videoId: 'pub2', maxUses: 5 })).json()).maxUses).toBe(5);
		expect((await (await create(friend, { videoId: 'pub2', maxUses: null })).json()).maxUses).toBeNull();
	});

	it('a value that is present but not offered is a 400, never a silent default', async () => {
		const count = () => (sharesState.stateDb().prepare('SELECT COUNT(*) AS c FROM shares').get() as { c: number }).c;
		const n = count();
		for (const body of [
			{ videoId: 'pub1', ttl: 'forever' },
			{ videoId: 'pub1', ttl: 7 },
			{ videoId: 'pub1', maxUses: 3 },
			{ videoId: 'pub1', maxUses: '1' },
			{ videoId: 'pub1', maxUses: 0 },
			'not json',
			'[]'
		]) {
			expect(await status(() => create(friend, body))).toBeGreaterThanOrEqual(400);
		}
		expect(count()).toBe(n); // nothing was minted
	});

	it('refuses a video the caller cannot see, an unknown id and a federated video', async () => {
		expect(await status(() => create(friend, { videoId: 'priv1' }))).toBe(404);
		expect(await status(() => create(friend, { videoId: 'nope' }))).toBe(404);
		expect(await status(() => create(friend, {}))).toBe(404);
		expect((await create(owner, { videoId: 'priv1' })).status).toBe(201); // the owner sees everything
		expect(await status(() => create(owner, { videoId: 'fed:peer1:x1' }))).toBe(400);
		// …and so does the web dialog's route.
		expect(await status(() => webShareRoute.POST(ev(owner, 'POST', { videoId: 'fed:peer1:x1' })))).toBe(400);
		expect(await status(() => create(undefined as never, { videoId: 'pub1' }))).toBe(401);
	});
});

describe('GET /api/v1/shares and DELETE /api/v1/shares/[token]', () => {
	it('lists only the caller\'s links, newest first, with a signed thumbnail only for a video they can see', async () => {
		const mine = await list(friend);
		const theirs = await list(owner);
		expect(mine.length).toBeGreaterThan(0);
		expect(mine.every((s) => getShare(s.token as string)?.created_by === friend.id)).toBe(true);
		expect(theirs.every((s) => getShare(s.token as string)?.created_by === owner.id)).toBe(true);
		const times = mine.map((s) => s.createdAt as number);
		expect([...times].sort((a, b) => b - a)).toEqual(times);
		expect(mine[0].url).toBe(`https://tv.example.org/s/${mine[0].token}`);
	});

	it('a signed thumbnail is minted only while the caller can still see the video', async () => {
		const row = () => db().prepare("SELECT thumb_path FROM videos WHERE id = 'pub1'").get() as { thumb_path: string | null };
		db().prepare("UPDATE videos SET thumb_path = 'Open/pub1.jpg' WHERE id = 'pub1'").run();
		expect(row().thumb_path).toBe('Open/pub1.jpg');
		const s = (await list(friend)).find((x) => x.videoId === 'pub1')!;
		expect(typeof s.thumb).toBe('string');
		expect(verifyMedia('thumb', 'pub1', new URL('http://h' + s.thumb))).toBe(true);
		// The channel goes private AFTER the link was made: the link keeps working (by design), the
		// caller's list still names it so it can be revoked, but no new signed art is handed out.
		const chan = (db().prepare("SELECT channel_id FROM videos WHERE id = 'pub1'").get() as { channel_id: string }).channel_id;
		setChannelPrivate(chan, true);
		const after = (await list(friend)).find((x) => x.videoId === 'pub1')!;
		expect(after.thumb).toBeNull();
		expect(after.videoTitle).toBe('A public video');
		setChannelPrivate(chan, false);
	});

	it('revokes the caller\'s own link; someone else\'s, or an unknown one, is the same 404', async () => {
		const s = await (await create(friend, { videoId: 'pub1' })).json();
		const del = (user: User, token: string) => shareRoute.DELETE({ params: { token }, locals: { user } } as never);
		expect(await status(() => del(owner, s.token))).toBe(404); // not the owner's link, even for the owner
		expect(getShare(s.token)).not.toBeNull();
		expect(await status(() => del(friend, 'no-such-token-0000000000'))).toBe(404);
		expect((await del(friend, s.token)).status).toBe(200);
		expect(getShare(s.token)).toBeNull();
		expect(shareGrantsMedia(s.token, 'pub1', false)).toBe(false); // revoked = the media is gone with it
		expect((await list(friend)).some((x) => x.token === s.token)).toBe(false);
	});

	it('states where each link stands: live, expired, spent', () => {
		const now = 1_000_000;
		expect(shareState({ expires_at: null, max_uses: null, used_count: 99 }, now)).toBe('live');
		expect(shareState({ expires_at: now + 1, max_uses: 5, used_count: 4 }, now)).toBe('live');
		expect(shareState({ expires_at: now, max_uses: null, used_count: 0 }, now)).toBe('expired');
		expect(shareState({ expires_at: null, max_uses: 1, used_count: 1 }, now)).toBe('spent');
		expect(shareState({ expires_at: now - 1, max_uses: 1, used_count: 1 }, now)).toBe('expired');
	});
});

describe('what a client reads before offering the control', () => {
	it('the descriptor says whether THIS video can be shared', async () => {
		const get = async (id: string) => (await detailRoute.GET({ params: { id }, locals: { user: owner } } as never)).json();
		expect((await get('pub1')).canShare).toBe(true);
		// A federated video's file is the peer's: nothing here for a public link to serve.
		expect(shareable('fed:peer1:x1')).toBe(false);
		expect(shareable('pub1')).toBe(true);
		expect(shareable('no-such-video')).toBe(false);
	});

	it('the status capabilities name the endpoints', async () => {
		const body = await (await statusRoute.GET({ locals: { user: friend } } as never)).json();
		expect(body.capabilities).toContain('sharelinks');
	});
});

describe('the auth hook', () => {
	const hookStatus = async (u: string, headers: Record<string, string> = {}) =>
		(
			await handle({
				event: {
					url: new URL(u),
					request: new Request(u, { headers }),
					cookies: { get: () => undefined },
					locals: {},
					getClientAddress: () => '198.51.100.9'
				},
				resolve: async () => new Response('ok')
			} as never)
		).status;

	it('gates the endpoints behind a session: no credentials, and a share token is not one', async () => {
		const s = await (await create(friend, { videoId: 'pub1' })).json();
		expect(await hookStatus('http://t/api/v1/shares')).toBe(401);
		expect(await hookStatus(`http://t/api/v1/shares/${s.token}`)).toBe(401);
		// A share token opens ONE video's media, never the API that manages links.
		expect(await hookStatus(`http://t/api/v1/shares?s=${s.token}`)).toBe(401);
		expect(await hookStatus(`http://t/media/pub1?s=${s.token}`)).toBe(200);
	});
});
