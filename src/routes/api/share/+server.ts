import { error, json } from '@sveltejs/kit';
import {
	createShare,
	shareable,
	sharePasswordFrom,
	SHARE_PASSWORD_MIN,
	SHARE_PASSWORD_MAX,
	SHARE_TTLS,
	type ShareTtl
} from '$lib/server/share';
import { hashPassword } from '$lib/server/auth';
import { canSeeVideo } from '$lib/server/visibility';
import { externalOrigin } from '$lib/server/origin';
import type { RequestHandler } from './$types';

// Any signed-in account, for a video it can see. Creates a public share link for one video.
// (The web dialog's route; native clients use /api/v1/shares, same rules.)
export const POST: RequestHandler = async (event) => {
	const { request, locals } = event;
	if (!locals.user) throw error(401);
	const body = (await request.json().catch(() => ({}))) as {
		videoId?: unknown;
		ttl?: unknown;
		maxUses?: unknown;
		password?: unknown;
	};
	const videoId = typeof body.videoId === 'string' ? body.videoId : '';
	// The sharer must be able to see the video (owner always can) — no sharing a private channel
	// you weren't granted; canSeeVideo also fails closed on an unknown id.
	if (!videoId || !canSeeVideo(locals.user, videoId)) throw error(400, 'unknown video');
	// A federated video's file is the peer's: there is nothing here for a public link to serve.
	if (!shareable(videoId)) throw error(400, 'this video cannot be shared');

	const ttl: ShareTtl = SHARE_TTLS.includes(body.ttl as ShareTtl) ? (body.ttl as ShareTtl) : '7d';
	// only 1 / 5 / unlimited(null) are offered; anything else → unlimited
	const maxUses = body.maxUses === 1 || body.maxUses === 5 ? body.maxUses : null;

	// The one field this route is strict about: a password that was asked for and cannot be used is
	// an error, never a link without one.
	const password = sharePasswordFrom(body.password);
	if (password === undefined) {
		throw error(400, `The password needs ${SHARE_PASSWORD_MIN} to ${SHARE_PASSWORD_MAX} characters.`);
	}

	const token = createShare(locals.user.id, videoId, ttl, maxUses, password ? await hashPassword(password) : null);
	// A share link is sent to OTHER people, so it must be the externally-reachable host (proxy-aware) —
	// url.origin would emit the container's internal name behind a reverse proxy. See externalOrigin.
	return json({ token, url: `${externalOrigin(event)}/s/${token}`, hasPassword: password != null });
};
