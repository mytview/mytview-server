/**
 * POST /api/v1/me/credentials: an account changes its own name and password, proving the current
 * password. It is what "Share on My Network" in MytView Desktop turns the app-made owner into the
 * person's own account with.
 */
import { describe, it, expect, afterAll } from 'vitest';
import { tempEnv } from './helpers';

const env = tempEnv();
const { stateDb } = await import('../src/lib/server/state');
const auth = await import('../src/lib/server/auth');
const route = await import('../src/routes/api/v1/me/credentials/+server');

afterAll(() => env.cleanup());

const owner = await auth.createUser('local', 'made-by-the-app-000000');
const other = await auth.createUser('kid', 'kidpassword');
// Three sign-ins of the owner (the app, its window, a phone) and one of somebody else.
const app = auth.createSession(owner.id, 'MytView Desktop');
const windowCookie = auth.createSession(owner.id, 'Safari');
const kid = auth.createSession(other.id, 'iPhone');
stateDb().prepare(`INSERT INTO watch_state (user_id, video_id, position, watched, updated_at) VALUES (?, 'v1', 30, 1, ?)`).run(owner.id, Date.now());

/** Calls the handler as the holder of `token`; answers `{ status, body }` whether it returns or throws. */
async function post(token: string | null, body: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
	const user = token ? auth.userForSession(token) : null;
	try {
		const res = await route.POST({
			locals: { user, sessionToken: user ? token : undefined },
			request: new Request('http://s/api/v1/me/credentials', { method: 'POST', body: JSON.stringify(body) })
		} as never);
		return { status: res.status, body: await res.json() };
	} catch (e) {
		const err = e as { status?: number; body?: { message?: string } };
		if (typeof err.status !== 'number') throw e;
		return { status: err.status, body: { message: err.body?.message } };
	}
}

describe('changing your own name and password', () => {
	it('needs a sign-in and the current password', async () => {
		expect((await post(null, { currentPassword: 'x', username: 'sam' })).status).toBe(401);
		expect((await post(app, { username: 'sam' })).status).toBe(400);
		expect(await post(app, { currentPassword: 'not-it', username: 'sam' })).toMatchObject({
			status: 403,
			body: { message: 'Your current password is wrong.' }
		});
		expect(auth.findUser('local')?.id).toBe(owner.id);
	});

	it('turns down a name that is too short, too long or somebody else\'s, and a short password', async () => {
		const current = 'made-by-the-app-000000';
		expect((await post(app, { currentPassword: current })).status).toBe(400);
		expect((await post(app, { currentPassword: current, username: ' f ' })).status).toBe(400);
		expect((await post(app, { currentPassword: current, username: 'x'.repeat(65) })).status).toBe(400);
		// Names are compared without regard to case, as the sign-in does.
		expect(await post(app, { currentPassword: current, username: 'KID' })).toMatchObject({ status: 409 });
		expect((await post(app, { currentPassword: current, username: 'sam', password: '12345' })).status).toBe(400);
		// Nothing changed, the name included: a refusal changes no half.
		expect(auth.findUser('local')?.id).toBe(owner.id);
		expect(auth.findUser('sam')).toBeUndefined();
	});

	it('gives the same account the new name and password, keeps the caller signed in and signs the others out', async () => {
		const done = await post(app, { currentPassword: 'made-by-the-app-000000', username: ' sam ', password: 'my-own-password' });
		expect(done).toMatchObject({ status: 200, body: { user: { id: owner.id, username: 'sam' }, signedOut: 1 } });

		// The same account: its id and what it watched.
		expect(auth.findUser('local')).toBeUndefined();
		const me = auth.findUser('sam')!;
		expect(me.id).toBe(owner.id);
		expect(await auth.verifyPassword('my-own-password', me.password_hash)).toBe(true);
		expect(await auth.verifyPassword('made-by-the-app-000000', me.password_hash)).toBe(false);
		expect((stateDb().prepare('SELECT COUNT(*) AS c FROM watch_state WHERE user_id = ?').get(owner.id) as { c: number }).c).toBe(1);

		// The app that asked is still signed in, under the new name; the window's sign-in is gone.
		expect(auth.userForSession(app)).toEqual({ id: owner.id, username: 'sam' });
		expect(auth.userForSession(windowCookie)).toBeNull();
		// Somebody else's sign-in is not touched.
		expect(auth.userForSession(kid)?.username).toBe('kid');
	});

	it('changes the name alone without signing anybody out, and keeps your own name when sent again', async () => {
		const phone = auth.createSession(owner.id, 'iPhone');
		const done = await post(app, { currentPassword: 'my-own-password', username: 'Samira' });
		expect(done).toMatchObject({ status: 200, body: { user: { username: 'Samira' }, signedOut: 0 } });
		expect(auth.userForSession(phone)?.username).toBe('Samira');
		// The name you already have, in another case, is yours: not "taken".
		expect((await post(app, { currentPassword: 'my-own-password', username: 'samira' })).status).toBe(200);
	});
});
