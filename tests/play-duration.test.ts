/**
 * "The end" is the FILE's end, not the catalog's.
 *
 * Field 2026-12: short creator videos played to the end and still sat in the feed at "80 to 90%".
 * Their sidecar states the published length (5:19) while the file runs shorter (4:31, segments cut
 * out after the fact). The watched threshold, built on the catalog, sat past the last frame; the
 * client marked the video at its real end, then reported the position it was leaving from, and the
 * rewatch rule read that position as "85% through" and took the flag back off.
 *
 * So the source here is a REAL file that is shorter than its sidecar says (12 s catalogued as 20),
 * and the tests replay exactly that sequence through the routes. Skipped where ffmpeg is not on PATH.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { tempEnv, writeChannelVideo } from './helpers';

let haveFfmpeg = true;
try {
	execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' });
} catch {
	haveFfmpeg = false;
}

const env = tempEnv();
process.env.HLS_DIR = path.join(env.base, 'hls'); // the default deployment: live HLS on
const { scan } = await import('../src/lib/server/indexer');
const { addLibrary } = await import('../src/lib/server/libraries');
const { createUser } = await import('../src/lib/server/auth');
const { db } = await import('../src/lib/server/db');
const { getWatch, saveWatch, watchedAtSeconds } = await import('../src/lib/server/watch');
const { playDuration, playDurationById } = await import('../src/lib/server/playduration');
const detailRoute = await import('../src/routes/api/v1/videos/[id]/+server');
const webDetailRoute = await import('../src/routes/api/videos/[id]/+server');
const v1Watch = await import('../src/routes/api/v1/watch/[id]/+server');
const webWatch = await import('../src/routes/api/watch/[id]/+server');
const page = await import('../src/routes/video/[id]/+page.server');

const CATALOG = 20; // what the sidecar says
const REAL = 12; // what the file runs
let user: { id: number; username: string };

const post = (route: { POST: (e: never) => Promise<Response> | Response }, id: string, body: unknown) =>
	route.POST({
		params: { id },
		locals: { user },
		request: new Request('http://h/x', { method: 'POST', body: JSON.stringify(body) })
	} as never);

beforeAll(async () => {
	if (!haveFfmpeg) return;
	addLibrary('Videos', '', 'channels', false);
	for (const id of ['cut', 'cut2', 'cut3']) {
		writeChannelVideo(env.mediaRoot, 'Chan', id, { duration: CATALOG });
		execFileSync('ffmpeg', [
			'-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=160x90:rate=10', '-f', 'lavfi', '-i', 'sine=frequency=440',
			'-t', String(REAL), '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '32k',
			path.join(env.mediaRoot, 'Chan', `${id}.mp4`)
		], { stdio: 'ignore' });
	}
	writeChannelVideo(env.mediaRoot, 'Chan', 'empty', { duration: CATALOG }); // a file no probe can read
	await scan();
	const u = await createUser('owner', 'pw123456');
	user = { id: u.id, username: 'owner' };
});
afterAll(() => env.cleanup());

describe.skipIf(!haveFfmpeg)('the file decides how long a video is', () => {
	it('the probed length replaces the catalog one, in whole seconds, and is never written to the index', async () => {
		expect(await playDurationById('cut')).toBe(REAL);
		expect(await playDuration({ id: 'cut', duration: CATALOG })).toBe(REAL);
		// The catalog keeps the published length: the scan is the only writer of that table.
		expect((db().prepare("SELECT duration FROM videos WHERE id = 'cut'").get() as { duration: number }).duration).toBe(CATALOG);
	});

	it('falls back to the catalog when the file cannot be probed, or is a peer\'s', async () => {
		expect(await playDurationById('empty')).toBe(CATALOG);
		expect(await playDuration({ id: 'fed:abc:xyz', duration: 300, peer_id: 'abc' })).toBe(300);
		expect(await playDurationById('no-such-video')).toBeNull();
	});

	it('every detail response states the real length and builds the threshold on it', async () => {
		const v1 = await (await detailRoute.GET({ params: { id: 'cut' }, locals: { user } } as never)).json();
		expect(v1.duration).toBe(REAL);
		expect(Number.isInteger(v1.duration)).toBe(true); // typed clients decode an integer
		expect(v1.watchedAt).toBeCloseTo(watchedAtSeconds(REAL)!, 6); // 10.8: reachable
		expect(v1.watchedAt).toBeLessThan(REAL);

		const web = await (await webDetailRoute.GET({ params: { id: 'cut' }, locals: { user } } as never)).json();
		expect(web.duration).toBe(REAL);

		const loaded = (await page.load({ params: { id: 'cut' }, locals: { user } } as never)) as {
			video: { duration: number };
			watchedAt: number;
		};
		expect(loaded.video.duration).toBe(REAL);
		expect(loaded.watchedAt).toBeCloseTo(watchedAtSeconds(REAL)!, 6);
	});

	it('THE FIELD SEQUENCE: watched at the real end, then the position reported on leaving, stays watched', async () => {
		// What the catalog length does to it (the bug): 11.9 s of a "20 s" video is 60% through.
		saveWatch(user.id, 'cut', { watched: true });
		saveWatch(user.id, 'cut', { position: 11.9 });
		expect(getWatch(user.id, 'cut')).toEqual({ position: 11.9, watched: false });

		// Through the routes, which judge the position against the file: the TV client's exact writes.
		for (const [route, id] of [[v1Watch, 'cut2'], [webWatch, 'cut3']] as const) {
			await post(route, id, { watched: true });
			await post(route, id, { position: 11.9 });
			expect(getWatch(user.id, id)).toEqual({ position: 0, watched: true });
		}
	});

	it('a position past the REAL threshold marks watched on its own; one short of it resumes', async () => {
		await post(v1Watch, 'cut2', { watched: false });
		await post(v1Watch, 'cut2', { position: 8 });
		expect(getWatch(user.id, 'cut2')).toEqual({ position: 8, watched: false });
		const mid = await (await detailRoute.GET({ params: { id: 'cut2' }, locals: { user } } as never)).json();
		expect(mid.resumePosition).toBe(8);

		await post(v1Watch, 'cut2', { position: 11 }); // past 10.8, far short of the catalog's 18
		expect(getWatch(user.id, 'cut2')).toEqual({ position: 0, watched: true });
	});

	it('writes for one viewer and video land in ARRIVAL order, though only one of them waits on the file', async () => {
		// A position write awaits the real length; an explicit flag does not. Fired back to back, the
		// flag would overtake the position and the stale position would then un-watch the video.
		await post(v1Watch, 'cut2', { watched: false });
		await Promise.all([post(v1Watch, 'cut2', { position: 5.5 }), post(v1Watch, 'cut2', { watched: true })]);
		expect(getWatch(user.id, 'cut2')).toEqual({ position: 0, watched: true });
		// …and the other way round is a rewatch, exactly as sent.
		await Promise.all([post(webWatch, 'cut2', { watched: true }), post(webWatch, 'cut2', { position: 5.5 })]);
		expect(getWatch(user.id, 'cut2')).toEqual({ position: 5.5, watched: false });
	});

	it('a rewatch still flips a watched video back to in-progress (the rule itself is untouched)', async () => {
		await post(v1Watch, 'cut3', { watched: true });
		await post(v1Watch, 'cut3', { position: 6 });
		expect(getWatch(user.id, 'cut3')).toEqual({ position: 6, watched: false });
	});

	it('works with live HLS switched off: the threshold does not depend on the transcoder', async () => {
		vi.resetModules();
		process.env.HLS_DIR = 'off';
		const fresh = await import('../src/lib/server/playduration');
		const hls = await import('../src/lib/server/hls');
		expect(hls.hlsEnabled()).toBe(false);
		expect(await fresh.playDurationById('cut')).toBe(REAL);
		expect(await fresh.playDurationById('empty')).toBe(CATALOG);
	});
});
