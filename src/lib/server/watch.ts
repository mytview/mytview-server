/** Per-user watch state (resume position + watched flag), in the durable state.db. */
import { stateDb } from './state';
import { db } from './db';

export interface Watch {
	position: number;
	watched: boolean;
}

export function getWatch(userId: number, videoId: string): Watch {
	const row = stateDb()
		.prepare('SELECT position, watched FROM watch_state WHERE user_id = ? AND video_id = ?')
		.get(userId, videoId) as { position: number; watched: number } | undefined;
	return row ? { position: row.position, watched: !!row.watched } : { position: 0, watched: false };
}

const tails = new Map<string, Promise<void>>();
/** Run `job` once every earlier job for the same key has finished. The watch routes wrap a whole
 *  write in it (keyed by viewer + video): one write may wait on a file probe while the next does
 *  not, and a client's "position, then watched" pair must still land in the order it arrived. */
export function inOrder<T>(key: string, job: () => Promise<T>): Promise<T> {
	const run = (tails.get(key) ?? Promise.resolve()).then(job);
	const tail = run.then(
		() => {},
		() => {}
	);
	tails.set(key, tail);
	void tail.then(() => {
		if (tails.get(key) === tail) tails.delete(key);
	});
	return run;
}

/** What a write changes: only the fields it names. */
export interface WatchPatch {
	position?: number;
	watched?: boolean;
}

/**
 * What a client's write says, read from the request body; null when it says nothing. Both watch
 * routes read their body here.
 *
 * A BARE `{position: 0}` SAYS NOTHING. It is what a player's clock reads before the video has
 * started, and a client that reports its clock on closing sends it then: the Apple apps up to 1.4 do,
 * and the web page did until 0.4.18. Storing it wiped the place the viewer had, for having opened a
 * film and closed it again before the first picture. Ignoring it here corrects every app already
 * installed. Going back to the start still works: one second of playback reports a real position, and
 * `{watched: false, position: 0}` clears a resume point on purpose. (The Plex import calls
 * `saveWatch` itself: a 0 from there would be a statement.)
 */
export function readPatch(body: unknown): WatchPatch | null {
	const b = (body ?? {}) as { position?: unknown; watched?: unknown };
	const patch: WatchPatch = {};
	if (typeof b.watched === 'boolean') patch.watched = b.watched;
	if (typeof b.position === 'number' && Number.isFinite(b.position)) {
		const position = Math.max(0, b.position);
		if (position > 0 || patch.watched !== undefined) patch.position = position;
	}
	return patch.position === undefined && patch.watched === undefined ? null : patch;
}

/** Does this write let the POSITION decide the watched flag (the rewatch rule below)? True for a
 *  real mid-video position that says nothing about the flag. The watch routes ask first, so only
 *  those writes pay for the file's real length (playduration.ts). */
export function positionDecides(patch: WatchPatch): boolean {
	return patch.watched === undefined && patch.position !== undefined && patch.position > 5;
}

/**
 * @param duration the length to judge the position against. The watch routes pass the FILE's real
 *   one (playduration.ts): a catalog length longer than the file puts the threshold past the last
 *   frame, and the position reported at the real end would un-watch the video it just finished.
 *   Omitted = the catalog's (bulk callers such as the Plex import, which never probe files);
 *   null = unknown, the flag never flips implicitly.
 */
export function saveWatch(
	userId: number,
	videoId: string,
	patch: WatchPatch,
	duration?: number | null
): void {
	const cur = getWatch(userId, videoId);
	let watched = patch.watched ?? cur.watched;
	// REWATCH RULE (owner decision 2026-08-18, ⇔ Plex): when a client reports a real mid-video
	// position and says nothing about the flag, the flag FOLLOWS the position across the watched
	// threshold — in both directions:
	//  · a WATCHED video played again past the 5s floor but short of the threshold flips back to
	//    in-progress and KEEPS the offset, so the next open resumes there. (Before this, the
	//    watched rule below zeroed every rewatch write and replay always started at 0.)
	//  · an UNWATCHED video reported at/past the threshold becomes watched — the same curve the
	//    clients mark by, applied server-side, which also re-marks a rewatch that runs to the end
	//    (the client's own auto-mark skips items it loaded as already-watched).
	// Unknown duration → no threshold → the flag never flips implicitly.
	if (positionDecides(patch)) {
		if (duration === undefined) {
			const row = db().prepare('SELECT duration FROM videos WHERE id = ?').get(videoId) as
				| { duration: number | null }
				| undefined;
			duration = row?.duration;
		}
		const end = watchedAtSeconds(duration);
		if (end !== null) watched = patch.position! >= end ? true : false;
	}
	// Server rule: a watched video has no resume point — force position to 0 so no client leaves a
	// stale offset behind (and none needs to send position:0 itself).
	const position = watched ? 0 : (patch.position ?? cur.position);
	stateDb()
		.prepare(
			`INSERT INTO watch_state (user_id, video_id, position, watched, updated_at)
			 VALUES (?, ?, ?, ?, ?)
			 ON CONFLICT(user_id, video_id) DO UPDATE SET
			   position = excluded.position, watched = excluded.watched, updated_at = excluded.updated_at`
		)
		.run(userId, videoId, position, watched ? 1 : 0, Date.now());
}

/** Mark every video in a channel/series watched (or unwatched) for this user — e.g. a new account that
 *  has already seen a show and wants it out of their unwatched feed/badge. Reads the channel's ids from
 *  the index db, then bulk-upserts state.watch_state in one transaction. Watched rows get position 0
 *  (same rule as saveWatch). Returns how many videos were affected. */
export function setChannelWatched(userId: number, channelId: string, watched: boolean): number {
	const ids = db().prepare('SELECT id FROM videos WHERE channel_id = ?').all(channelId) as {
		id: string;
	}[];
	const now = Date.now();
	const w = watched ? 1 : 0;
	const stmt = stateDb().prepare(
		`INSERT INTO watch_state (user_id, video_id, position, watched, updated_at)
		 VALUES (?, ?, 0, ?, ?)
		 ON CONFLICT(user_id, video_id) DO UPDATE SET
		   position = 0, watched = excluded.watched, updated_at = excluded.updated_at`
	);
	const tx = stateDb().transaction((rows: { id: string }[]) => {
		for (const r of rows) stmt.run(userId, r.id, w, now);
	});
	tx(ids);
	return ids.length;
}

/** Watched video ids for a user, as a Set (used to hide/badge in the feed). */
export function watchedIds(userId: number): Set<string> {
	const rows = stateDb()
		.prepare('SELECT video_id FROM watch_state WHERE user_id = ? AND watched = 1')
		.all(userId) as { video_id: string }[];
	return new Set(rows.map((r) => r.video_id));
}

/** When (in seconds) a video counts as "watched": the last 10% of its length, but never more than 60s
 *  before the end — so a 2h film isn't marked watched 12 min early while a 30s clip still needs ~90%.
 *  ONE server-owned curve every client shares (replaces web's flat 90% and native's last-15s). Returns
 *  null when the duration is unknown → the client marks watched at end-of-item instead. */
export function watchedAtSeconds(duration: number | null | undefined): number | null {
	if (!duration || duration <= 0) return null;
	return Math.max(0, duration - Math.min(duration * 0.1, 60));
}

/** Where to resume to when opening a video, or null to start from the beginning. Server-owned so every
 *  client applies the same gate: not if already watched, not within the first 5s, and not once you're
 *  past the "watched" threshold — the last of which is how native used to wrongly "resume" 1s from the
 *  end. */
export function resumePosition(watch: Watch, duration: number | null | undefined): number | null {
	if (watch.watched || watch.position <= 5) return null;
	const end = watchedAtSeconds(duration);
	if (end !== null && watch.position >= end) return null;
	return watch.position;
}
