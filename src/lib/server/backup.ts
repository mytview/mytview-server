/**
 * Backup and restore: everything this server knows that is not in the media folder.
 *
 * WHAT A BACKUP IS. One file: a complete copy of the state database (state.db) with a small
 * `backup_info` table added. Accounts, sign-ins, watch state, libraries, who sees what, links to
 * other servers and to Plex, the server's settings. NOT the index (rebuilt from the media folder
 * by a scan), not the caches, not a single media file. It holds password hashes, the sign-ins of
 * every device and the secrets of every link: a backup is kept like a password.
 *
 * WHAT A RESTORE DOES. It replaces every row of the state database with the backup's, in one
 * transaction on the open connection (all of it or none), while the server keeps running. The
 * same road serves three cases:
 *   - a server with no account yet (the first screen, `/restore`): moving here from another
 *     server or from MytView Desktop, or bringing a lost server back;
 *   - a server in use (`/admin/backup`, its owner): the same move after the server was set up,
 *     or going back to how things were;
 *   - a copy the server kept by itself (statecopies.ts), from that page's list.
 *
 * RULES, each one for a reason:
 *   1. THE OWNER'S SIGN-IN IS DECIDED WHERE THE RESTORE HAPPENS, not by the backup. On a server
 *      with no account the person chooses the owner's name and password (or keeps the backup's).
 *      On a server in use, the owner who restores stays who they are: their name, their password
 *      and every device signed in as them carry over onto the backup's owner. Without this a
 *      restore signs out the very person doing it, and MytView Desktop, which signs in by itself
 *      with a password nobody knows, could never sign in again.
 *   2. A backup whose owner account was made by MytView Desktop needs a name and a password
 *      chosen at the restore: nobody was ever shown that account's password (config.ts
 *      APP_MADE_OWNER). Once the person chose their own there ("Share on My Network"), a backup
 *      from MytView Desktop is like any other.
 *   3. Rows are copied by COLUMN NAME into this server's own tables, so a backup from an older
 *      version restores (columns it lacks take their defaults, state.ts fillAddedColumns fills
 *      the rest). A backup with a table or a column this server does not know was made by a
 *      NEWER version: refused, never restored with a part silently dropped.
 *   4. Nothing else may be writing: refused while a scan or a sync runs (they read the libraries
 *      and links when they start and write for minutes afterwards).
 *   5. On a server in use, what is there is kept as a copy FIRST, so a restore can be undone
 *      from the list.
 *   6. The index is kept only when the backup describes the same libraries and the same links
 *      to other servers as before (ids, folders, formats); otherwise it is emptied, since its
 *      rows name libraries by id. A kept index gets the routine scan afterwards (only what
 *      changed on disk is read: seconds); an emptied one is read from nothing.
 *   7. Modules that remember something they read from the state forget it (state.ts
 *      onStateReplaced). A new module that caches such a value must register there.
 *
 * AN UPLOAD ARRIVES IN PARTS. adapter-node refuses a request body over 512 KB (BODY_SIZE_LIMIT)
 * and raising that would raise it for the sign-in form too, which anybody can post to. So the
 * page sends the file in parts of UPLOAD_PART_BYTES, in order; the server keeps ONE upload at a
 * time in `backup-work/` beside the database and checks the file when the last part is in.
 */
import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { DB_PATH, SERVER_VERSION, INSIDE_DESKTOP, APP_MADE_OWNER } from './config';
import { stateDb, fillAddedColumns, stateReplaced } from './state';
import { db } from './db';
import { copyState, keepCopy, pruneCopies, type StateCopy } from './statecopies';
import { scanStatus, runScan, noteExternalIndexChange } from './indexer';
import { fedSyncStatus, maybeAutoFedSync } from './fedsync';
import { plexSyncStatus, maybeAutoPlexSync } from './plexsync';
import { flushServeStats } from './fedmeter';
import { isOwner } from './visibility';
import type { BackupSummary } from '$lib/backupSummary';

const fsp = fs.promises;

/** Downloads being made and the one upload being received. Beside the database, never in MEDIA_ROOT. */
const WORK_DIR = path.join(path.dirname(DB_PATH), 'backup-work');
/** A file left here longer than this was abandoned (a closed tab, a failed download). */
const WORK_TTL_MS = 60 * 60 * 1000;

/** Half of adapter-node's default limit for a request body. */
export const UPLOAD_PART_BYTES = 256 * 1024;
/** Far above any real state database (the owner's, with 6,500 videos and months of use: 4 MB). */
export const MAX_BACKUP_BYTES = 1024 * 1024 * 1024;

/** A refusal whose message is written for the person at the page. `status` is the HTTP answer. */
export class BackupError extends Error {
	status: number;
	constructor(message: string, status = 400) {
		super(message);
		this.status = status;
	}
}

const NOT_A_BACKUP = 'That file is not a MytView backup.';

/** Who may restore: anybody while the server has no account (the first screen), else its owner. */
export function mayRestore(user: { id: number } | null | undefined): boolean {
	return accountCount() === 0 || isOwner(user);
}

function accountCount(): number {
	return (stateDb().prepare('SELECT COUNT(*) AS c FROM users').get() as { c: number }).c;
}

// --- reading a database's shape ---------------------------------------------------------------

type Schema = 'main' | 'restore';

function tablesOf(d: Database.Database, schema: Schema = 'main'): string[] {
	return (
		d
			.prepare(`SELECT name FROM ${schema}.sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`)
			.all() as { name: string }[]
	).map((r) => r.name);
}

function columnsOf(d: Database.Database, table: string, schema: Schema = 'main'): string[] {
	return (d.prepare('SELECT name FROM pragma_table_info(?, ?)').all(table, schema) as { name: string }[]).map(
		(r) => r.name
	);
}

// --- making a backup --------------------------------------------------------------------------

async function sweepWork(): Promise<void> {
	await fsp.mkdir(WORK_DIR, { recursive: true });
	const now = Date.now();
	for (const name of await fsp.readdir(WORK_DIR)) {
		const file = path.join(WORK_DIR, name);
		if (upload && file === upload.file) continue;
		try {
			if (now - (await fsp.stat(file)).mtimeMs > WORK_TTL_MS) await fsp.rm(file, { force: true });
		} catch {
			/* already gone */
		}
	}
}

/**
 * Write a backup of the state as it is now. Returns the file (in the work folder: the caller sends
 * it and deletes it) and the name to offer the person.
 */
export async function writeBackup(now = Date.now()): Promise<{ file: string; name: string; bytes: number }> {
	await sweepWork();
	const file = path.join(WORK_DIR, `download-${randomBytes(8).toString('hex')}.db`);
	flushServeStats(); // counters still in memory belong in the copy
	copyState(stateDb(), file);
	const d = new Database(file);
	try {
		// Codes that live a minute or a quarter of an hour: nothing to bring back.
		d.exec('DELETE FROM device_codes; DELETE FROM web_login_codes;');
		d.exec('CREATE TABLE backup_info (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
		const put = d.prepare('INSERT INTO backup_info (key, value) VALUES (?, ?)');
		put.run('app', 'mytview');
		put.run('format', '1');
		put.run('server_version', SERVER_VERSION);
		put.run('created_at', String(now));
		put.run('origin', INSIDE_DESKTOP ? 'desktop' : 'server');
		put.run('owner', APP_MADE_OWNER ? 'app' : 'person');
	} catch (e) {
		d.close();
		await fsp.rm(file, { force: true });
		throw e;
	}
	d.close();
	const day = new Date(now);
	const pad = (n: number) => String(n).padStart(2, '0');
	const name = `mytview-backup-${day.getFullYear()}-${pad(day.getMonth() + 1)}-${pad(day.getDate())}.db`;
	return { file, name, bytes: (await fsp.stat(file)).size };
}

// --- looking at a file ------------------------------------------------------------------------

/**
 * Is this file a backup this server can restore, and what is in it? Throws BackupError with the
 * reason when it is not. Also accepts a plain copy of a state database (one the server kept, or
 * one made by hand while the server was stopped): such a file has no `backup_info`.
 */
export function inspectBackup(file: string): BackupSummary {
	let d: Database.Database;
	try {
		d = new Database(file, { readonly: true, fileMustExist: true });
	} catch {
		throw new BackupError(NOT_A_BACKUP);
	}
	try {
		if (d.pragma('quick_check', { simple: true }) !== 'ok') {
			throw new BackupError('That backup file is damaged, so it was not restored.');
		}
		const theirs = tablesOf(d);
		if (!theirs.includes('users')) throw new BackupError(NOT_A_BACKUP);

		const info: Record<string, string> = theirs.includes('backup_info')
			? Object.fromEntries(
					(d.prepare('SELECT key, value FROM backup_info').all() as { key: string; value: string }[]).map((r) => [
						r.key,
						r.value
					])
				)
			: {};
		if (info.app && info.app !== 'mytview') throw new BackupError(NOT_A_BACKUP);
		const stored = theirs.includes('app_meta')
			? (d.prepare(`SELECT value FROM app_meta WHERE key = 'server_version'`).get() as { value: string } | undefined)
			: undefined;
		const serverVersion = info.server_version ?? stored?.value ?? null;

		// Rule 3: a table or a column this server does not know means a newer server wrote the file.
		// (The state schema has only ever grown. The day a table is dropped, name it here.)
		const live = stateDb();
		const mine = new Set(tablesOf(live));
		const newer = new BackupError(
			`This backup was made by a newer MytView${serverVersion ? ` (${serverVersion})` : ''} than this server ` +
				`(${SERVER_VERSION}). Update this server first, then restore it.`
		);
		for (const table of theirs) {
			if (table === 'backup_info') continue;
			if (!mine.has(table)) throw newer;
			const known = new Set(columnsOf(live, table));
			if (columnsOf(d, table).some((c) => !known.has(c))) throw newer;
		}

		const owner = d.prepare('SELECT username FROM users ORDER BY id LIMIT 1').get() as { username: string } | undefined;
		if (!owner) throw new BackupError('That backup holds no account, so there is nothing in it to restore.');
		const count = (table: string, what = 'COUNT(*)') =>
			theirs.includes(table) ? (d.prepare(`SELECT ${what} AS c FROM ${table}`).get() as { c: number }).c : 0;
		const createdAt = Number(info.created_at);
		return {
			createdAt: Number.isFinite(createdAt) && createdAt > 0 ? createdAt : null,
			serverVersion,
			origin: info.origin === 'desktop' ? 'desktop' : info.origin === 'server' ? 'server' : null,
			// A file from before this was written down: MytView Desktop's owner was always the app's.
			appMadeOwner: info.owner ? info.owner === 'app' : info.origin === 'desktop',
			owner: owner.username,
			accounts: count('users'),
			libraries: theirs.includes('libraries')
				? (d.prepare('SELECT name FROM libraries ORDER BY id').all() as { name: string }[]).map((r) => r.name)
				: [],
			watchedVideos: count('watch_state', 'COUNT(DISTINCT video_id)'),
			bytes: fs.statSync(file).size
		};
	} catch (e) {
		if (e instanceof BackupError) throw e;
		// SQLITE_NOTADB and friends: whatever the file is, it is not something to restore.
		throw new BackupError(NOT_A_BACKUP);
	} finally {
		d.close();
	}
}

// --- putting one back -------------------------------------------------------------------------

export type RestoreAs =
	/** A server with no account (the first screen). The owner's name and password are chosen here;
	 *  either left out keeps the backup's. `passwordHash` is auth.ts hashPassword's output. */
	| { fresh: true; username?: string | null; passwordHash?: string | null }
	/** The signed-in owner of a server in use: their sign-in stays theirs (rule 1). */
	| { fresh: false; ownerId: number };

export interface Restored {
	summary: BackupSummary;
	owner: { id: number; username: string };
	/** The copy of what was replaced; null on a server that had no account, or if it could not be written. */
	kept: StateCopy | null;
	/** False when the backup describes other libraries or links, so the index was emptied (rule 6). */
	indexKept: boolean;
}

function busyWith(): string | null {
	if (scanStatus().scanning) return 'reading the library';
	if (fedSyncStatus().syncing) return 'syncing with another server';
	if (plexSyncStatus().syncing) return 'syncing with Plex';
	return null;
}

/** What the index depends on in the state: libraries and links, by id. Rule 6 compares two of these. */
function indexShape(d: Database.Database): string {
	return JSON.stringify([
		d.prepare('SELECT id, path, format FROM libraries ORDER BY id').all(),
		d.prepare('SELECT id, role, peer_prefix FROM fed_links ORDER BY id').all(),
		d
			.prepare(
				'SELECT link_id, remote_library_id, local_library_id FROM fed_library_map ORDER BY link_id, remote_library_id'
			)
			.all()
	]);
}

/**
 * Replace the state with the backup in `file`. Synchronous from the first check to the last row,
 * so no request runs in between. Throws BackupError (nothing changed) when it may not happen.
 * Callers use `restore()` below, which also starts the re-read.
 */
export function applyBackup(file: string, who: RestoreAs): Restored {
	const summary = inspectBackup(file);
	const d = stateDb();

	const first = d.prepare('SELECT id, username, password_hash FROM users ORDER BY id LIMIT 1').get() as
		| { id: number; username: string; password_hash: string }
		| undefined;
	if (who.fresh && first) {
		throw new BackupError('This server already has an account. Sign in as its owner and restore from the Server page.', 403);
	}
	if (!who.fresh && first?.id !== who.ownerId) {
		throw new BackupError('Only the owner of this server can restore a backup.', 403);
	}
	const busy = busyWith();
	if (busy) {
		throw new BackupError(`The server is ${busy} right now. Try again when that has finished.`, 409);
	}

	// Rule 1: whose sign-in the backup's owner gets.
	const keepName = who.fresh ? (who.username?.trim() || null) : first!.username;
	const keepHash = who.fresh ? (who.passwordHash ?? null) : first!.password_hash;
	const keepSessions = who.fresh
		? []
		: (d.prepare('SELECT token, created_at, last_seen, label FROM sessions WHERE user_id = ?').all(who.ownerId) as {
				token: string;
				created_at: number;
				last_seen: number | null;
				label: string | null;
			}[]);
	// Rule 2.
	if (who.fresh && summary.appMadeOwner && !keepHash) {
		throw new BackupError(
			'This backup comes from MytView Desktop, where the owner signs in without a password. ' +
				'Choose the password the owner will use on this server.'
		);
	}

	const before = indexShape(d);
	const kept = who.fresh ? null : keepCopy(d, 'restore'); // rule 5

	let owner!: { id: number; username: string };
	d.pragma('foreign_keys = OFF'); // rows arrive table by table; checked as a whole before the commit
	d.prepare('ATTACH DATABASE ? AS restore').run(file);
	try {
		d.transaction(() => {
			const theirs = new Set(tablesOf(d, 'restore'));
			for (const table of tablesOf(d)) {
				d.exec(`DELETE FROM main."${table}"`);
				if (!theirs.has(table)) continue; // a table the backup's version did not have yet: empty
				const mine = new Set(columnsOf(d, table));
				const cols = columnsOf(d, table, 'restore')
					.filter((c) => mine.has(c))
					.map((c) => `"${c}"`)
					.join(', ');
				d.exec(`INSERT INTO main."${table}" (${cols}) SELECT ${cols} FROM restore."${table}"`);
			}
			// The next id of each numbered table comes along too, so an id is never given out twice
			// (a deleted account's id reused would hand its watch state to a new account).
			d.exec('DELETE FROM main.sqlite_sequence');
			if (d.prepare(`SELECT 1 FROM restore.sqlite_master WHERE name = 'sqlite_sequence'`).get()) {
				d.exec(
					`INSERT INTO main.sqlite_sequence (name, seq)
					 SELECT name, seq FROM restore.sqlite_sequence
					 WHERE name IN (SELECT name FROM main.sqlite_master WHERE type = 'table')`
				);
			}
			fillAddedColumns(d);
			d.exec('DELETE FROM device_codes; DELETE FROM web_login_codes;');

			const theirOwner = d.prepare('SELECT id, username FROM users ORDER BY id LIMIT 1').get() as
				| { id: number; username: string }
				| undefined;
			if (!theirOwner) throw new BackupError('That backup holds no account, so there is nothing in it to restore.');
			if (keepName && d.prepare('SELECT 1 FROM users WHERE username = ? AND id != ?').get(keepName, theirOwner.id)) {
				throw new BackupError(
					who.fresh
						? `The backup already has an account called ${keepName}. Choose another name for the owner.`
						: `The backup has an account of its own called ${keepName}, the name you sign in with here. ` +
								`Restore it on a server that has no account yet, where you choose the owner's name.`
				);
			}
			if (keepName) d.prepare('UPDATE users SET username = ? WHERE id = ?').run(keepName, theirOwner.id);
			if (keepHash) d.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(keepHash, theirOwner.id);
			// The owner is never shut out of their own server, whatever the backup says.
			d.prepare('UPDATE users SET deactivated_at = NULL WHERE id = ?').run(theirOwner.id);
			const carry = d.prepare(
				'INSERT OR REPLACE INTO sessions (token, user_id, created_at, last_seen, label) VALUES (?, ?, ?, ?, ?)'
			);
			for (const s of keepSessions) carry.run(s.token, theirOwner.id, s.created_at, s.last_seen, s.label);

			d.prepare(
				`INSERT INTO app_meta (key, value) VALUES ('server_version', ?)
				 ON CONFLICT(key) DO UPDATE SET value = excluded.value`
			).run(SERVER_VERSION);

			// With the checks off during the copy, a row that points at an account or a link that is
			// not there would stay. The checks would have removed it when its parent went: do the same.
			// `main.`: without it the attached backup is checked too, and its rows are not ours to fix.
			for (let pass = 0; pass < 8; pass++) {
				const orphans = d.pragma('main.foreign_key_check') as { table: string; rowid: number | null }[];
				if (orphans.length === 0) break;
				for (const o of orphans) {
					if (o.rowid != null) d.prepare(`DELETE FROM main."${o.table}" WHERE rowid = ?`).run(o.rowid);
				}
			}
			if ((d.pragma('main.foreign_key_check') as unknown[]).length > 0) {
				throw new BackupError('That backup is not consistent with itself, so it was not restored.');
			}
			owner = { id: theirOwner.id, username: keepName ?? theirOwner.username };
		})();
	} catch (e) {
		// Nothing changed, so there is nothing the copy would undo.
		if (kept) fs.rmSync(kept.file, { force: true });
		throw e;
	} finally {
		d.exec('DETACH DATABASE restore');
		d.pragma('foreign_keys = ON');
	}
	// Room for the new copy, now that it is the copy of something that was replaced. Never at the
	// cost of the file just restored, when that is itself one of the kept copies.
	if (kept) pruneCopies('restore', file);

	// Rule 6. The index names libraries by id: rows left from other libraries would show up under
	// whichever library has that id now.
	const indexKept = indexShape(d) === before;
	if (!indexKept) db().exec('DELETE FROM videos; DELETE FROM channels;');
	stateReplaced(); // rule 7
	noteExternalIndexChange(); // open pages load again
	console.log(
		`[mytview] backup: restored ${summary.accounts} account(s), ${summary.libraries.length} librar(ies)` +
			`${summary.serverVersion ? ` from MytView ${summary.serverVersion}` : ''}; owner is "${owner.username}"; ` +
			`the index was ${indexKept ? 'kept' : 'emptied'}` +
			(kept ? `; what was here before is in ${kept.file}` : '')
	);
	return { summary, owner, kept, indexKept };
}

/** applyBackup, then what follows a restore: the media folder read, the links synced. */
export function restore(file: string, who: RestoreAs): Restored {
	const done = applyBackup(file, who);
	// A kept index was made for these same libraries: the routine scan finds what changed on disk
	// and puts right what depends on the state (a film library's new name on its tile, the default
	// for a channel the restored state has never seen). Reading every file again would take
	// minutes on a network disk and find the same thing. An emptied index is read from nothing.
	void runScan(!done.indexKept, { why: 'a backup was restored' });
	void maybeAutoFedSync();
	void maybeAutoPlexSync();
	return done;
}

// --- an upload, in parts ----------------------------------------------------------------------

interface Upload {
	id: string;
	file: string;
	size: number;
	received: number;
	summary: BackupSummary | null;
	writing: boolean;
}
let upload: Upload | null = null;

async function dropFile(file: string): Promise<void> {
	for (const f of [file, `${file}-wal`, `${file}-shm`, `${file}-journal`]) await fsp.rm(f, { force: true });
}

/** Forget the upload in progress or waiting (after a restore, or when another one starts). */
export async function dropUpload(): Promise<void> {
	const gone = upload;
	upload = null;
	if (gone) await dropFile(gone.file);
}

/** Start an upload of `size` bytes. Returns its id; whatever was uploaded before is discarded. */
export async function beginUpload(size: number): Promise<string> {
	if (!Number.isInteger(size) || size <= 0) throw new BackupError('That file is empty.');
	if (size > MAX_BACKUP_BYTES) throw new BackupError('That file is too large to be a MytView backup.', 413);
	await dropUpload();
	await sweepWork();
	const id = randomBytes(16).toString('hex');
	const file = path.join(WORK_DIR, `upload-${id}.db`);
	await fsp.writeFile(file, '');
	upload = { id, file, size, received: 0, summary: null, writing: false };
	return id;
}

/**
 * The next part of an upload: `offset` must be where the last part ended. When the last part is
 * in, the file is checked; `summary` is then what is in it, or the call throws the reason it
 * cannot be restored (and the upload is gone).
 */
export async function addToUpload(
	id: string,
	offset: number,
	part: Uint8Array
): Promise<{ received: number; summary: BackupSummary | null }> {
	const u = upload;
	if (!u || u.id !== id) throw new BackupError('The upload was replaced by another one. Choose the file again.', 404);
	if (u.writing || u.summary) throw new BackupError('That part arrived out of turn. Choose the file again.', 409);
	if (offset !== u.received || part.length === 0 || u.received + part.length > u.size) {
		throw new BackupError('That part does not follow the last one. Choose the file again.', 409);
	}
	u.writing = true;
	try {
		await fsp.appendFile(u.file, part);
		u.received += part.length;
		if (u.received < u.size) return { received: u.received, summary: null };
		try {
			// A copy of state.db made by hand is in write-ahead mode and would grow two files beside
			// it when read. One file, as a backup is.
			const d = new Database(u.file);
			try {
				d.pragma('journal_mode = DELETE');
			} finally {
				d.close();
			}
			u.summary = inspectBackup(u.file);
		} catch (e) {
			if (upload === u) await dropUpload();
			throw e instanceof BackupError ? e : new BackupError(NOT_A_BACKUP);
		}
		return { received: u.received, summary: u.summary };
	} finally {
		u.writing = false;
	}
}

/** A finished, checked upload by its id: the file to hand to `restore`, or null. */
export function stagedUpload(id: string): { file: string; summary: BackupSummary } | null {
	return upload && upload.id === id && upload.summary ? { file: upload.file, summary: upload.summary } : null;
}
