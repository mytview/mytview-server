import { fail, redirect } from '@sveltejs/kit';
import {
	getShare,
	shareLive,
	bumpShareUse,
	unlocked,
	viewerCounted,
	viewCookie,
	viewProof,
	unlockCookie,
	unlockProof,
	unlockWait,
	noteWrongPassword,
	clearWrongPasswords,
	sharePreviewArt
} from '$lib/server/share';
import { verifyPassword } from '$lib/server/auth';
import { getVideo, directPlayMap, webPrefersCompat } from '$lib/server/queries';
import { resolveTracks } from '$lib/server/subsembed';
import { hlsEnabled } from '$lib/server/hls';
import { signedHlsIndex } from '$lib/server/mediaToken';
import { externalOrigin } from '$lib/server/origin';
import type { Actions, PageServerLoad } from './$types';

// The two cookies a viewer of a link holds (share.ts). path '/' (not just /s/[token]) so they also
// reach /media, /thumb and /subs — that is how a view limit and a password are held on the stream
// itself, not only on the page. `secure: false` like the session cookie (auth.ts): a server reached
// by a plain http address would otherwise never get them back, and until 2026-12-26 that left a
// link with a view limit unable to play there.
const proofCookie = { path: '/', httpOnly: true, sameSite: 'lax', secure: false, maxAge: 60 * 60 * 24 * 90 } as const;

// The picture a link is shown with, for the preview card (the card link-unfurlers render) and for
// the page of a link that still waits for its password. og:image must be ABSOLUTE, so `ogImage` is
// built from the externally-reachable origin (reverse proxy's forwarded host, falling back to
// url.origin), the same helper every server-address emitter uses; `picture` is the same address for
// the page itself, which needs no origin. The picture is the link's own (/s/<token>/image): a
// movie's poster, an episode's show poster, a creator video's still (share.ts sharePreviewArt), and
// it is granted by the token alone, so a cookieless crawler can load it for a capped share and for
// one with a password.
function previewPicture(share: { token: string; video_id: string }, request: Request, url: URL) {
	const art = sharePreviewArt(share.video_id);
	const picture = art ? `/s/${encodeURIComponent(share.token)}/image` : null;
	return {
		picture,
		ogImage: picture ? `${externalOrigin({ request, url })}${picture}` : null,
		// A poster is tall: the card asked for is the small one, which shows it whole. The wide card
		// (for a still) would crop it to a band across the middle.
		ogTall: art?.tall ?? false
	};
}

// Public — the auth hook exempts /s/[token]. Returns a discriminated result so the page can
// show a branded "expired / limit reached" state instead of a bare error page.
export const load: PageServerLoad = async ({ params, cookies, url, request }) => {
	const share = getShare(params.token);
	if (!shareLive(share) || !share) return { state: 'gone' as const };

	// A link with a password, before the password: what the link IS (the title, where it is from and
	// the picture, on the page and in a chat app's preview card) and nothing to WATCH. No description,
	// no stream address, no captions, and no viewer is counted; the page draws the password form
	// under the picture. Until 2026-12-27 this state said nothing at all, and the owner found that
	// more than a share link is for: a home video sent to the family arrived as a blank card.
	if (!unlocked(share, cookies)) {
		const video = getVideo(share.video_id);
		if (!video) return { state: 'gone' as const };
		return {
			state: 'locked' as const,
			title: video.title,
			channel: video.channel_name, // the show of an episode, the channel of a creator video
			...previewPicture(share, request, url)
		};
	}

	// Link-unfurl bots (WhatsApp, Slack, Telegram, iMessage, Discord, …) fetch this page to build a
	// preview card. They carry no cookie and must NOT burn a view-cap use — otherwise pasting the
	// link once could consume a single-use share before the recipient ever opens it. Skip counting
	// for them (they still get the OG tags below). Not a security control: a spoofed bot UA gets no
	// viewer cookie either, so it still can't stream a capped share.
	const ua = request.headers.get('user-agent') ?? '';
	const isPreviewBot =
		/bot|crawler|spider|facebookexternalhit|whatsapp|telegram|slack|discord|twitter|linkedin|embed|preview|iframely|skype|pinterest|redditbot|vkshare|google-inspectiontool/i.test(
			ua
		);

	// Per-viewer view cap: a cookie means THIS browser already counted, so a refresh or
	// re-seek never burns a use — only a different browser does. The cookie is scoped to this
	// share's path so it can't be read elsewhere.
	const seen = viewerCounted(share, cookies);
	if (share.max_uses != null && !seen && share.used_count >= share.max_uses) {
		return { state: 'limit' as const };
	}
	if (!seen && !isPreviewBot) {
		bumpShareUse(share.token); // count every new viewer (shown in the owner's shares list)
		cookies.set(viewCookie(share.token), viewProof(share), proofCookie);
	}

	const video = getVideo(share.video_id);
	if (!video) return { state: 'gone' as const };

	const ogDescription =
		[video.channel_name, video.description?.replace(/\s+/g, ' ').trim().slice(0, 180)]
			.filter(Boolean)
			.join(' · ') || undefined;

	// The full display detail for THIS video (parity with the regular page, minus related) —
	// but never the server-side paths (video_path/info_path/mtime) or channel_id.
	const hls = hlsEnabled();
	// Subtitles for the recipient: a caption is part of the video, so a link that grants the stream
	// grants its tracks — same rule /subs already enforced (shareGrantsMedia), just never handed out
	// here until 2026-08-25. Carrying `?s=` makes each URL self-authorising for an account-less viewer.
	const tracks = await resolveTracks(share.video_id);
	return {
		state: 'ok' as const,
		token: share.token,
		subtitles: tracks.map((t, i) => ({
			lang: t.lang,
			label: t.label,
			kind: t.kind,
			url: `/subs/${encodeURIComponent(share.video_id)}/${i}?s=${encodeURIComponent(share.token)}`
		})),
		// Live-HLS fallback for the recipient (no account): a SHORT-TTL signed capability URL for
		// exactly this video — the same `?k=&exp=` mechanism native players use, so the auth hook
		// already admits it. 2h (window-aligned → valid 2–4h): enough to watch, without outliving a
		// just-expired/capped share by a whole day. (A strict share-state re-check on the /hls route
		// is deliberately deferred — the share token still gates the PAGE and the direct stream.)
		hlsUrl: hls ? signedHlsIndex(share.video_id, 2 * 3600) : null,
		// Start ON HLS for sources the web <video> would play with SILENT audio (.mkv / Dolby-family
		// audio): no MediaError ever fires for those, so fail-open can't rescue them after the fact.
		preferHls: hls && webPrefersCompat(share.video_id),
		directPlay: directPlayMap([share.video_id]).get(share.video_id) ?? false,
		...previewPicture(share, request, url),
		ogDescription,
		video: {
			id: video.id,
			title: video.title,
			channel_name: video.channel_name,
			description: video.description,
			upload_date: video.upload_date,
			timestamp: video.timestamp,
			duration: video.duration,
			view_count: video.view_count,
			like_count: video.like_count,
			width: video.width,
			height: video.height,
			fps: video.fps,
			vcodec: video.vcodec,
			acodec: video.acodec,
			tags: video.tags,
			webpage_url: video.webpage_url,
			thumb_path: video.thumb_path
		}
	};
};

export const actions: Actions = {
	// The password form of a locked link. Success leaves the unlock proof in a cookie and loads the
	// page again, which then counts the viewer like any other.
	unlock: async ({ params, request, cookies }) => {
		const share = getShare(params.token);
		if (!share || !shareLive(share)) return fail(404, { gone: true });
		const here = `/s/${encodeURIComponent(share.token)}`;
		if (share.password_hash == null) throw redirect(303, here);

		const wait = unlockWait(share.token);
		if (wait > 0) return fail(429, { waitMinutes: Math.ceil(wait / 60_000) });

		const password = String((await request.formData()).get('password') ?? '');
		if (!(await verifyPassword(password, share.password_hash))) {
			const left = noteWrongPassword(share.token);
			if (left === 0) return fail(429, { waitMinutes: Math.ceil(unlockWait(share.token) / 60_000) });
			return fail(400, { wrong: true, left });
		}
		clearWrongPasswords(share.token);
		cookies.set(unlockCookie(share.token), unlockProof(share), proofCookie);
		throw redirect(303, here);
	}
};
