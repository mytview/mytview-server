import { error, json } from '@sveltejs/kit';
import { getVideo } from '$lib/server/queries';
import { canSeeChannel } from '$lib/server/visibility';
import { playDuration } from '$lib/server/playduration';
import { videoCredits } from '$lib/server/credits';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async ({ params, locals }) => {
	const v = getVideo(params.id);
	if (!v || !canSeeChannel(locals.user, v.channel_id)) throw error(404);
	// `duration` is the FILE's real length (playduration.ts), same as the /api/v1 detail.
	return json({ ...v, duration: await playDuration(v), credits: videoCredits(v) });
};
