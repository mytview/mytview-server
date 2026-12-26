/**
 * Copies of the state database (state.db) made THROUGH its connection, and the ones the server
 * keeps by itself in `backups/` beside it.
 *
 * Why not copy the file: the database is in write-ahead mode, so what was written lately sits in
 * `state.db-wal` and not in `state.db` (measured 2026-12-24 on a server in use: a 4 KB state.db
 * beside 3.9 MB of log). A copy of the one file, taken while the server runs, is an old or a
 * broken database. `VACUUM INTO` reads through the connection and writes ONE complete file that
 * needs nothing beside it.
 *
 * The server keeps a copy by itself on two occasions, the last KEPT_PER_KIND of each:
 *   - before the first start of another version changes the data (state.ts, while it opens), and
 *   - before a restore replaces what is there (backup.ts), so a restore can be undone.
 *
 * This module does NOT import state.ts: state.ts calls it while the database is being opened.
 * The connection is always passed in.
 */
import type Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { DB_PATH } from './config';

/** Beside state.db, so on the same volume (the container's /data). Never under MEDIA_ROOT. */
export const BACKUP_DIR = path.join(path.dirname(DB_PATH), 'backups');

export const KEPT_PER_KIND = 3;

export interface StateCopy {
	/** The file's name in BACKUP_DIR: what a page names a copy by, never a path. */
	name: string;
	file: string;
	/** `update`: the data as it was before `version` first started. `restore`: before a restore. */
	kind: 'update' | 'restore';
	version: string | null;
	at: number;
	bytes: number;
}

// before-0.4.15-20261225-140355123.db | before-restore-20261225-140355123.db (UTC, to the millisecond)
const NAME = /^before-(.+)-(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})(\d{3})\.db$/;

function parse(name: string): Pick<StateCopy, 'kind' | 'version' | 'at'> | null {
	const m = NAME.exec(name);
	if (!m) return null;
	const [, label, y, mo, d, h, mi, s, ms] = m;
	const at = Date.UTC(+y, +mo - 1, +d, +h, +mi, +s, +ms);
	if (!Number.isFinite(at)) return null;
	return label === 'restore' ? { kind: 'restore', version: null, at } : { kind: 'update', version: label, at };
}

function stamp(now: number): string {
	// 2026-12-25T14:03:55.123Z → 20261225-140355123
	return new Date(now).toISOString().replace(/[-:.Z]/g, '').replace('T', '-');
}

/** One complete copy of the database behind `d`, written to `file` (which must not exist). */
export function copyState(d: Database.Database, file: string): void {
	d.exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`);
}

/** The copies the server keeps, newest first. */
export function listCopies(): StateCopy[] {
	let names: string[];
	try {
		names = fs.readdirSync(BACKUP_DIR);
	} catch {
		return []; // no folder yet: no copy was ever kept
	}
	const out: StateCopy[] = [];
	for (const name of names) {
		const what = parse(name);
		if (!what) continue;
		const file = path.join(BACKUP_DIR, name);
		try {
			out.push({ name, file, ...what, bytes: fs.statSync(file).size });
		} catch {
			/* gone between the listing and the stat */
		}
	}
	return out.sort((a, b) => b.at - a.at);
}

/** The kept copy a page named, or null: a name is only ever matched against the listing. */
export function findCopy(name: string): StateCopy | null {
	return listCopies().find((c) => c.name === name) ?? null;
}

/**
 * Keep a copy now. `label` is `restore`, or the version about to start. Returns the copy, or null
 * when it could not be written: a full disk must not stop the server from starting, so the caller
 * gets null and a line is logged. Older copies are NOT removed here: see pruneCopies.
 */
export function keepCopy(d: Database.Database, label: string, now = Date.now()): StateCopy | null {
	try {
		fs.mkdirSync(BACKUP_DIR, { recursive: true });
		const name = `before-${label}-${stamp(now)}.db`;
		const file = path.join(BACKUP_DIR, name);
		copyState(d, file);
		const what = parse(name);
		if (!what) throw new Error(`a copy named ${name} would not be listed`);
		return { name, file, ...what, bytes: fs.statSync(file).size };
	} catch (e) {
		console.error(`[mytview] state: could not keep a copy of the data in ${BACKUP_DIR}: ${(e as Error).message}`);
		return null;
	}
}

/**
 * The oldest copies of one kind go, so the folder never grows past a handful of small files.
 * Called once the thing the newest copy was made for has HAPPENED: a restore that is refused
 * removes its own copy and must not have cost an older one its place. `spare` is a file to leave
 * alone whatever its age (the copy a restore was just made from).
 */
export function pruneCopies(kind: StateCopy['kind'], spare?: string): void {
	for (const old of listCopies().filter((c) => c.kind === kind).slice(KEPT_PER_KIND)) {
		if (old.file !== spare) fs.rmSync(old.file, { force: true });
	}
}
