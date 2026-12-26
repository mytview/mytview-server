/**
 * A backup file on its way to the server, in parts (the reason is in backup.ts: a request body
 * may not be larger than half a megabyte). Used by the first-screen restore and by the owner's
 * Backup page alike: `mayRestore` is "nobody has an account yet, or you are the owner".
 *
 *   POST { size }                      → { id, part }       start; `part` is the size to send
 *   PUT  ?id=…&offset=…  (raw bytes)   → { received, summary }   summary once the last part is in
 *
 * A refusal is JSON `{ error }` with the sentence for the person.
 */
import { error, json } from '@sveltejs/kit';
import { addToUpload, BackupError, beginUpload, mayRestore, UPLOAD_PART_BYTES } from '$lib/server/backup';
import type { RequestHandler } from './$types';

function refused(e: unknown): Response {
	if (e instanceof BackupError) return json({ error: e.message }, { status: e.status });
	throw e;
}

export const POST: RequestHandler = async ({ request, locals }) => {
	if (!mayRestore(locals.user)) throw error(404);
	const body = (await request.json().catch(() => null)) as { size?: unknown } | null;
	try {
		return json({ id: await beginUpload(Number(body?.size)), part: UPLOAD_PART_BYTES });
	} catch (e) {
		return refused(e);
	}
};

export const PUT: RequestHandler = async ({ request, url, locals }) => {
	if (!mayRestore(locals.user)) throw error(404);
	const id = url.searchParams.get('id') ?? '';
	const offset = Number(url.searchParams.get('offset'));
	const part = new Uint8Array(await request.arrayBuffer());
	try {
		return json(await addToUpload(id, offset, part));
	} catch (e) {
		return refused(e);
	}
};
