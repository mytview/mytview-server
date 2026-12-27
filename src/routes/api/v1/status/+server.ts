import { error, json } from '@sveltejs/kit';
import { publicProgress, scanStatus } from '$lib/server/indexer';
import { isOwner } from '$lib/server/visibility';
import { libraryCounts } from '$lib/server/queries';
import { hlsEnabled, hlsStatus } from '$lib/server/hls';
import { BUILD_SHA, SERVER_VERSION } from '$lib/server/config';
import type { RequestHandler } from './$types';

// Server-owned library/scan state for native clients: lets them tell "still indexing" from "empty"
// on first run (everScanned/scanning) and show library totals — counts are visibility-filtered, so
// private channels never leak. Mirrors /api/status; kept on /api/v1 so bearer clients don't need a cookie.
export const GET: RequestHandler = ({ locals }) => {
	if (!locals.user) throw error(401);
	const s = scanStatus();
	const { videos, channels } = libraryCounts(locals.user);
	const h = hlsStatus();
	return json({
		// Live-transcode capacity (contract §status, additive 0.4.8): an offline download of an HLS
		// rendition IS a transcode session, so a client sizes its download queue from
		// `downloadSlots` — the cap minus one session the server keeps for someone watching live —
		// instead of guessing and eating 503s. `active` = encoders running right now.
		hls: h.enabled
			? {
					maxSessions: h.maxEncoders,
					active: h.encoding,
					downloadSlots: Math.max(1, h.maxEncoders - 1),
					// Stream-copy pool (a remux, no encoder): a download the descriptor marks `hlsCopy`
					// counts here, not against the encoder slots — a batch of H.264 MKVs remuxes in parallel.
					maxCopies: h.maxCopies,
					copying: h.copying,
					copySlots: Math.max(1, h.maxCopies - 1)
				}
			: null,
		scanning: s.scanning,
		everScanned: s.everScanned,
		error: s.error,
		// Live scan progress ({library, videos, indexed} | null) — feedback while indexing runs, so
		// first boot / a just-added library reads as "working on it", never as broken-empty.
		// The OWNER also gets `libraries` (contract §status): every library of the scan and how far
		// along each is. It names libraries an account may have no access to, so nobody else does.
		progress: isOwner(locals.user) ? s.progress : publicProgress(s.progress),
		// Completed-scan counter (bumps only when a scan CHANGED the index): clients re-fetch their
		// cached lists/nav when it moves — catches even scans faster than their poll interval.
		seq: s.seq,
		videos,
		channels,
		transcoding: 0, // always 0 since the background whole-file transcoder was removed; kept for client shape-compat
		// Version negotiation, additive-only: clients feature-gate on `capabilities` membership (and can
		// show serverVersion in diagnostics) instead of probing endpoints and guessing from 404s. New
		// server features append a name here; nothing is ever removed once shipped.
		serverVersion: SERVER_VERSION,
		serverBuild: BUILD_SHA, // short commit of the running build; null on a dev run
		// `sharelinks` (added 2026-12-22) = the /api/v1/shares endpoints exist: a native client can create, list
		// and revoke share links. (`shares`, older, only ever meant the server has the web feature.)
		// `sharepassword` (added 2026-12-26) = a link can be given a password and `reuse` is understood.
		// A client offers the password ONLY when this is here: an older server would ignore the field
		// and hand back a link its maker believes is locked.
		capabilities: ['libraries', 'series', 'movies', 'sessions', 'prefs', 'shares', 'federation', 'sharelinks', 'sharepassword', 'credits', ...(hlsEnabled() ? ['hls'] : [])]
	});
};
