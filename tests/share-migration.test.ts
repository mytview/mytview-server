/**
 * Data from before a link could have a password (server 0.4.14 and older) opened by this server:
 * the links that were there keep working exactly as they did, and a viewer who was counted on one
 * of them, whose browser holds the old fixed cookie value, is not cut off. A link made from here on
 * does not accept that value (share.ts `legacySince`, state.ts where the moment is written).
 */
import { describe, it, expect, afterAll, vi } from 'vitest';
import { tempEnv } from './helpers';

const env = tempEnv();
afterAll(() => env.cleanup());

/** A start of the server on the same data folder: fresh modules, a new connection. */
async function start() {
	vi.resetModules();
	const state = await import('../src/lib/server/state');
	const share = await import('../src/lib/server/share');
	const auth = await import('../src/lib/server/auth');
	state.stateDb();
	return { ...state, ...share, ...auth };
}
const holding = (name: string, value: string) => ({ get: (n: string) => (n === name ? value : undefined) });

describe('share links from before this version', () => {
	it('gain the column, keep their rows, and keep their counted viewers', async () => {
		// The data as 0.4.14 left it: links with a view limit and no password column at all.
		const old = await start();
		const owner = (await old.createUser('owner', 'pw123456')).id;
		const plain = old.createShare(owner, 'vid1', '7d', null);
		const capped = old.createShare(owner, 'vid1', 'never', 1);
		const d = old.stateDb();
		d.prepare('UPDATE shares SET used_count = 1 WHERE token = ?').run(capped);
		d.exec('ALTER TABLE shares DROP COLUMN password_hash');
		d.exec(`DELETE FROM app_meta WHERE key = 'share_proof_since'`);
		const cols = () => (d.prepare('PRAGMA table_info(shares)').all() as { name: string }[]).map((c) => c.name);
		expect(cols()).not.toContain('password_hash');
		await new Promise((r) => setTimeout(r, 5)); // the upgrade happens after the links were made

		const now = await start();
		expect(cols()).toContain('password_hash');
		expect(now.getShare(plain)).toMatchObject({ video_id: 'vid1', max_uses: null, password_hash: null });
		expect(now.getShare(capped)).toMatchObject({ max_uses: 1, used_count: 1, password_hash: null });
		const since = Number(now.appMetaGet('share_proof_since'));
		expect(since).toBeGreaterThan(now.getShare(capped)!.created_at);

		// A link with no password opens as before, with no cookie at all.
		expect(now.shareGrantsMedia(plain, 'vid1', { get: () => undefined })).toBe(true);
		// The viewer counted before the upgrade holds "1": still watching.
		expect(now.shareGrantsMedia(capped, 'vid1', holding(now.viewCookie(capped), '1'))).toBe(true);
		expect(now.shareGrantsMedia(capped, 'vid1', { get: () => undefined })).toBe(false);

		// A link made by this version: that value is nothing, the server's own is everything.
		const fresh = now.createShare(owner, 'vid1', 'never', 1);
		expect(now.shareGrantsMedia(fresh, 'vid1', holding(now.viewCookie(fresh), '1'))).toBe(false);
		expect(
			now.shareGrantsMedia(fresh, 'vid1', holding(now.viewCookie(fresh), now.viewProof(now.getShare(fresh)!)))
		).toBe(true);

		// Another start changes nothing: the moment is written once.
		const later = await start();
		expect(Number(later.appMetaGet('share_proof_since'))).toBe(since);
	});
});
