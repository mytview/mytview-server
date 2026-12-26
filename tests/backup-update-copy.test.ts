/**
 * The copy the server keeps by itself before another version first opens the data (state.ts
 * copyBeforeUpdate, statecopies.ts). "Another start" is a fresh module graph on the same folders.
 */
import { describe, it, expect, vi, afterAll } from 'vitest';
import Database from 'better-sqlite3';
import { tempEnv } from './helpers';

const env = tempEnv();
afterAll(() => env.cleanup());

/** Start the server's state again on the same data folder, as a restart does. */
async function start() {
	vi.resetModules();
	const state = await import('../src/lib/server/state');
	const copies = await import('../src/lib/server/statecopies');
	const { SERVER_VERSION } = await import('../src/lib/server/config');
	state.stateDb();
	return { ...state, ...copies, SERVER_VERSION };
}
const pause = () => new Promise((r) => setTimeout(r, 5)); // copies are named to the millisecond

describe('the copy kept before another version first starts', () => {
	it('is not made for a server with no account, nor on an ordinary restart', async () => {
		const first = await start();
		expect(first.listCopies()).toEqual([]);
		expect(first.appMetaGet('server_version')).toBe(first.SERVER_VERSION);
		const auth = await import('../src/lib/server/auth');
		await auth.createUser('owner', 'password-1');
		const again = await start();
		expect(again.listCopies()).toEqual([]);
	});

	it('holds the data as the version before left it', async () => {
		const before = await start();
		before.stateDb().prepare(`UPDATE app_meta SET value = '0.0.1' WHERE key = 'server_version'`).run();
		before.appMetaSet('theme', 'black');

		const after = await start();
		const copies = after.listCopies();
		expect(copies.length).toBe(1);
		expect(copies[0]).toMatchObject({ kind: 'update', version: after.SERVER_VERSION });
		expect(copies[0].at).toBeGreaterThan(Date.now() - 60_000);
		const d = new Database(copies[0].file, { readonly: true });
		expect(d.pragma('journal_mode', { simple: true })).toBe('delete'); // one file, nothing beside it
		expect((d.prepare('SELECT username FROM users').get() as { username: string }).username).toBe('owner');
		expect((d.prepare(`SELECT value FROM app_meta WHERE key = 'server_version'`).get() as { value: string }).value).toBe('0.0.1');
		expect((d.prepare(`SELECT value FROM app_meta WHERE key = 'theme'`).get() as { value: string }).value).toBe('black');
		d.close();
		// The live data now says which version opened it, so the next start keeps nothing.
		expect(after.appMetaGet('server_version')).toBe(after.SERVER_VERSION);
		expect((await start()).listCopies().length).toBe(1);
	});

	it('covers data from before versions were written down, which is the update that brings this in', async () => {
		const before = await start();
		before.appMetaSet('server_version', null);
		await pause();
		const after = await start();
		expect(after.listCopies().length).toBe(2);
		expect(after.findCopy(after.listCopies()[0].name)?.kind).toBe('update');
		expect(after.findCopy('../state.db')).toBeNull(); // a name is matched against the list, never used as a path
	});

	it('keeps the last few and lets the oldest go', async () => {
		let last = await start();
		for (const version of ['0.1.0', '0.2.0', '0.3.0', '0.4.0']) {
			last.stateDb().prepare(`UPDATE app_meta SET value = ? WHERE key = 'server_version'`).run(version);
			await pause();
			last = await start();
		}
		const copies = last.listCopies();
		expect(copies.length).toBe(last.KEPT_PER_KIND);
		// Newest first, and the newest is the data as 0.4.0 left it.
		const d = new Database(copies[0].file, { readonly: true });
		expect((d.prepare(`SELECT value FROM app_meta WHERE key = 'server_version'`).get() as { value: string }).value).toBe('0.4.0');
		d.close();
	});
});
