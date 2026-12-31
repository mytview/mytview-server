import { error } from '@sveltejs/kit';
import { open, type FileHandle } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { verifyMedia } from '$lib/server/mediaToken';
import { hlsSegment, hlsInit, hlsSessionFed, hlsSessionLive } from '$lib/server/hls';
import { noteStream, noteServe } from '$lib/server/fedmeter';
import type { RequestHandler } from './$types';

// One HLS segment (MPEG-TS or fMP4) of a live-transcode session, or a copy session's fMP4 init section.
// `params.sid` is the capability; the signed `?k=&exp=` keyed to it is verified too. Ensures the encode
// covers the segment (start / restart-at-offset / wait), then streams it. 503 when concurrency-capped,
// timed out, or the session was idle-GC'd (410 for that last one to a client that asked for it).
//
// A stream-COPY segment is not one file: ffmpeg writes a part per source keyframe and a segment is the
// run of parts the playlist grouped under it (hls.ts, "STREAM-COPY mode"). They are streamed back to
// back, which is a valid segment in both containers (TS is a packet stream; an fMP4 segment may hold
// any number of fragments).
export const GET: RequestHandler = async ({ params, url }) => {
	// TS or fMP4 segment, or the fMP4 init section (contract §HLS `fmt=fmp4`).
	const m = params.seg.match(/^seg(\d+)\.(ts|m4s)$/);
	const isInit = params.seg === 'init.mp4';
	if (!m && !isInit) throw error(404);
	if (!verifyMedia('hls', params.sid, url)) throw error(404);
	// At capacity / timed out: a service condition the client should RETRY, not a failure — say when.
	// A stream that no longer exists is not that: no retry brings it back, only a new playlist does. That is
	// a 410, but ONLY to a client that asked for it (`gone=1`, the web pages with hls.js, which would
	// otherwise retry a 503 for a minute). Apple's player takes a 410 for a part to leave out: measured in
	// WebKit, it ran through every remaining part to the end of the film, which then counted as watched.
	const unavailable = () =>
		url.searchParams.get('gone') === '1' && !hlsSessionLive(params.sid)
			? new Response('stream ended', { status: 410 })
			: new Response('segment unavailable', { status: 503, headers: { 'retry-after': '30' } });
	// Federated session: keep the stream marked live + meter the segment bytes (fedmeter.ts). The
	// cap was enforced at the index; an active stream is never cut mid-play.
	const meter = (bytes: number) => {
		const fed = hlsSessionFed(params.sid);
		if (!fed) return;
		noteStream(fed.linkId, fed.key);
		noteServe(fed.linkId, 'hls', bytes);
	};

	if (isInit) {
		const init = await hlsInit(params.sid);
		if (!init) return unavailable();
		meter(init.length);
		return new Response(new Uint8Array(init), { headers: { 'content-type': 'video/mp4', 'cache-control': 'no-store' } });
	}

	const files = await hlsSegment(params.sid, parseInt(m![1], 10));
	if (!files?.length) return unavailable();
	// Open every file BEFORE the first byte goes out: a part that vanished (the rolling cap, a session
	// torn down this instant) is then a clean 503 to retry, not a response cut off half way, and a part
	// a restarted run replaces while we stream keeps the bytes we opened.
	const handles: FileHandle[] = [];
	let bytes = 0;
	try {
		for (const f of files) {
			const h = await open(f, 'r');
			handles.push(h);
			bytes += (await h.stat()).size;
		}
	} catch {
		await Promise.all(handles.map((h) => h.close().catch(() => {})));
		return unavailable();
	}
	meter(bytes);
	async function* body() {
		try {
			for (const h of handles) yield* h.createReadStream();
		} finally {
			// also reached when the client goes away mid-segment: nothing stays open
			await Promise.all(handles.map((h) => h.close().catch(() => {})));
		}
	}
	return new Response(Readable.toWeb(Readable.from(body(), { objectMode: false })) as unknown as ReadableStream, {
		headers: { 'content-type': m![2] === 'm4s' ? 'video/iso.segment' : 'video/mp2t', 'cache-control': 'no-store' }
	});
};
