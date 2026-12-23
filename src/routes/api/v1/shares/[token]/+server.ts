import { error, json } from '@sveltejs/kit';
import { revokeShare } from '$lib/server/share';
import type { RequestHandler } from './$types';

// Revoke one of the CALLER's share links (contract §Shares). Scoped inside revokeShare: a token that
// is not theirs, or does not exist, answers the same 404.
export const DELETE: RequestHandler = ({ params, locals }) => {
	if (!locals.user) throw error(401);
	if (!revokeShare(params.token, locals.user.id)) throw error(404, 'share not found');
	return json({ ok: true });
};
