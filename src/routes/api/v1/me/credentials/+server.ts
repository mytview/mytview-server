import { error, json } from '@sveltejs/kit';
import {
	findUser,
	verifyPassword,
	setCredentials,
	revokeOtherSessions,
	MIN_PASSWORD_LEN
} from '$lib/server/auth';
import { rateLimited } from '$lib/server/ratelimit';
import type { RequestHandler } from './$types';

/**
 * Change your own name, your own password, or both: `POST { currentPassword, username?, password? }`.
 *
 * The current password is always asked for, so a device that was left signed in cannot take the
 * account over. The sign-in that makes the call stays; a new password signs every OTHER device
 * out, as the Account page's form does. A new name signs nobody out.
 *
 * Who needs it: MytView Desktop, whose owner starts as an account the app made, with a name and a
 * password nobody chose. "Share on My Network" gives that same account the person's own, so a
 * phone has something to sign in with and the watch history stays (docs/desktop-server-design.md,
 * decision 6). Any client may use it.
 */
export const POST: RequestHandler = async (event) => {
	const { locals, request } = event;
	if (!locals.user) throw error(401);
	const body = (await request.json().catch(() => null)) as
		| { currentPassword?: unknown; username?: unknown; password?: unknown }
		| null;
	const current = typeof body?.currentPassword === 'string' ? body.currentPassword : '';
	const username = typeof body?.username === 'string' ? body.username.trim() : undefined;
	const password = typeof body?.password === 'string' ? body.password : undefined;
	if (!current) throw error(400, 'currentPassword is required');
	if (username === undefined && password === undefined) throw error(400, 'nothing to change: send username, password or both');
	// The same damper as signing in: this endpoint also says whether a password is right.
	if (rateLimited(`credentials:u:${locals.user.id}`, 10)) {
		throw error(429, 'too many attempts: wait a minute and try again');
	}

	const me = findUser(locals.user.username);
	if (!me || !(await verifyPassword(current, me.password_hash))) throw error(403, 'Your current password is wrong.');

	if (username !== undefined) {
		if (username.length < 2) throw error(400, 'The name must be at least 2 characters.');
		if (username.length > 64) throw error(400, 'The name must be at most 64 characters.');
		const taken = findUser(username);
		if (taken && taken.id !== me.id) throw error(409, 'That name is taken.');
	}
	if (password !== undefined && password.length < MIN_PASSWORD_LEN) {
		throw error(400, `The password must be at least ${MIN_PASSWORD_LEN} characters.`);
	}

	await setCredentials(me.id, { username, password });
	const signedOut =
		password !== undefined && locals.sessionToken ? revokeOtherSessions(me.id, locals.sessionToken) : 0;
	return json({ user: { id: me.id, username: username ?? me.username }, signedOut });
};
