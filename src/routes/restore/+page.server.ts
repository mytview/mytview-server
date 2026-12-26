/**
 * Restore a backup on a server that has NO ACCOUNT yet: the other way to start a server, beside
 * creating the owner (/signup links here). Moving from MytView Desktop or from another server,
 * and bringing a lost server back, both begin on this page.
 *
 * Open to anybody while there is no account, exactly as creating the owner is; once an account
 * exists the page is gone and a restore is the owner's, on /admin/backup. The file itself arrives
 * through /restore/upload first (BackupUpload.svelte); this action only names it.
 */
import { fail, redirect } from '@sveltejs/kit';
import {
	userCount,
	hashPassword,
	createSession,
	sessionLabelFromRequest,
	MIN_PASSWORD_LEN,
	SESSION_COOKIE,
	cookieOpts
} from '$lib/server/auth';
import { BackupError, dropUpload, restore, stagedUpload } from '$lib/server/backup';
import { isOwner } from '$lib/server/visibility';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = ({ locals }) => {
	// With an account on the server this page has nothing to offer: the owner's is /admin/backup,
	// and everybody else lands on the sign-in page by way of the guard.
	if (userCount() > 0) throw redirect(303, isOwner(locals.user) ? '/admin/backup' : '/');
	return {};
};

export const actions: Actions = {
	default: async ({ request, cookies }) => {
		if (userCount() > 0) {
			return fail(403, { error: 'This server already has an account. Sign in as its owner and restore from the Server page.' });
		}
		const form = await request.formData();
		const username = String(form.get('username') ?? '').trim();
		const password = String(form.get('password') ?? '');
		const staged = stagedUpload(String(form.get('upload') ?? ''));
		if (!staged) {
			return fail(400, { error: 'Choose the backup file again: the server no longer has it.', username });
		}
		// An owner MytView Desktop made: it has no name or password anybody typed.
		const fromDesktop = staged.summary.appMadeOwner;
		if (fromDesktop && !username) {
			return fail(400, { error: 'Choose the name the owner will sign in with.', username });
		}
		if (username && username.length < 2) {
			return fail(400, { error: 'The name must be at least 2 characters.', username });
		}
		if (fromDesktop && !password) {
			return fail(400, { error: 'Choose the password the owner will sign in with.', username });
		}
		if (password && password.length < MIN_PASSWORD_LEN) {
			return fail(400, { error: `The password must be at least ${MIN_PASSWORD_LEN} characters.`, username });
		}
		const passwordHash = password ? await hashPassword(password) : null;
		let ownerId: number;
		let readsAll: boolean;
		try {
			const done = restore(staged.file, { fresh: true, username: username || null, passwordHash });
			ownerId = done.owner.id;
			readsAll = !done.indexKept;
		} catch (e) {
			if (e instanceof BackupError) return fail(e.status, { error: e.message, username });
			throw e;
		}
		await dropUpload();
		// Whoever holds the backup holds everything in it: they are signed in as its owner.
		cookies.set(SESSION_COOKIE, createSession(ownerId, sessionLabelFromRequest(request)), cookieOpts);
		throw redirect(303, '/admin/backup?restored=1' + (readsAll ? '&read=all' : ''));
	}
};
