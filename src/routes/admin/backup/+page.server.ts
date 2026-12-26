/**
 * The owner's Backup page: download a backup, see the copies the server kept by itself, restore
 * one of either over what is here now. What a backup is and the rules of a restore are in
 * lib/server/backup.ts. The download itself is `download/`; an upload arrives through
 * /restore/upload (BackupUpload.svelte).
 */
import { error, fail, redirect } from '@sveltejs/kit';
import { BackupError, dropUpload, restore, stagedUpload } from '$lib/server/backup';
import { findCopy, listCopies, KEPT_PER_KIND } from '$lib/server/statecopies';
import { listLibraries, libraryFolderExists } from '$lib/server/libraries';
import { scanStatus } from '$lib/server/indexer';
import { stateDb } from '$lib/server/state';
import { isOwner } from '$lib/server/visibility';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = ({ locals, url }) => {
	// Owner-only. 404 (not 403) so the admin area isn't even discoverable to other accounts.
	if (!isOwner(locals.user)) throw error(404);
	const libraries = listLibraries();
	return {
		owner: locals.user!.username,
		copies: listCopies().map(({ name, kind, version, at, bytes }) => ({ name, kind, version, at, bytes })),
		keptPerKind: KEPT_PER_KIND,
		// Arriving from a restore (here or on the first screen): say what came back and what to check.
		restored: url.searchParams.get('restored') === '1',
		// The restore left no list of videos to go on (other libraries than before, or none): the
		// scan now running reads every file, as on a first index. The page says so, or it looks
		// as if the restore had brought nothing.
		readsAll: url.searchParams.get('read') === 'all',
		accounts: (stateDb().prepare('SELECT COUNT(*) AS c FROM users').get() as { c: number }).c,
		libraries: libraries.length,
		// A backup names each library's folder inside the media folder. On another machine that
		// folder may not be there: say which, since nothing of such a library can be listed.
		missing: libraries
			.filter((l) => !l.virtual && !libraryFolderExists(l.path))
			.map((l) => ({ name: l.name, path: l.path })),
		scanning: scanStatus().scanning
	};
};

export const actions: Actions = {
	// Replace what is on this server with an uploaded backup (`upload`) or a kept copy (`copy`).
	restore: async ({ request, locals }) => {
		if (!isOwner(locals.user)) throw error(403);
		const form = await request.formData();
		const copyName = String(form.get('copy') ?? '');
		let file: string;
		if (copyName) {
			const copy = findCopy(copyName);
			if (!copy) return fail(400, { error: 'That copy is no longer kept.' });
			file = copy.file;
		} else {
			const staged = stagedUpload(String(form.get('upload') ?? ''));
			if (!staged) return fail(400, { error: 'Choose the backup file again: the server no longer has it.' });
			file = staged.file;
		}
		let readsAll: boolean;
		try {
			readsAll = !restore(file, { fresh: false, ownerId: locals.user!.id }).indexKept;
		} catch (e) {
			if (e instanceof BackupError) return fail(e.status, { error: e.message });
			throw e;
		}
		if (!copyName) await dropUpload();
		throw redirect(303, '/admin/backup?restored=1' + (readsAll ? '&read=all' : ''));
	}
};
