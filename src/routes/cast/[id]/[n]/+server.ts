import { error } from '@sveltejs/kit';
import { serveFile } from '$lib/server/files';
import { canSeeChannel } from '$lib/server/visibility';
import { verifyMedia } from '$lib/server/mediaToken';
import { castImage, castOwnerChannel } from '$lib/server/credits';
import type { RequestHandler } from './$types';

// The photo of cast member `n` of one title: `id` is a movie's VIDEO id or a show's CHANNEL id
// (credits.ts). The picture is one THIS SERVER fetched from the image host a metadata file names
// and keeps on disk; a client never contacts that host. Same access rule as /poster: a valid
// signed URL (the apps) stands in for the session, otherwise the viewer must be able to see the
// owning channel, so a private title's cast cannot be probed. Access is settled BEFORE the lookup
// that may fetch. 404 = no photo (off by owner setting, none named, or the fetch failed): the
// client draws initials.
export const GET: RequestHandler = async ({ params, request, url, locals }) => {
	const n = Number(params.n);
	if (!Number.isInteger(n) || n < 0) throw error(404);
	const channelId = castOwnerChannel(params.id);
	if (!channelId) throw error(404);
	if (!verifyMedia('cast', params.id, url) && !canSeeChannel(locals.user, channelId)) throw error(404);
	const file = await castImage(params.id, n);
	if (!file) throw error(404);
	return serveFile(request, file.absPath, file.stat);
};
