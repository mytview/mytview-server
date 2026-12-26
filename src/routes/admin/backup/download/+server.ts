/**
 * The owner downloads a backup: one made now, or (`?copy=<name>`) one the server kept by itself.
 * A backup made now is written to the work folder, sent, and removed when the sending ends.
 */
import { error } from '@sveltejs/kit';
import fs from 'node:fs';
import { Readable } from 'node:stream';
import { writeBackup } from '$lib/server/backup';
import { findCopy } from '$lib/server/statecopies';
import { isOwner } from '$lib/server/visibility';
import type { RequestHandler } from './$types';

function send(file: string, name: string, bytes: number, removeAfter: boolean): Response {
	const stream = fs.createReadStream(file);
	// 'close' comes after the last byte AND when the person's browser gives up half way.
	if (removeAfter) stream.on('close', () => fs.rm(file, { force: true }, () => {}));
	return new Response(Readable.toWeb(stream) as ReadableStream, {
		headers: {
			'content-type': 'application/octet-stream',
			'content-length': String(bytes),
			'content-disposition': `attachment; filename="${name}"`,
			'cache-control': 'no-store'
		}
	});
}

export const GET: RequestHandler = async ({ url, locals }) => {
	if (!isOwner(locals.user)) throw error(404);
	const named = url.searchParams.get('copy');
	if (named != null) {
		const copy = findCopy(named);
		if (!copy) throw error(404, 'That copy is no longer kept.');
		return send(copy.file, `mytview-${copy.name}`, copy.bytes, false);
	}
	const made = await writeBackup();
	return send(made.file, made.name, made.bytes, true);
};
