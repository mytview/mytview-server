import { error, redirect } from '@sveltejs/kit';
import {
	redeemWebLoginCode,
	createSession,
	sessionLabelFromRequest,
	SESSION_COOKIE,
	cookieOpts
} from '$lib/server/auth';
import { isOwner } from '$lib/server/visibility';
import { listLibraries } from '$lib/server/libraries';
import type { RequestHandler } from './$types';

// Browser landing for the native owner-admin punch-out. The app opens this URL (login-exempt in
// hooks) with a single-use `code` minted over its bearer API; we trade it for a WEB session cookie
// and redirect to the requested admin page. `to` is whitelisted to the punch-out targets so this
// can't be turned into an open redirect.
const ALLOWED_TARGETS = new Set([
	'/admin/visibility',
	'/admin/libraries',
	'/admin/backup',
	'/invite',
	// Where a TV's code is typed in: MytView Desktop's "Approve a TV".
	'/link',
	'/shares',
	'/sessions'
]);

export const GET: RequestHandler = ({ url, cookies, request }) => {
	const code = url.searchParams.get('code') ?? '';
	const requested = url.searchParams.get('to') ?? '/';
	const to = ALLOWED_TARGETS.has(requested) ? requested : '/';

	const userId = redeemWebLoginCode(code);
	if (userId == null) {
		throw error(401, 'This link has expired. Open the page again from the app.');
	}

	cookies.set(SESSION_COOKIE, createSession(userId, sessionLabelFromRequest(request)), cookieOpts);
	// An owner whose server has no library yet lands where libraries are added (that page looks at
	// the media folder and suggests them) instead of on an empty home page. Decided here so every
	// caller gets it: the desktop app's "Open MytView" on a first run, and the mobile apps.
	if (to === '/' && isOwner({ id: userId }) && listLibraries().length === 0) {
		throw redirect(303, '/admin/libraries');
	}
	throw redirect(303, to);
};
