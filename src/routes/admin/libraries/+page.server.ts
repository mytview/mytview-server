import { error, fail } from '@sveltejs/kit';
import { isOwner } from '$lib/server/visibility';
import {
	listLibraries,
	addLibrary,
	updateLibrary,
	deleteLibrary,
	moveLibrary,
	setLibraryOrder,
	getLibrary,
	librariesTouching,
	rereadAfterEdit,
	normalizeLibraryPath,
	libraryFolderExists,
	type LibraryFormat
} from '$lib/server/libraries';
import { runScan, scanStatus } from '$lib/server/indexer';
import { addSuggestedLibraries, type SuggestedPick } from '$lib/server/librarysuggest';
import { afterFirstIndex } from '$lib/libraryHref';
import { listLibraryMaps, getLink } from '$lib/server/federation';
import { purgeLinkRows } from '$lib/server/fedsync';
import { castImagesEnabled, setCastImages, CAST_IMAGE_HOSTS } from '$lib/server/credits';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = ({ locals }) => {
	// Owner-only. 404 (not 403) so the admin area isn't even discoverable to other accounts.
	if (!isOwner(locals.user)) throw error(404);
	const libraries = listLibraries().map((l) => ({ ...l, exists: libraryFolderExists(l.path) }));
	// Cast photos (credits.ts): the one thing this server fetches from outside for a library.
	return { libraries, castImages: castImagesEnabled(), castImageHosts: [...CAST_IMAGE_HOSTS] };
};

type Parsed = { name: string; path: string; format: LibraryFormat; newPrivate: boolean; showInRecent: boolean };

/** Validate the shared add/edit fields; returns the parsed values or a user-facing error string. */
function parseForm(data: FormData): Parsed | { error: string } {
	const name = String(data.get('name') ?? '').trim();
	const format = String(data.get('format') ?? '');
	const newPrivate = data.get('newPrivate') != null; // checkbox only submits when checked
	const showInRecent = data.get('showInRecent') != null;
	if (!name) return { error: 'Name is required.' };
	if (format !== 'channels' && format !== 'series' && format !== 'movies') return { error: 'Pick a format.' };
	const path = normalizeLibraryPath(String(data.get('path') ?? ''));
	if (path == null) return { error: 'That folder is outside the media root.' };
	return { name, path, format, newPrivate, showInRecent };
}

export const actions: Actions = {
	add: async ({ request, locals }) => {
		if (!isOwner(locals.user)) throw error(403);
		const p = parseForm(await request.formData());
		if ('error' in p) return fail(400, { error: p.error });
		try {
			addLibrary(p.name, p.path, p.format, p.newPrivate, p.showInRecent);
		} catch {
			return fail(400, { error: 'Another library already uses that folder.' }); // UNIQUE(path)
		}
		// The new library is read, with any library whose folder overlaps its own (a file one of them
		// indexed may now be the other's). The rest get the routine look for changes: seconds.
		void runScan(librariesTouching([p.path]), { why: `library added: ${p.name}` });
		return { ok: true };
	},

	// The suggestions card: add every folder the owner ticked, as named and typed in its row. One
	// `pick` per ticked row holds the row's number; the row's fields are `path:<n>`, `name:<n>`,
	// `format:<n>`. Rows stand alone (a bad one is reported, the others are added), then ONE scan.
	addSuggested: async ({ request, locals }) => {
		if (!isOwner(locals.user)) throw error(403);
		const data = await request.formData();
		const picks: SuggestedPick[] = data.getAll('pick').map((n) => ({
			path: String(data.get(`path:${n}`) ?? ''),
			name: String(data.get(`name:${n}`) ?? ''),
			format: String(data.get(`format:${n}`) ?? ''),
			showInRecent: data.get(`recent:${n}`) != null // a checkbox: sent only when ticked
		}));
		if (!picks.length) return fail(400, { error: 'Tick at least one folder to add.' });
		const had = new Set(listLibraries().map((l) => l.id));
		const { added, errors } = addSuggestedLibraries(picks);
		const seq = scanStatus().seq; // before the scan: it moves when that scan has indexed something
		if (added.length) {
			// Like `add`: the new libraries are read, with whatever overlaps them.
			const fresh = listLibraries().filter((l) => !had.has(l.id));
			void runScan(librariesTouching(fresh.map((l) => l.path)), { why: `libraries added: ${added.join(', ')}` });
		}
		if (!added.length) return fail(400, { error: errors.join(' ') });
		// These are the server's first libraries: the page takes the owner on when the index is
		// done, to Recent, or to the first library when none of them shows in Recent (`then`).
		// `seq` lets the page tell "done" without having seen the scan run: a small library is
		// indexed between two of its polls.
		const all = listLibraries();
		const then = all.length === added.length ? { ...afterFirstIndex(all), seq } : null;
		return { ok: true, addedSuggested: added, suggestErrors: errors, then };
	},

	update: async ({ request, locals }) => {
		if (!isOwner(locals.user)) throw error(403);
		const data = await request.formData();
		const id = Number(data.get('id'));
		if (!Number.isInteger(id) || id <= 0) return fail(400, { error: 'Bad library id.' });
		const p = parseForm(data);
		if ('error' in p) return fail(400, { error: p.error });
		const before = getLibrary(id);
		try {
			updateLibrary(id, p.name, p.path, p.format, p.newPrivate, p.showInRecent);
		} catch (e) {
			// format-locked = this library receives federated content of its current format (libraries.ts).
			return fail(400, {
				error:
					e instanceof Error && e.message.startsWith('format-locked')
						? 'This library receives federated content — its format is locked while mapped.'
						: 'Another library already uses that folder.'
			});
		}
		// Only what the edit can have changed is read again: a new folder or format re-reads this
		// library (and those overlapping it), a renamed movies library gets the routine scan, and a
		// box ticked or unticked needs no scan at all (libraries.ts `rereadAfterEdit`).
		const reread = rereadAfterEdit(before, getLibrary(id));
		if (reread !== null) void runScan(reread, { why: `library edited: ${p.name}` });
		return { ok: true, rescanned: reread !== null };
	},

	delete: async ({ request, locals }) => {
		if (!isOwner(locals.user)) throw error(403);
		const id = Number((await request.formData()).get('id'));
		if (!Number.isInteger(id) || id <= 0) return fail(400, { error: 'Bad library id.' });
		// Mirrored federation rows are NOT scan-pruned (peer_id filters) — purge them now for any
		// mapping that targeted this library; the map rows themselves cascade with the library row.
		for (const m of listLibraryMaps().filter((m) => m.local_library_id === id)) {
			const link = getLink(m.link_id);
			if (link) purgeLinkRows(link.peer_prefix, id);
		}
		const gone = getLibrary(id);
		deleteLibrary(id); // removes the config; its channels/videos are pruned by the scan below
		// Its rows go because no library walks its folder any more. A library overlapping that folder
		// is re-read (it may hold those files now); the rest get the routine look for changes. A
		// list, even an empty one, is a scan asked for on purpose: it may prune down to nothing.
		void runScan(librariesTouching([gone?.path]), { why: `library deleted: ${gone?.name ?? id}` });
		return { ok: true };
	},

	// Reorder, a card dropped in its new place: the whole order, as ids. Pure display state: every
	// surface (web tabs, /api/v1/libraries → TV tab promotion, pickers) reads the same order, so no
	// rescan is needed.
	reorder: async ({ request, locals }) => {
		if (!isOwner(locals.user)) throw error(403);
		const ids = String((await request.formData()).get('order') ?? '')
			.split(',')
			.map(Number);
		if (!ids.length || ids.some((id) => !Number.isInteger(id) || id <= 0)) return fail(400, { error: 'Bad order.' });
		setLibraryOrder(ids);
		return { ok: true };
	},

	// Reorder, one step up or down (the arrow keys on a card's handle).
	move: async ({ request, locals }) => {
		if (!isOwner(locals.user)) throw error(403);
		const data = await request.formData();
		const id = Number(data.get('id'));
		const dir = String(data.get('dir'));
		if (!Number.isInteger(id) || id <= 0 || (dir !== 'up' && dir !== 'down')) {
			return fail(400, { error: 'Bad move.' });
		}
		moveLibrary(id, dir);
		return { ok: true };
	},

	// Force a FULL re-index in the background (fire-and-forget so the request returns immediately;
	// the header polls /api/status for progress). Full — not incremental — so a library re-point
	// re-assigns already-indexed files instead of skipping them by mtime. No-op if one's running.
	scan: async ({ locals }) => {
		if (!isOwner(locals.user)) throw error(403);
		void runScan(true, { why: 'Scan now on the Libraries page' });
		return { scanned: true };
	},

	// Owner switch: may this server fetch cast photos from the image hosts metadata files name?
	// The checkbox only submits when checked. Takes effect at once: off stops both the fetching and
	// the publishing of photo addresses (photos already on disk are simply no longer served).
	castImages: async ({ request, locals }) => {
		if (!isOwner(locals.user)) throw error(403);
		setCastImages((await request.formData()).get('enabled') != null);
		return { castSaved: true };
	}
};
