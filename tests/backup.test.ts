/**
 * Backup and restore (lib/server/backup.ts), with the two-server recipe of fed-sync.test.ts.
 *
 * PHASE 1 is a server that says it runs inside MytView Desktop: an owner called `local`, a second
 * account, libraries, watch state, a private channel, a setting, a device signed in. It makes a
 * backup. PHASE 2 is another server, with no account and its own media folder holding the same
 * videos: it restores that backup the way the first screen does, then (now a server in use)
 * restores in place, the way its owner would on the Backup page.
 */
import { describe, it, expect, vi, afterAll } from 'vitest';
import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { tempEnv, writeChannelVideo, writeMovie } from './helpers';

const HEAT = '<movie><title>Heat</title><year>1995</year><uniqueid type="tmdb">949</uniqueid></movie>';

function writeMedia(mediaRoot: string): void {
	writeChannelVideo(mediaRoot, 'Chans/alpha', 'vid-a1');
	writeChannelVideo(mediaRoot, 'Chans/alpha', 'vid-a2');
	writeChannelVideo(mediaRoot, 'Chans/beta', 'vid-b1');
	writeMovie(mediaRoot, 'Movies', 'Heat (1995)', { nfo: HEAT });
}

// ---------------------------------------------------------------------------------------------
// PHASE 1: the server the backup comes from.
// ---------------------------------------------------------------------------------------------
const env1 = tempEnv();
process.env.MYTVIEW_DESKTOP = '1';

const made = await (async () => {
	const { scan } = await import('../src/lib/server/indexer');
	const { addLibrary } = await import('../src/lib/server/libraries');
	const auth = await import('../src/lib/server/auth');
	const { saveWatch } = await import('../src/lib/server/watch');
	const { setChannelPrivate } = await import('../src/lib/server/visibility');
	const { setServerTheme } = await import('../src/lib/server/appearance');
	const { appMetaGet, stateDb } = await import('../src/lib/server/state');
	const { serverId } = await import('../src/lib/server/federation');
	const { writeBackup } = await import('../src/lib/server/backup');
	const { db } = await import('../src/lib/server/db');

	writeMedia(env1.mediaRoot);
	const owner = await auth.createUser('local', 'made-by-the-app-nobody-knows-it');
	const kid = await auth.createUser('kid', 'kid-password');
	addLibrary('Channels', 'Chans', 'channels', false);
	addLibrary('Films', 'Movies', 'movies', false);
	await scan();
	const heat = (db().prepare(`SELECT id FROM videos WHERE title = 'Heat'`).get() as { id: string }).id;
	saveWatch(owner.id, 'vid-a1', { watched: true });
	saveWatch(kid.id, 'vid-a2', { position: 42 });
	saveWatch(kid.id, heat, { watched: true });
	setChannelPrivate('beta', true);
	setServerTheme('black');
	const kidToken = auth.createSession(kid.id, 'the TV');
	const pending = auth.createDeviceCode(); // lives a quarter of an hour: not something to bring back
	const id = serverId(); // made the first time it is asked for: before the backup, so it is in it

	const backup = await writeBackup();
	const file = path.join(env1.base, 'the-backup.db');
	fs.copyFileSync(backup.file, file);
	return {
		file,
		name: backup.name,
		kidId: kid.id,
		kidToken,
		heat,
		deviceCode: pending.deviceCode,
		theme: appMetaGet('theme'),
		serverId: id,
		stateBytes: fs.statSync(path.join(env1.dataDir, 'state.db')).size,
		// What only the write-ahead log holds: the reason a backup is not a copy of state.db.
		walBytes: fs.statSync(path.join(env1.dataDir, 'state.db-wal')).size,
		liveUsers: (stateDb().prepare('SELECT COUNT(*) AS c FROM users').get() as { c: number }).c
	};
})();

// ---------------------------------------------------------------------------------------------
// PHASE 2: another server. Fresh module graph, fresh folders, not inside MytView Desktop.
// ---------------------------------------------------------------------------------------------
const env2 = tempEnv();
delete process.env.MYTVIEW_DESKTOP;
vi.resetModules();

const { scan, runScan } = await import('../src/lib/server/indexer');
const { db } = await import('../src/lib/server/db');
const { stateDb, appMetaGet } = await import('../src/lib/server/state');
const auth = await import('../src/lib/server/auth');
const { getWatch } = await import('../src/lib/server/watch');
const { ownerId, isOwner } = await import('../src/lib/server/visibility');
const { serverId } = await import('../src/lib/server/federation');
const { addLibrary, listLibraries } = await import('../src/lib/server/libraries');
const { listCopies, KEPT_PER_KIND } = await import('../src/lib/server/statecopies');
const { SERVER_VERSION } = await import('../src/lib/server/config');
const backup = await import('../src/lib/server/backup');
const { BackupError } = backup;

writeMedia(env2.mediaRoot);

afterAll(() => {
	env1.cleanup();
	env2.cleanup();
});

const users = () =>
	(stateDb().prepare('SELECT id, username FROM users ORDER BY id').all() as { id: number; username: string }[]).map(
		(u) => `${u.id}:${u.username}`
	);
const videoCount = () => (db().prepare('SELECT COUNT(*) AS c FROM videos').get() as { c: number }).c;

/** The BackupError a call throws, or null. */
function refusal(fn: () => unknown): InstanceType<typeof BackupError> | null {
	try {
		fn();
		return null;
	} catch (e) {
		if (e instanceof BackupError) return e;
		throw e;
	}
}

/** A copy of the backup changed by `change`, for the files a restore must turn down. */
function altered(name: string, change: (d: Database.Database) => void): string {
	const file = path.join(env2.base, name);
	fs.copyFileSync(made.file, file);
	const d = new Database(file);
	change(d);
	d.close();
	return file;
}

describe('a backup', () => {
	it('is one complete file, including what the live database still keeps in its log', () => {
		expect(made.walBytes).toBeGreaterThan(0);
		expect(fs.existsSync(`${made.file}-wal`)).toBe(false);
		const d = new Database(made.file, { readonly: true });
		expect(d.pragma('journal_mode', { simple: true })).toBe('delete');
		expect((d.prepare('SELECT COUNT(*) AS c FROM users').get() as { c: number }).c).toBe(made.liveUsers);
		expect((d.prepare('SELECT COUNT(*) AS c FROM watch_state').get() as { c: number }).c).toBe(3);
		// Codes that live minutes are left out.
		expect((d.prepare('SELECT COUNT(*) AS c FROM device_codes').get() as { c: number }).c).toBe(0);
		d.close();
		expect(fs.existsSync(`${made.file}-wal`)).toBe(false); // reading it grew nothing beside it
		expect(made.name).toMatch(/^mytview-backup-\d{4}-\d{2}-\d{2}\.db$/);
	});

	it('says what it holds and where it comes from before anything is restored', () => {
		const s = backup.inspectBackup(made.file);
		expect(s).toMatchObject({
			origin: 'desktop',
			appMadeOwner: true,
			owner: 'local',
			accounts: 2,
			libraries: ['Channels', 'Films'],
			watchedVideos: 3,
			serverVersion: SERVER_VERSION
		});
		expect(s.createdAt).toBeGreaterThan(Date.now() - 60_000);
		expect(users()).toEqual([]); // looking changed nothing
	});

	it('is refused when the file is something else, damaged, or from a newer server', () => {
		const junk = path.join(env2.base, 'junk.db');
		fs.writeFileSync(junk, 'not a database at all, just some text. '.repeat(200));
		expect(refusal(() => backup.inspectBackup(junk))?.message).toMatch(/not a MytView backup/);
		expect(refusal(() => backup.inspectBackup(path.join(env2.base, 'nowhere.db')))?.message).toMatch(/not a MytView backup/);

		const other = path.join(env2.base, 'other.db');
		const o = new Database(other);
		o.exec('CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT)');
		o.close();
		expect(refusal(() => backup.inspectBackup(other))?.message).toMatch(/not a MytView backup/);

		const newColumn = altered('newer-column.db', (d) => d.exec('ALTER TABLE users ADD COLUMN avatar TEXT'));
		expect(refusal(() => backup.inspectBackup(newColumn))?.message).toMatch(/newer MytView/);
		const newTable = altered('newer-table.db', (d) => d.exec('CREATE TABLE playlists (id INTEGER PRIMARY KEY)'));
		expect(refusal(() => backup.inspectBackup(newTable))?.message).toMatch(/newer MytView/);

		const nobody = altered('nobody.db', (d) => {
			d.pragma('foreign_keys = OFF');
			d.exec('DELETE FROM users');
		});
		expect(refusal(() => backup.inspectBackup(nobody))?.message).toMatch(/no account/);
	});
});

describe('an upload arrives in parts', () => {
	const bytes = fs.readFileSync(made.file);

	it('is checked when the last part is in, and only then is it there to restore', async () => {
		const id = await backup.beginUpload(bytes.length);
		const half = Math.floor(bytes.length / 2);
		const first = await backup.addToUpload(id, 0, bytes.subarray(0, half));
		expect(first).toEqual({ received: half, summary: null });
		expect(backup.stagedUpload(id)).toBeNull();
		const last = await backup.addToUpload(id, half, bytes.subarray(half));
		expect(last.received).toBe(bytes.length);
		expect(last.summary).toMatchObject({ owner: 'local', accounts: 2 });
		expect(backup.stagedUpload(id)?.summary.owner).toBe('local');
		expect(backup.stagedUpload('0'.repeat(32))).toBeNull();
	});

	it('refuses a part that does not follow the last one, and a second upload replaces the first', async () => {
		const id = await backup.beginUpload(bytes.length);
		await expect(backup.addToUpload(id, 10, bytes.subarray(0, 100))).rejects.toThrow(/does not follow/);
		await expect(backup.addToUpload(id, 0, bytes)).resolves.toMatchObject({ received: bytes.length });
		const next = await backup.beginUpload(bytes.length);
		expect(backup.stagedUpload(id)).toBeNull();
		await expect(backup.addToUpload(id, 0, bytes)).rejects.toThrow(/replaced by another/);
		await backup.addToUpload(next, 0, bytes);
		expect(backup.stagedUpload(next)).not.toBeNull();
		await expect(backup.beginUpload(0)).rejects.toThrow(/empty/);
		await expect(backup.beginUpload(backup.MAX_BACKUP_BYTES + 1)).rejects.toThrow(/too large/);
	});

	it('drops a file that turns out not to be a backup', async () => {
		const junk = Buffer.from('this is a holiday video, not a backup. '.repeat(300));
		const id = await backup.beginUpload(junk.length);
		await expect(backup.addToUpload(id, 0, junk)).rejects.toThrow(/not a MytView backup/);
		expect(backup.stagedUpload(id)).toBeNull();
		expect(fs.readdirSync(path.join(env2.dataDir, 'backup-work')).filter((f) => f.includes(id))).toEqual([]);
	});

	it('takes a copy of a state database made by hand, which arrives in write-ahead mode', async () => {
		const hand = path.join(env2.base, 'by-hand.db');
		const d = new Database(hand);
		d.pragma('journal_mode = WAL');
		d.exec('CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL, password_hash TEXT NOT NULL, created_at INTEGER NOT NULL)');
		d.prepare('INSERT INTO users (username, password_hash, created_at) VALUES (?, ?, ?)').run('old', 'aa:bb', 1);
		d.pragma('wal_checkpoint(TRUNCATE)');
		d.close();
		const raw = fs.readFileSync(hand);
		const id = await backup.beginUpload(raw.length);
		const done = await backup.addToUpload(id, 0, raw);
		expect(done.summary).toMatchObject({ owner: 'old', accounts: 1, origin: null, createdAt: null });
		const staged = backup.stagedUpload(id)!.file;
		expect(fs.existsSync(`${staged}-wal`)).toBe(false);
		await backup.dropUpload();
		expect(fs.existsSync(staged)).toBe(false);
	});
});

describe('restoring on a server with no account (the first screen)', () => {
	it('lets anybody restore while there is no account, as creating the owner does', () => {
		expect(backup.mayRestore(null)).toBe(true);
	});

	it('asks for a password when the backup comes from MytView Desktop, and changes nothing until it has one', () => {
		const e = refusal(() => backup.applyBackup(made.file, { fresh: true, username: 'fab' }));
		expect(e?.message).toMatch(/MytView Desktop/);
		expect(users()).toEqual([]);
	});

	it('tells an owner the app made from one who chose a name and a password there', () => {
		// MytView Desktop after "Share on My Network": made there, and the owner's password is their own.
		const shared = altered('shared.db', (d) => d.prepare(`UPDATE backup_info SET value = 'person' WHERE key = 'owner'`).run());
		expect(backup.inspectBackup(shared)).toMatchObject({ origin: 'desktop', appMadeOwner: false });
		// So nothing has to be chosen for it: the restore gets as far as the next thing that is wrong.
		const e = refusal(() => backup.applyBackup(shared, { fresh: true, username: 'KID' }));
		expect(e?.message).toMatch(/already has an account called KID/);
		expect(users()).toEqual([]);
		// A file from before the owner's kind was written down: MytView Desktop's owner was the app's.
		const earlier = altered('earlier.db', (d) => d.prepare(`DELETE FROM backup_info WHERE key = 'owner'`).run());
		expect(backup.inspectBackup(earlier)).toMatchObject({ origin: 'desktop', appMadeOwner: true });
	});

	it('refuses an owner name another account in the backup already has', async () => {
		const hash = await auth.hashPassword('a-new-password');
		const e = refusal(() => backup.applyBackup(made.file, { fresh: true, username: 'KID', passwordHash: hash }));
		expect(e?.message).toMatch(/already has an account called KID/);
		expect(users()).toEqual([]); // the whole restore was undone
		expect(listLibraries()).toEqual([]);
	});

	it('brings back the accounts, libraries, watch state, sharing and settings, with the owner chosen here', async () => {
		expect(ownerId()).toBeNull();
		const ownIdentity = serverId(); // this server's own, remembered by the module from here on
		expect(ownIdentity).not.toBe(made.serverId);
		const passwordHash = await auth.hashPassword('a-new-password');
		const done = backup.applyBackup(made.file, { fresh: true, username: 'fab', passwordHash });

		expect(done.owner).toEqual({ id: 1, username: 'fab' });
		expect(done.kept).toBeNull(); // there was nothing here to keep
		expect(users()).toEqual(['1:fab', `${made.kidId}:kid`]);
		// The owner signs in with what was chosen here; everybody else with what they had.
		expect(await auth.verifyPassword('a-new-password', auth.findUser('fab')!.password_hash)).toBe(true);
		expect(await auth.verifyPassword('kid-password', auth.findUser('kid')!.password_hash)).toBe(true);
		expect(auth.findUser('local')).toBeUndefined();
		// A device that was signed in still is; a pairing that was under way is not.
		expect(auth.userForSession(made.kidToken)).toEqual({ id: made.kidId, username: 'kid' });
		expect(auth.redeemDeviceCode(made.deviceCode).status).toBe('expired');

		expect(listLibraries().map((l) => `${l.name}|${l.path}|${l.format}`)).toEqual([
			'Channels|Chans|channels',
			'Films|Movies|movies'
		]);
		expect(getWatch(1, 'vid-a1').watched).toBe(true);
		expect(getWatch(made.kidId, 'vid-a2').position).toBe(42);
		expect(getWatch(made.kidId, made.heat).watched).toBe(true);
		expect(appMetaGet('theme')).toBe(made.theme);
		expect(appMetaGet('server_version')).toBe(SERVER_VERSION);
		// What was remembered from the old rows is read again: who the owner is, which server this is.
		expect(ownerId()).toBe(1);
		expect(isOwner({ id: 1 })).toBe(true);
		expect(serverId()).toBe(made.serverId);
		// The next account gets a new number, never one the backup's server had given out.
		expect((await auth.createUser('later', 'later-password')).id).toBe(made.kidId + 1);
	});

	it('finds the same videos in this server\'s own media folder, so the watch state belongs to them', async () => {
		expect(videoCount()).toBe(0);
		await scan(true);
		const ids = new Set((db().prepare('SELECT id FROM videos').all() as { id: string }[]).map((r) => r.id));
		expect(ids).toEqual(new Set(['vid-a1', 'vid-a2', 'vid-b1', made.heat]));
		// The channel the owner made private stays private: the backup knows it was seen before.
		const beta = stateDb().prepare(`SELECT private FROM channel_visibility WHERE channel_id = 'beta'`).get() as
			| { private: number }
			| undefined;
		expect(beta?.private).toBe(1);
	});

	it('is closed once the server has an account', async () => {
		expect(backup.mayRestore(null)).toBe(false);
		expect(backup.mayRestore({ id: made.kidId })).toBe(false);
		expect(backup.mayRestore({ id: 1 })).toBe(true);
		const e = refusal(() => backup.applyBackup(made.file, { fresh: true, username: 'someone' }));
		expect(e?.status).toBe(403);
		expect(users()).toContain('1:fab');
	});
});

describe('restoring over a server in use (its owner, on the Backup page)', () => {
	let fabToken = '';

	it('is the owner\'s alone', () => {
		const e = refusal(() => backup.applyBackup(made.file, { fresh: false, ownerId: made.kidId }));
		expect(e?.status).toBe(403);
	});

	it('is refused while the library is being read, and changes nothing', async () => {
		const running = runScan(false, { why: 'test' });
		const e = refusal(() => backup.applyBackup(made.file, { fresh: false, ownerId: 1 }));
		expect(e?.status).toBe(409);
		expect(e?.message).toMatch(/reading the library/);
		await running;
		expect(users()).toContain(`${made.kidId + 1}:later`);
	});

	it('keeps the owner signed in with their own name and password, keeps a copy of what was there, and empties an index that no longer fits', async () => {
		fabToken = auth.createSession(1, 'the browser doing the restore');
		const laterToken = auth.createSession(made.kidId + 1, 'a phone');
		addLibrary('Extra', 'Extra', 'channels', false); // this server has moved on since the backup
		expect(videoCount()).toBe(4);

		const done = backup.applyBackup(made.file, { fresh: false, ownerId: 1 });

		// The backup's owner is `local` with a password nobody knows. The person restoring stays fab.
		expect(done.owner).toEqual({ id: 1, username: 'fab' });
		expect(users()).toEqual(['1:fab', `${made.kidId}:kid`]);
		expect(await auth.verifyPassword('a-new-password', auth.findUser('fab')!.password_hash)).toBe(true);
		expect(auth.userForSession(fabToken)).toEqual({ id: 1, username: 'fab' });
		expect(auth.userForSession(laterToken)).toBeNull(); // that account is not in the backup
		expect(auth.userForSession(made.kidToken)).toEqual({ id: made.kidId, username: 'kid' });
		expect(listLibraries().map((l) => l.name)).toEqual(['Channels', 'Films']);

		// What was replaced is kept, and listed.
		expect(done.kept?.kind).toBe('restore');
		expect(listCopies().map((c) => c.name)).toContain(done.kept!.name);
		const copy = new Database(done.kept!.file, { readonly: true });
		expect((copy.prepare(`SELECT COUNT(*) AS c FROM users WHERE username = 'later'`).get() as { c: number }).c).toBe(1);
		expect((copy.prepare(`SELECT COUNT(*) AS c FROM libraries WHERE name = 'Extra'`).get() as { c: number }).c).toBe(1);
		copy.close();

		// The libraries are not the ones the index was made for.
		expect(done.indexKept).toBe(false);
		expect(videoCount()).toBe(0);
		await scan(true);
		expect(videoCount()).toBe(4);
	});

	it('keeps the index when the backup describes the same libraries, and reads no file again', async () => {
		const { scanStatus } = await import('../src/lib/server/indexer');
		// The whole road, as the page takes it: the restore and the scan it starts.
		const done = backup.restore(made.file, { fresh: false, ownerId: 1 });
		expect(done.indexKept).toBe(true);
		expect(videoCount()).toBe(4);
		expect(auth.userForSession(fabToken)?.username).toBe('fab');
		while (scanStatus().scanning) await new Promise((r) => setTimeout(r, 10));
		// It is the routine scan: every video is still listed and none was read again.
		expect(videoCount()).toBe(4);
		expect(scanStatus().last?.indexed).toBe(0);
	});

	it('refuses a backup with an account of its own that has the owner\'s name, and undoes everything', () => {
		const clash = altered('clash.db', (d) =>
			d.prepare('INSERT INTO users (username, password_hash, created_at) VALUES (?, ?, ?)').run('Fab', 'aa:bb', 1)
		);
		const before = users();
		const copiesBefore = listCopies().filter((c) => c.kind === 'restore').length;
		const e = refusal(() => backup.applyBackup(clash, { fresh: false, ownerId: 1 }));
		expect(e?.message).toMatch(/account of its own called fab/);
		expect(users()).toEqual(before);
		expect(auth.userForSession(fabToken)?.username).toBe('fab');
		// A restore that did not happen leaves no copy behind, and cost no older copy its place.
		expect(listCopies().filter((c) => c.kind === 'restore').length).toBe(copiesBefore);
		// The checks that were off during the copy are on again.
		expect(stateDb().pragma('foreign_keys', { simple: true })).toBe(1);
		expect(() => stateDb().prepare(`INSERT INTO sessions (token, user_id, created_at) VALUES ('x', 9999, 1)`).run()).toThrow();
	});

	it('removes rows that point at an account the backup does not have', () => {
		const orphaned = altered('orphaned.db', (d) => {
			d.pragma('foreign_keys = OFF');
			d.prepare(`INSERT INTO watch_state (user_id, video_id, position, watched, updated_at) VALUES (777, 'vid-a1', 5, 0, 1)`).run();
			d.prepare(`INSERT INTO sessions (token, user_id, created_at) VALUES ('ghost-token', 777, 1)`).run();
		});
		backup.applyBackup(orphaned, { fresh: false, ownerId: 1 });
		expect((stateDb().prepare('SELECT COUNT(*) AS c FROM watch_state WHERE user_id = 777').get() as { c: number }).c).toBe(0);
		expect(auth.userForSession('ghost-token')).toBeNull();
		expect(getWatch(made.kidId, 'vid-a2').position).toBe(42); // everything else came through
	});

	it('restores a copy the server kept, even the oldest one, and never keeps more than a few', () => {
		// Each restore above kept a copy; the first of them holds the account called `later`.
		const copies = listCopies().filter((c) => c.kind === 'restore');
		expect(copies.length).toBe(KEPT_PER_KIND);
		const withLater = copies.find((c) => {
			const d = new Database(c.file, { readonly: true });
			const n = (d.prepare(`SELECT COUNT(*) AS c FROM users WHERE username = 'later'`).get() as { c: number }).c;
			d.close();
			return n === 1;
		});
		expect(withLater).toBe(copies[copies.length - 1]); // the oldest still kept
		// A kept copy has no backup_info: it is a plain copy of the database.
		expect(backup.inspectBackup(withLater!.file)).toMatchObject({ origin: null, accounts: 3, owner: 'fab' });

		backup.applyBackup(withLater!.file, { fresh: false, ownerId: 1 });

		expect(users()).toEqual(['1:fab', `${made.kidId}:kid`, `${made.kidId + 1}:later`]);
		expect(listLibraries().map((l) => l.name)).toEqual(['Channels', 'Films', 'Extra']);
		expect(auth.userForSession(fabToken)?.username).toBe('fab');
		// Making room for the copy of what this restore replaced did not remove the copy being read.
		expect(fs.existsSync(withLater!.file)).toBe(true);
		expect(listCopies().filter((c) => c.kind === 'restore').length).toBeLessThanOrEqual(KEPT_PER_KIND + 1);
	});
});
