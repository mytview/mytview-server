import { error, json } from '@sveltejs/kit';
import {
	createShare,
	listSharesByUser,
	reusableShare,
	shareable,
	sharePasswordFrom,
	shareState,
	SHARE_PASSWORD_MIN,
	SHARE_PASSWORD_MAX,
	SHARE_TTLS,
	type ShareTtl,
	type ShareRow
} from '$lib/server/share';
import { hashPassword } from '$lib/server/auth';
import { canSeeVideo } from '$lib/server/visibility';
import { externalOrigin } from '$lib/server/origin';
import { signedPath } from '$lib/server/mediaToken';
import type { RequestHandler } from './$types';

// Public share links for native clients (contract §Shares): the same links the web dialog makes,
// with the same rules — any signed-in account, for a video it can see, on this server's own files.
// A share is the CALLER's: the list shows only their links and only they can revoke one.

/** One link as a client renders it. `url` is the address to hand to someone else, so it is built
 *  on the externally-reachable origin (origin.ts), never on what this process thinks it is called. */
function shape(
	origin: string,
	s: ShareRow & { video_title?: string | null; thumb_path?: string | null },
	user: App.Locals['user']
) {
	return {
		token: s.token,
		url: `${origin}/s/${s.token}`,
		videoId: s.video_id,
		videoTitle: s.video_title ?? null, // null = the video has left the library (the link is dead)
		// A signed image URL is a capability, so it is minted only while the caller can still see the
		// video: a channel made private after the link was created keeps its art private (the link
		// itself keeps working, by design, until it is revoked).
		thumb: s.thumb_path && canSeeVideo(user, s.video_id) ? signedPath('thumb', s.video_id) : null,
		createdAt: s.created_at,
		expiresAt: s.expires_at, // epoch ms; null = never
		maxUses: s.max_uses, // null = unlimited
		// Whether the link asks for a password. The password itself is kept as a hash and is never
		// sent back: whoever made the link is the one who knows it.
		hasPassword: s.password_hash != null,
		usedCount: s.used_count,
		state: shareState(s)
	};
}

export const GET: RequestHandler = (event) => {
	if (!event.locals.user) throw error(401);
	const origin = externalOrigin(event);
	const user = event.locals.user;
	return json({ items: listSharesByUser(user.id).map((s) => shape(origin, s, user)) });
};

export const POST: RequestHandler = async (event) => {
	const { request, locals } = event;
	if (!locals.user) throw error(401);
	const body = (await request.json().catch(() => null)) as {
		videoId?: unknown;
		ttl?: unknown;
		maxUses?: unknown;
		password?: unknown;
		reuse?: unknown;
	} | null;
	if (!body || typeof body !== 'object') throw error(400, 'invalid body');
	const videoId = typeof body.videoId === 'string' ? body.videoId : '';
	// The sharer must be able to see the video (the owner always can): no sharing a private channel
	// you were not granted. canSeeVideo fails closed on an unknown id, and answers the same 404 either
	// way so the route cannot be used to test which ids exist.
	if (!videoId || !canSeeVideo(locals.user, videoId)) throw error(404, 'video not found');
	if (!shareable(videoId)) throw error(400, 'this video cannot be shared');
	// STRICT, unlike the web dialog's route: a value that is present but not one of the choices is a
	// 400, never a silent default. A mangled body must not mint a link that never expires and has no
	// view limit (the same lesson as the channel mark-watched endpoint).
	let ttl: ShareTtl = '7d';
	if (body.ttl !== undefined) {
		if (!SHARE_TTLS.includes(body.ttl as ShareTtl)) throw error(400, `ttl must be one of ${SHARE_TTLS.join(', ')}`);
		ttl = body.ttl as ShareTtl;
	}
	let maxUses: number | null = null;
	if (body.maxUses !== undefined && body.maxUses !== null) {
		if (body.maxUses !== 1 && body.maxUses !== 5) throw error(400, 'maxUses must be 1, 5 or null');
		maxUses = body.maxUses;
	}
	const password = sharePasswordFrom(body.password);
	if (password === undefined) {
		throw error(400, `password must be ${SHARE_PASSWORD_MIN} to ${SHARE_PASSWORD_MAX} characters`);
	}
	if (body.reuse !== undefined && typeof body.reuse !== 'boolean') throw error(400, 'reuse must be true or false');
	const mine = (token: string) => listSharesByUser(locals.user!.id).find((s) => s.token === token);

	// "Sharing again" (share.ts reusableShare): the same person sharing the same video the same way
	// is handed the link they already have, while it has most of its life left. `reused` tells the
	// client the link was there before, so a share that is cancelled does not take it away.
	if (body.reuse === true && maxUses == null && password == null) {
		const had = reusableShare(locals.user.id, videoId, ttl);
		const row = had && mine(had.token);
		if (row) return json({ ...shape(externalOrigin(event), row, locals.user), reused: true });
	}
	const token = createShare(locals.user.id, videoId, ttl, maxUses, password ? await hashPassword(password) : null);
	const row = mine(token);
	if (!row) throw error(500, 'share was not stored');
	return json({ ...shape(externalOrigin(event), row, locals.user), reused: false }, { status: 201 });
};
