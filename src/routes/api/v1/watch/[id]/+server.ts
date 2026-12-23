import { error, json } from '@sveltejs/kit';
import { getWatch, saveWatch, positionDecides, inOrder } from '$lib/server/watch';
import { playDurationById } from '$lib/server/playduration';
import { canSeeVideo } from '$lib/server/visibility';
import type { RequestHandler } from './$types';

// Per-user watch state for a video. Mirrors the web /api/watch/[id] and shares the same
// state.db row + `position` unit, so web and native clients stay consistent. POST returns
// the merged state so the app can confirm without a second read. Auth: bearer or cookie.
export const GET: RequestHandler = ({ params, locals }) => {
	if (!locals.user) throw error(401);
	if (!canSeeVideo(locals.user, params.id)) throw error(404);
	return json(getWatch(locals.user.id, params.id));
};

export const POST: RequestHandler = async ({ params, request, locals }) => {
	if (!locals.user) throw error(401);
	if (!canSeeVideo(locals.user, params.id)) throw error(404);
	const user = locals.user;
	// One viewer's writes for one video are applied in ARRIVAL order (watch.ts `inOrder`).
	return inOrder(`${user.id}:${params.id}`, async () => {
		const body = (await request.json().catch(() => ({}))) as {
			position?: unknown;
			watched?: unknown;
		};
		const patch: { position?: number; watched?: boolean } = {};
		if (typeof body.position === 'number' && Number.isFinite(body.position)) {
			patch.position = Math.max(0, body.position);
		}
		if (typeof body.watched === 'boolean') patch.watched = body.watched;
		// A position that decides the flag is judged against the FILE's real length (playduration.ts).
		saveWatch(user.id, params.id, patch, positionDecides(patch) ? await playDurationById(params.id) : undefined);
		return json(getWatch(user.id, params.id));
	});
};
