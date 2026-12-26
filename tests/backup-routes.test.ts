/**
 * The pages and endpoints around a backup: who may reach each, and what the two restore forms do
 * with what the person typed. The module itself is covered by backup.test.ts; this drives the
 * route handlers the way fed-sync.test.ts drives the federation ones.
 */
import { describe, it, expect, vi, afterAll } from 'vitest';
import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { tempEnv } from './helpers';

// PHASE 1: a server inside MytView Desktop makes a backup, and an ordinary server makes another.
const env1 = tempEnv();
process.env.MYTVIEW_DESKTOP = '1';
const fromDesktop = await (async () => {
	const auth = await import('../src/lib/server/auth');
	const { addLibrary } = await import('../src/lib/server/libraries');
	const { writeBackup } = await import('../src/lib/server/backup');
	await auth.createUser('local', 'nobody-knows-this-one');
	await auth.createUser('kid', 'kid-password');
	addLibrary('Films', 'Movies', 'movies', false);
	// Enough rows that the file is larger than one part of an upload, as a real one is.
	const { stateDb } = await import('../src/lib/server/state');
	const seen = stateDb().prepare('INSERT INTO videos_seen (video_id, first_seen_at) VALUES (?, ?)');
	stateDb().transaction(() => {
		for (let i = 0; i < 12_000; i++) seen.run(`video-with-a-long-enough-id-${i}`, i);
	})();
	return fs.readFileSync((await writeBackup()).file);
})();
// The same backup as an ordinary server would have written it.
const fromServer = (() => {
	const file = path.join(env1.base, 'from-server.db');
	fs.writeFileSync(file, fromDesktop);
	const d = new Database(file);
	d.prepare(`UPDATE backup_info SET value = 'server' WHERE key = 'origin'`).run();
	d.prepare(`UPDATE backup_info SET value = 'person' WHERE key = 'owner'`).run();
	d.prepare(`UPDATE users SET username = 'ann' WHERE username = 'local'`).run();
	d.close();
	return fs.readFileSync(file);
})();

// PHASE 2: the server the pages run on.
const env2 = tempEnv();
delete process.env.MYTVIEW_DESKTOP;
vi.resetModules();

const auth = await import('../src/lib/server/auth');
const { stateDb } = await import('../src/lib/server/state');
const { listLibraries } = await import('../src/lib/server/libraries');
const { listCopies } = await import('../src/lib/server/statecopies');
const uploadRoute = await import('../src/routes/restore/upload/+server');
const restorePage = await import('../src/routes/restore/+page.server');
const backupPage = await import('../src/routes/admin/backup/+page.server');
const downloadRoute = await import('../src/routes/admin/backup/download/+server');

afterAll(async () => {
	// Every restore starts a re-read of the library behind it: let the last one end before the
	// folders go.
	const { scanStatus } = await import('../src/lib/server/indexer');
	while (scanStatus().scanning) await new Promise((r) => setTimeout(r, 10));
	env1.cleanup();
	env2.cleanup();
});

type Locals = { user: { id: number; username: string } | null };

/** Send a file the way BackupUpload.svelte does. Returns the last answer and the upload's id. */
async function upload(bytes: Buffer, locals: Locals) {
	const started = await uploadRoute.POST({
		request: new Request('http://s/restore/upload', { method: 'POST', body: JSON.stringify({ size: bytes.length }) }),
		locals
	} as never);
	const begin = (await started.json()) as { id: string; part: number; error?: string };
	if (!started.ok) return { status: started.status, id: '', answer: begin as never };
	let sent = 0;
	let answer: { received?: number; summary?: { owner: string } | null; error?: string } = {};
	let status = 200;
	while (sent < bytes.length) {
		const part = bytes.subarray(sent, sent + begin.part);
		const res = await uploadRoute.PUT({
			request: new Request('http://s/restore/upload', { method: 'PUT', body: new Uint8Array(part) }),
			url: new URL(`http://s/restore/upload?id=${begin.id}&offset=${sent}`),
			locals
		} as never);
		status = res.status;
		answer = await res.json();
		if (!res.ok) break;
		sent = answer.received!;
	}
	return { status, id: begin.id, answer, parts: Math.ceil(bytes.length / begin.part) };
}

function form(fields: Record<string, string>): Request {
	const body = new FormData();
	for (const [k, v] of Object.entries(fields)) body.set(k, v);
	return new Request('http://s/x', { method: 'POST', body, headers: { 'user-agent': 'a test' } });
}

/** What an action did: the `fail` it returned, or the redirect it threw. */
async function act(run: () => unknown): Promise<{ status: number; error?: string; location?: string }> {
	try {
		const out = (await run()) as { status: number; data?: { error?: string } };
		return { status: out.status, error: out.data?.error };
	} catch (e) {
		const thrown = e as { status?: number; location?: string; body?: { message?: string } };
		if (typeof thrown.status !== 'number') throw e;
		return { status: thrown.status, location: thrown.location, error: thrown.body?.message };
	}
}

const cookieJar = () => {
	const set = new Map<string, string>();
	return { set: (name: string, value: string) => void set.set(name, value), get: (name: string) => set.get(name), jar: set };
};

describe('the first screen: a server with no account', () => {
	it('shows the page, and takes a file in parts from anybody', async () => {
		expect(restorePage.load({ locals: { user: null } } as never)).toEqual({});
		const sent = await upload(fromDesktop, { user: null });
		expect(sent.status).toBe(200);
		expect(sent.parts).toBeGreaterThan(1); // really in parts: the file is larger than one
		expect(sent.answer.summary?.owner).toBe('local');
	});

	it('says in a sentence why a file is turned down', async () => {
		const sent = await upload(Buffer.from('a video file, perhaps. '.repeat(500)), { user: null });
		expect(sent.status).toBe(400);
		expect(sent.answer.error).toMatch(/not a MytView backup/);
	});

	it('asks for the owner\'s name and password when the backup comes from MytView Desktop', async () => {
		const { id } = await upload(fromDesktop, { user: null });
		const cookies = cookieJar();
		const go = (fields: Record<string, string>) =>
			act(() => restorePage.actions.default({ request: form({ upload: id, ...fields }), cookies } as never));
		expect(await go({})).toMatchObject({ status: 400, error: expect.stringMatching(/name the owner/) });
		expect(await go({ username: 'fab' })).toMatchObject({ status: 400, error: expect.stringMatching(/password the owner/) });
		expect(await go({ username: 'fab', password: '123' })).toMatchObject({ status: 400, error: expect.stringMatching(/at least 6/) });
		expect(await go({ username: 'f', password: 'long-enough' })).toMatchObject({ status: 400 });
		expect(auth.userCount()).toBe(0);
		expect(await act(() => restorePage.actions.default({ request: form({ upload: 'nope', username: 'fab', password: 'long-enough' }), cookies } as never)))
			.toMatchObject({ status: 400, error: expect.stringMatching(/Choose the backup file again/) });
	});

	it('restores, signs the person in as the owner and sends them to the Backup page', async () => {
		const { id } = await upload(fromDesktop, { user: null });
		const cookies = cookieJar();
		const done = await act(() =>
			restorePage.actions.default({ request: form({ upload: id, username: 'fab', password: 'my-own-password' }), cookies } as never)
		);
		// A new server has no list of these libraries' videos: the page is told every file is read.
		expect(done).toMatchObject({ status: 303, location: '/admin/backup?restored=1&read=all' });
		expect(auth.userForSession(cookies.get(auth.SESSION_COOKIE))).toEqual({ id: 1, username: 'fab' });
		expect(await auth.verifyPassword('my-own-password', auth.findUser('fab')!.password_hash)).toBe(true);
		expect(listLibraries().map((l) => l.name)).toEqual(['Films']);
		// The uploaded file is not left lying about.
		expect(fs.readdirSync(path.join(env2.dataDir, 'backup-work')).filter((f) => f.startsWith('upload-'))).toEqual([]);
	});
});

describe('once the server has an account', () => {
	const owner: Locals = { user: { id: 1, username: 'fab' } };
	const kid: Locals = { user: { id: 2, username: 'kid' } };
	const nobody: Locals = { user: null };

	it('the first-screen page is gone, and its form does nothing', async () => {
		expect(await act(() => restorePage.load({ locals: nobody } as never))).toMatchObject({ status: 303, location: '/' });
		expect(await act(() => restorePage.load({ locals: owner } as never))).toMatchObject({ status: 303, location: '/admin/backup' });
		expect(await act(() => restorePage.actions.default({ request: form({ upload: 'x' }), cookies: cookieJar() } as never)))
			.toMatchObject({ status: 403 });
	});

	it('only the owner may send a file, see the page, download or restore', async () => {
		for (const locals of [nobody, kid]) {
			expect(await act(() => upload(fromServer, locals))).toMatchObject({ status: 404 });
			expect(await act(() => backupPage.load({ locals, url: new URL('http://s/admin/backup') } as never))).toMatchObject({ status: 404 });
			expect(await act(() => downloadRoute.GET({ locals, url: new URL('http://s/admin/backup/download') } as never))).toMatchObject({ status: 404 });
			expect(await act(() => backupPage.actions.restore({ locals, request: form({ copy: 'x' }) } as never))).toMatchObject({ status: 403 });
		}
		expect((await upload(fromServer, owner)).status).toBe(200);
	});

	it('the owner downloads a backup that restores, and nothing is left in the work folder', async () => {
		const res = await downloadRoute.GET({ locals: owner, url: new URL('http://s/admin/backup/download') } as never);
		expect(res.headers.get('content-disposition')).toMatch(/^attachment; filename="mytview-backup-\d{4}-\d{2}-\d{2}\.db"$/);
		expect(res.headers.get('cache-control')).toBe('no-store');
		const bytes = Buffer.from(await res.arrayBuffer());
		expect(bytes.length).toBe(Number(res.headers.get('content-length')));
		expect(bytes.subarray(0, 15).toString()).toBe('SQLite format 3');
		await new Promise((r) => setTimeout(r, 50));
		expect(fs.readdirSync(path.join(env2.dataDir, 'backup-work')).filter((f) => f.startsWith('download-'))).toEqual([]);
		expect((await upload(bytes, owner)).answer.summary?.owner).toBe('fab');
	});

	it('the owner restores an uploaded backup over what is there and stays signed in as themselves', async () => {
		const token = auth.createSession(1, 'the browser');
		const { id } = await upload(fromServer, owner);
		const done = await act(() => backupPage.actions.restore({ locals: owner, request: form({ upload: id }) } as never));
		expect(done).toMatchObject({ status: 303, location: '/admin/backup?restored=1' });
		// The backup's owner is called ann. Here the owner is fab, and still is.
		expect((stateDb().prepare('SELECT username FROM users ORDER BY id').all() as { username: string }[]).map((u) => u.username)).toEqual(['fab', 'kid']);
		expect(auth.userForSession(token)?.username).toBe('fab');

		const page = backupPage.load({ locals: owner, url: new URL('http://s/admin/backup?restored=1') } as never) as {
			restored: boolean;
			copies: { name: string; kind: string }[];
			missing: { name: string }[];
			accounts: number;
		};
		expect(page.restored).toBe(true);
		expect(page.accounts).toBe(2);
		expect(page.copies.map((c) => c.kind)).toEqual(['restore']);
		// The library's folder is not in this server's media folder, and the page says which.
		expect(page.missing.map((l) => l.name)).toEqual(['Films']);
	});

	it('the owner restores and downloads a copy the server kept, by its name in the list only', async () => {
		const [copy] = listCopies();
		const got = await downloadRoute.GET({
			locals: owner,
			url: new URL(`http://s/admin/backup/download?copy=${encodeURIComponent(copy.name)}`)
		} as never);
		expect(got.headers.get('content-disposition')).toBe(`attachment; filename="mytview-${copy.name}"`);
		expect(Buffer.from(await got.arrayBuffer()).length).toBe(copy.bytes);
		expect(fs.existsSync(copy.file)).toBe(true); // a kept copy is sent, not removed

		for (const name of ['../state.db', 'state.db', '/etc/passwd', 'before-restore-nope.db']) {
			expect(await act(() => downloadRoute.GET({ locals: owner, url: new URL(`http://s/d?copy=${encodeURIComponent(name)}`) } as never)))
				.toMatchObject({ status: 404 });
			expect(await act(() => backupPage.actions.restore({ locals: owner, request: form({ copy: name }) } as never)))
				.toMatchObject({ status: 400, error: expect.stringMatching(/no longer kept/) });
		}
		expect(await act(() => backupPage.actions.restore({ locals: owner, request: form({ copy: copy.name }) } as never)))
			.toMatchObject({ status: 303, location: '/admin/backup?restored=1' });
	});
});
