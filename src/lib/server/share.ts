/**
 * Public per-video share links. A share grants an account-less viewer access to ONE video
 * (never the library) via an unguessable token, with an owner-chosen expiry, an optional view cap
 * and an optional password. Media is authorised per-video against the token in the auth hook, never
 * as a blanket bypass. See DESIGN.md §8.
 *
 * What a viewer's browser holds besides the link (both are cookies named after the token, both are
 * values only this server can make, see `proof`):
 *  - the VIEW proof, given when the viewer was counted: it is what lets a counted viewer of a capped
 *    link keep watching, and what stops the cap being walked around by copying the /media address;
 *  - the UNLOCK proof, given when the link's password was entered. The password is for WATCHING:
 *    without the proof there is no stream, no captions, no description and no counted viewer. What
 *    a link with a password still shows is what it IS, its title and its preview picture
 *    (/s/<token>/image), on the page and in a chat app's card (owner, 2026-12-27: saying nothing at
 *    all was more than a share link is for).
 *    The proof is made from the stored password hash, so it stops working if that ever changes.
 * Until 2026-12-26 the view cookie held the fixed value "1", which anybody could write for
 * themselves. `legacySince` keeps that value working for links made before this server knew better.
 */
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { stateDb, onStateReplaced } from './state';
import { db } from './db';
import { serverProof } from './mediaToken';

export type ShareTtl = '1h' | '24h' | '7d' | '30d' | 'never';
export const SHARE_TTLS: ShareTtl[] = ['1h', '24h', '7d', '30d', 'never'];
const TTL_MS: Record<ShareTtl, number | null> = {
	'1h': 3_600_000,
	'24h': 86_400_000,
	'7d': 7 * 86_400_000,
	'30d': 30 * 86_400_000,
	never: null
};
export const SHARE_CAPS = [1, 5, 0] as const; // 0 = unlimited (stored as NULL)

export interface ShareRow {
	token: string;
	video_id: string;
	created_by: number;
	created_at: number;
	expires_at: number | null;
	max_uses: number | null;
	used_count: number;
	/** scrypt hash of the link's password (auth.ts `hashPassword`), or null: the link alone opens it. */
	password_hash: string | null;
}

/** A link's password: any text of this length. Not an account password, so not held to those rules:
 *  it is said to someone over the phone or typed into a chat, and guesses are counted (`unlockWait`). */
export const SHARE_PASSWORD_MIN = 4;
export const SHARE_PASSWORD_MAX = 128;

/** The password a create request asks for: null = none (absent, null or empty), the text when it is
 *  usable, and `undefined` when it is present but NOT usable. The routes answer that with a 400 and
 *  never with a link: a link without the password its maker asked for is one they believe is locked. */
export function sharePasswordFrom(v: unknown): string | null | undefined {
	if (v === undefined || v === null || v === '') return null;
	if (typeof v !== 'string') return undefined;
	return v.length >= SHARE_PASSWORD_MIN && v.length <= SHARE_PASSWORD_MAX ? v : undefined;
}

// base64url charset only — hard stop against anything weird reaching a query.
const SAFE_TOKEN = /^[A-Za-z0-9_-]{16,64}$/;

/** Create a share for a video. Returns the (unguessable, 192-bit) token. `passwordHash` is what
 *  `hashPassword` made of the link's password (the routes hash, since that is async), or null. */
export function createShare(
	userId: number,
	videoId: string,
	ttl: ShareTtl,
	maxUses: number | null,
	passwordHash: string | null = null
): string {
	const token = randomBytes(24).toString('base64url');
	const now = Date.now();
	const ttlMs = TTL_MS[ttl] ?? null;
	const expires = ttlMs == null ? null : now + ttlMs;
	const cap = maxUses && maxUses > 0 ? maxUses : null;
	stateDb()
		.prepare(
			`INSERT INTO shares (token, video_id, created_by, created_at, expires_at, max_uses, used_count, password_hash)
			 VALUES (?, ?, ?, ?, ?, ?, 0, ?)`
		)
		.run(token, videoId, userId, now, expires, cap, passwordHash);
	return token;
}

/** The link to hand out again when the same person shares the same video the same way (contract
 *  §Share links "Sharing again"): their newest link for it with this expiry, no view limit and no
 *  password, that still has MORE THAN HALF its life left. So sharing a video twice in a week gives one
 *  link, not two, and nobody is handed a link that dies tomorrow. A link with a view limit or a
 *  password is never handed out twice: its views are being used up, and its password was chosen for
 *  somebody. Deciding here (not in an app) means every client shares the same way. */
export function reusableShare(userId: number, videoId: string, ttl: ShareTtl, now = Date.now()): ShareRow | null {
	const life = TTL_MS[ttl] ?? null;
	const rows = stateDb()
		.prepare(
			`SELECT * FROM shares
			  WHERE created_by = ? AND video_id = ? AND max_uses IS NULL AND password_hash IS NULL
			  ORDER BY created_at DESC`
		)
		.all(userId, videoId) as ShareRow[];
	for (const s of rows) {
		if (life == null) {
			if (s.expires_at == null) return s;
		} else if (s.expires_at != null && s.expires_at - s.created_at === life && s.expires_at - now > life / 2) {
			return s;
		}
	}
	return null;
}

/** Can a share link be made for this video at all? A link serves THIS server's own file to an
 *  account-less viewer (/s/[token] → /media, /hls). A FEDERATED video's file lives on the peer, which
 *  agreed to share it with this server's accounts, not with the public: no link. Unknown id → false.
 *  One answer for the web dialog, both create routes and the descriptor's `canShare`. */
export function shareable(videoId: string): boolean {
	const row = db().prepare('SELECT peer_id FROM videos WHERE id = ?').get(videoId) as
		| { peer_id: string | null }
		| undefined;
	return !!row && row.peer_id == null;
}

/** Where a link stands (contract §Shares): `expired` past its date, `spent` once every allowed view
 *  was counted (a NEW viewer is refused; one already counted keeps watching), else `live`. */
export function shareState(s: Pick<ShareRow, 'expires_at' | 'max_uses' | 'used_count'>, now = Date.now()): 'live' | 'expired' | 'spent' {
	if (s.expires_at != null && s.expires_at <= now) return 'expired';
	if (s.max_uses != null && s.used_count >= s.max_uses) return 'spent';
	return 'live';
}

export function getShare(token: string): ShareRow | null {
	if (!SAFE_TOKEN.test(token)) return null;
	// JOIN the creator and treat the share as gone while that account is DEACTIVATED — suspending a user
	// makes the content they exposed inert too, not just their login. Reversible: reactivating restores
	// the links (no rows destroyed). This is the single resolver behind media/thumb grants + the /s
	// viewer, so all three honour it. (Owner can't be deactivated, so owner shares are unaffected.)
	return (
		(stateDb()
			.prepare(
				`SELECT s.* FROM shares s JOIN users u ON u.id = s.created_by
				 WHERE s.token = ? AND u.deactivated_at IS NULL`
			)
			.get(token) as ShareRow) ?? null
	);
}

/** Live = exists and not past expiry. (The view cap is enforced only at viewer open, so an
 *  in-progress stream is never cut off — see the /s/[token] load.) */
export function shareLive(share: ShareRow | null, now = Date.now()): boolean {
	return !!share && (share.expires_at == null || share.expires_at > now);
}

// --- what a viewer's browser holds ------------------------------------------------------------

/** The cookie jar of a request, as far as this module needs it. */
export interface CookieJar {
	get(name: string): string | undefined;
}
export const viewCookie = (token: string) => `mv_share_${token}`;
export const unlockCookie = (token: string) => `mv_share_pw_${token}`;

/** The value of one of the two cookies for this link. The password hash is part of the unlock proof,
 *  so a proof made for one password is nothing once the link has another. */
function proof(kind: 'view' | 'unlock', s: ShareRow): string {
	return serverProof(`share-${kind}`, kind === 'unlock' ? `${s.token}:${s.password_hash ?? ''}` : s.token);
}
export const viewProof = (s: ShareRow) => proof('view', s);
export const unlockProof = (s: ShareRow) => proof('unlock', s);

function same(a: string | undefined, b: string): boolean {
	if (!a || a.length !== b.length) return false;
	return timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

// The moment this data first met a server that gives out view proofs (state.ts writes it when it
// opens the data). A link made before it may be held by a viewer whose cookie is the old fixed "1":
// that viewer was counted and must not be cut off. A link made after it never accepts that value.
// A restored backup from an older version has no such moment of its own: it gets the restore's,
// at once (not at the first look, or every link made in between would accept the old value too).
let _legacySince: number | null = null;
onStateReplaced(() => {
	_legacySince = null;
	legacySince();
});
function legacySince(): number {
	if (_legacySince != null) return _legacySince;
	const read = () =>
		(stateDb().prepare(`SELECT value FROM app_meta WHERE key = 'share_proof_since'`).get() as
			| { value: string }
			| undefined)?.value;
	let v = read();
	if (!v) {
		stateDb()
			.prepare(`INSERT OR IGNORE INTO app_meta (key, value) VALUES ('share_proof_since', ?)`)
			.run(String(Date.now()));
		v = read();
	}
	return (_legacySince = Number(v) || 0);
}

/** Was this browser already counted as a viewer of this link? */
export function viewerCounted(s: ShareRow, jar: CookieJar): boolean {
	const v = jar.get(viewCookie(s.token));
	if (same(v, viewProof(s))) return true;
	return v === '1' && s.created_at < legacySince();
}

/** May this browser see what the link shares? Always, for a link with no password. */
export function unlocked(s: ShareRow, jar: CookieJar): boolean {
	return s.password_hash == null || same(jar.get(unlockCookie(s.token)), unlockProof(s));
}

// Wrong passwords, per link, in memory: after UNLOCK_TRIES in a row nobody may try again for
// UNLOCK_WAIT_MS. Per link and not per address, because the thing protected is the password and a
// guesser can change address. The cost is that someone holding the link can make the others wait;
// they could as well have passed the link on. Forgotten on a restart, which a guesser cannot cause.
const UNLOCK_TRIES = 5;
const UNLOCK_WAIT_MS = 15 * 60_000;
const _wrong = new Map<string, { n: number; until: number }>();

/** Milliseconds before another password may be tried on this link; 0 = try now. */
export function unlockWait(token: string, now = Date.now()): number {
	const w = _wrong.get(token);
	if (!w || w.until <= now) return 0;
	return w.until - now;
}
/** Count a wrong password. Returns how many tries are left before the wait starts (0 = it started). */
export function noteWrongPassword(token: string, now = Date.now()): number {
	if (_wrong.size > 5000) for (const [k, w] of _wrong) if (w.until <= now && w.n < UNLOCK_TRIES) _wrong.delete(k);
	const w = _wrong.get(token) ?? { n: 0, until: 0 };
	if (w.until && w.until <= now) w.n = 0; // a wait that has passed starts the count again
	w.n += 1;
	w.until = w.n >= UNLOCK_TRIES ? now + UNLOCK_WAIT_MS : 0;
	_wrong.set(token, w);
	return Math.max(0, UNLOCK_TRIES - w.n);
}
export function clearWrongPasswords(token: string): void {
	_wrong.delete(token);
}

/** Does this token grant access to THIS video's media? Called by the auth hook per request: the
 *  token must exist, be live, and be scoped to exactly this id. A link with a PASSWORD also needs the
 *  unlock proof, and a CAPPED one the view proof the /s/[token] page gives a counted viewer — so
 *  neither can be walked around by copying the raw /media URL, while the counted viewer (who has
 *  the cookie) is never cut off. */
export function shareGrantsMedia(token: string, videoId: string, jar: CookieJar): boolean {
	const s = getShare(token);
	if (!s || s.video_id !== videoId || !shareLive(s) || !unlocked(s, jar)) return false;
	return s.max_uses == null || viewerCounted(s, jar);
}

/** Does this token grant access to THIS video's pictures? Unlike the stream, a picture is not the
 *  capped resource — it's already visible on the public /s/[token] page, and link-unfurl bots (no
 *  cookie) need it for the Open Graph preview image. So token + live + id-scoped is enough,
 *  regardless of the view cap. A link with a password is the exception: its pictures say what the
 *  video is, so they need the unlock proof like everything else (and its preview card has none). */
export function shareGrantsThumb(token: string, videoId: string, jar: CookieJar): boolean {
	const s = getShare(token);
	return !!s && s.video_id === videoId && shareLive(s) && unlocked(s, jar);
}

/** The picture that stands for a shared video where a link is shown: a chat's preview card, the
 *  share sheet (owner 2026-12-26). A MOVIE is its poster; an EPISODE is its show's poster; a creator
 *  video is its own still, which is the only art it has. `tall` says which shape came out, so the
 *  page can ask for the right kind of card. Falls back to the still when the poster is missing. */
export function sharePreviewArt(videoId: string): { rel: string; tall: boolean } | null {
	const r = db()
		.prepare(
			`SELECT v.thumb_path AS thumb, v.poster_path AS poster, c.kind AS kind, c.poster_path AS show_poster
			   FROM videos v JOIN channels c ON c.id = v.channel_id
			  WHERE v.id = ? AND v.peer_id IS NULL`
		)
		.get(videoId) as
		| { thumb: string | null; poster: string | null; kind: string | null; show_poster: string | null }
		| undefined;
	if (!r) return null;
	const poster = r.kind === 'movies' ? r.poster : r.kind === 'series' ? r.show_poster : null;
	if (poster) return { rel: poster, tall: true };
	return r.thumb ? { rel: r.thumb, tall: false } : null;
}

/** Count one new viewer (called once per browser, cookie-gated in the load). */
export function bumpShareUse(token: string): void {
	if (!SAFE_TOKEN.test(token)) return;
	stateDb().prepare('UPDATE shares SET used_count = used_count + 1 WHERE token = ?').run(token);
}

/** Revoke — owner-scoped (can't delete someone else's share). */
export function revokeShare(token: string, userId: number): boolean {
	return (
		stateDb()
			.prepare('DELETE FROM shares WHERE token = ? AND created_by = ?')
			.run(token, userId).changes > 0
	);
}

export interface ShareListRow extends ShareRow {
	video_title: string | null;
	/** The video's card art path, or null (no art, or the video left the library). */
	thumb_path: string | null;
}
/** The caller's shares, newest first, with the video title (joined via the ATTACHed state db). */
export function listSharesByUser(userId: number): ShareListRow[] {
	return db()
		.prepare(
			`SELECT s.token, s.video_id, s.created_by, s.created_at, s.expires_at, s.max_uses,
			        s.used_count, s.password_hash, v.title AS video_title, v.thumb_path AS thumb_path
			   FROM state.shares s
			   LEFT JOIN videos v ON v.id = s.video_id
			  WHERE s.created_by = ?
			  ORDER BY s.created_at DESC`
		)
		.all(userId) as ShareListRow[];
}

/** Drop expired shares on scan. (Capped-out shares stay inert — denied at open, revocable by
 *  the owner — so a still-watching viewer of a 1-use link isn't cut off mid-stream.) */
export function gcShares(): void {
	stateDb()
		.prepare('DELETE FROM shares WHERE expires_at IS NOT NULL AND expires_at <= ?')
		.run(Date.now());
}
