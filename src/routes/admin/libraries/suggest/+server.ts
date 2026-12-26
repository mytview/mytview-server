import { error, json } from '@sveltejs/kit';
import { isOwner } from '$lib/server/visibility';
import { suggestLibraries } from '$lib/server/librarysuggest';
import type { RequestHandler } from './$types';

// Which folders of the media folder look like libraries (the "Found in your media folder" card on
// /admin/libraries). Owner-only, 404 like the rest of the admin area. Reads the disk, so it is asked
// for by the page after it has rendered, never during the page load.
export const GET: RequestHandler = async ({ locals }) => {
	if (!isOwner(locals.user)) throw error(404);
	return json(await suggestLibraries());
};
