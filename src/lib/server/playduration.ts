/**
 * How long a video really plays: the FILE's length, not the catalog's.
 *
 * A sidecar or an NFO states the length of what was published. The file on disk can be shorter
 * (segments cut out after the fact: a video catalogued at 5:19 whose file runs 4:31), and then
 * everything that compares a play position with "the end" goes wrong at once:
 *  · the watched threshold (watch.ts `watchedAtSeconds`) lands past the last frame, so playback can
 *    never reach it and the client only marks the video at its real end;
 *  · the position a client reports as it leaves the ended video reads as "85% through", and the
 *    rewatch rule (watch.ts) takes the flag straight back off.
 * Owner field 2026-12: short creator videos that "linger at 80 to 90%" after playing to the end,
 * mostly on the TV, whose player always reports a position on exit.
 *
 * ASKED LIVE, NEVER PERSISTED, like the subtitle and audio probes (subsembed.ts header): one
 * memoised header read per (path, mtime), no second writer for a table the scan owns, nothing to
 * invalidate. The catalog keeps the published length and lists show it; the answer here replaces it
 * wherever a DECISION is made: the detail responses (`duration`, `watchedAt`, `resumePosition`) and
 * the threshold a position write is judged against.
 *
 * Whole seconds, because `duration` has always been an integer on the wire and typed clients decode
 * it as one.
 */
import { db } from './db';
import { realDuration } from './hls';

/** The duration to judge this video's end against: the probed file's, else the catalog's (an
 *  unprobeable file, no ffprobe on the host, or a FEDERATED video: its file is the peer's to
 *  measure, and the mirrored catalog value is all this server has). */
export async function playDuration(video: {
	id: string;
	duration: number | null;
	peer_id?: string | null;
}): Promise<number | null> {
	if (video.peer_id != null) return video.duration;
	const real = await realDuration(video.id);
	return real != null ? Math.max(1, Math.round(real)) : video.duration;
}

/** The same answer for a bare id: what the watch routes pass to `saveWatch`. null for an unknown id
 *  or an unknown length (the flag then never flips implicitly, as before). */
export async function playDurationById(videoId: string): Promise<number | null> {
	const row = db().prepare('SELECT duration, peer_id FROM videos WHERE id = ?').get(videoId) as
		| { duration: number | null; peer_id: string | null }
		| undefined;
	return row ? playDuration({ id: videoId, ...row }) : null;
}
