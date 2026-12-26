/**
 * Stream copy END TO END with the REAL ffmpeg/ffprobe, on the kind of source that broke it.
 *
 * Field 2026-12: an offline film ended at "about 70%" with no error anywhere. The playlist was built
 * on the assumption that ffmpeg's hls muxer cuts at the first keyframe at least `hls_time` after the
 * PREVIOUS cut; it really cuts on a grid counted from the run's first packet. The two agree when the
 * GOP is at least a segment long or divides it exactly, which is what every earlier test used (this
 * file's sibling generates a 4 s GOP for a 4 s segment). On a real encode, with scene-cut GOPs of any
 * length, ffmpeg wrote more files than the playlist listed and the last 20 to 40% was never served.
 *
 * So the source here has IRREGULAR keyframes and B-frames, and the tests ask the only questions that
 * matter: is every frame of the file in what the playlist serves, exactly once, on one timeline, and
 * is that still true for a session that starts in the middle (a seek, a resumed download)?
 * Skipped where ffmpeg is not on PATH.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, writeFileSync, statSync, readdirSync, existsSync } from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import { tempEnv, writeChannelVideo } from './helpers';

let haveFfmpeg = true;
try {
	execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' });
} catch {
	haveFfmpeg = false;
}

const env = tempEnv();
process.env.HLS_DIR = path.join(env.base, 'hls');
const { scan } = await import('../src/lib/server/indexer');
const { addLibrary } = await import('../src/lib/server/libraries');
const { createUser } = await import('../src/lib/server/auth');
const { copyBoundaries, copyEligible } = await import('../src/lib/server/hls');
const indexRoute = await import('../src/routes/hls/v/[id]/index.m3u8/+server');
const segRoute = await import('../src/routes/hls/s/[sid]/[seg]/+server');

const SEG = 4; // HLS_SEGMENT_SEC's default
const TOL = 0.003;
let user: { id: number; username: string };
/** The source's video packets (pts, sorted) and keyframes (pts, file order), read independently of the server. */
let srcPts: number[] = [];
let srcKeys: number[] = [];
/** Where ffprobe says the file starts. NOT a constant: for the same file ffprobe 7.1 answers with
 *  the audio's priming frame (-0.023) and ffprobe 8 with 0. The server's scan stores what its
 *  ffprobe says, so a scan planted by a test has to carry the same answer. */
let srcStart = 0;
const work = path.join(env.base, 'probe');

const probe = (args: string[]) => execFileSync('ffprobe', ['-v', 'error', ...args], { encoding: 'utf8', maxBuffer: 64 << 20 });
/** Video packet timestamps of a media file, sorted. */
function videoPts(file: string): number[] {
	return probe(['-select_streams', 'V:0', '-show_entries', 'packet=pts_time', '-of', 'csv=p=0', file])
		.split('\n').map((l) => l.split(',')[0].trim()).filter((v) => v !== '' && v !== 'N/A').map(Number)
		.sort((a, b) => a - b);
}
function audioPackets(file: string): number {
	return probe(['-select_streams', 'a:0', '-show_entries', 'packet=pts_time', '-of', 'csv=p=0', file])
		.split('\n').filter((l) => l.trim() !== '').length;
}

beforeAll(async () => {
	if (!haveFfmpeg) return;
	mkdirSync(work, { recursive: true });
	const sample = path.join(env.base, 'irregular.mkv');
	// 40 s, 24 fps, B-frames, keyframes ONLY where forced: GOPs from 0.4 s to 7.5 s, none of them 4 s.
	execFileSync('ffmpeg', [
		'-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=24', '-f', 'lavfi', '-i', 'sine=frequency=440',
		'-t', '40', '-c:v', 'libx264', '-bf', '3', '-g', '600', '-keyint_min', '600', '-sc_threshold', '0',
		'-force_key_frames', '0,1.3,2.1,7.5,9,9.4,14.8,16,21.25,22,22.5,30,33.3,34',
		'-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '64k', sample
	], { stdio: 'ignore' });
	addLibrary('Videos', '', 'channels', false);
	for (const id of ['irr', 'irr2', 'bad', 'bad2']) {
		writeChannelVideo(env.mediaRoot, 'ChanA', id);
		copyFileSync(sample, path.join(env.mediaRoot, 'ChanA', `${id}.mp4`)); // MKV bytes; the probe reads content
	}
	await scan();
	const u = await createUser('owner', 'pw123456');
	user = { id: u.id, username: 'owner' };
	srcPts = videoPts(sample);
	srcKeys = probe(['-select_streams', 'V:0', '-show_entries', 'packet=pts_time,flags', '-of', 'csv=p=0', sample])
		.split('\n').filter((l) => l.includes('K')).map((l) => Number(l.split(',')[0]));
	srcStart = Number(probe(['-show_entries', 'format=start_time', '-of', 'csv=p=0', sample]).trim()) || 0;
});
afterAll(() => env.cleanup());

const call = (route: { GET: (e: never) => Promise<Response> | Response }, params: Record<string, string>, u: string) =>
	route.GET({
		params,
		url: new URL(u),
		request: new Request(u),
		cookies: { get: () => undefined },
		locals: { user },
		getClientAddress: () => '127.0.0.1'
	} as never);

interface Play {
	fmp4: boolean;
	sid: string;
	sig: string;
	names: string[];
	durations: number[];
	text: string;
}
/** A copy playlist for `id`, the way a client asks for one. */
async function mint(id: string, fmp4: boolean): Promise<Play> {
	const u = new URL(`http://h/hls/v/${id}/index.m3u8?mode=copy&copyv=h264,hevc` + (fmp4 ? '&fmt=fmp4' : ''));
	const res = await call(indexRoute, { id }, u.toString());
	expect(res.status).toBe(200);
	const text = await res.text();
	const segs = [...text.matchAll(/#EXTINF:([\d.]+),\n\/hls\/s\/([0-9a-f]+)\/(seg\d+\.(?:ts|m4s))\?(\S+)/g)];
	return {
		fmp4,
		text,
		sid: segs[0]?.[2] ?? '',
		sig: segs[0]?.[4] ?? '',
		names: segs.map((m) => m[3]),
		durations: segs.map((m) => Number(m[1]))
	};
}
async function fetchSeg(p: Play, name: string): Promise<Buffer> {
	const res = await call(segRoute, { sid: p.sid, seg: name }, `http://h/hls/s/${p.sid}/${name}?${p.sig}`);
	expect(res.status, `${name} of session ${p.sid}`).toBe(200);
	return Buffer.from(await res.arrayBuffer());
}
let n = 0;
/** Bytes a player would hold for these segments, as a file ffprobe can read. */
function asFile(p: Play, init: Buffer | null, segs: Buffer[]): string {
	const f = path.join(work, `out${n++}.${p.fmp4 ? 'mp4' : 'ts'}`);
	writeFileSync(f, Buffer.concat(init ? [init, ...segs] : segs));
	return f;
}

describe.skipIf(!haveFfmpeg)('stream copy of an irregular-GOP file, real ffmpeg', () => {
	for (const fmp4 of [true, false]) {
		const label = fmp4 ? 'fMP4' : 'MPEG-TS';

		it(`${label}: the playlist serves EVERY frame of the file, once, each segment where it says`, async () => {
			const bounds = copyBoundaries(srcKeys, SEG);
			// the source is the case that matters: several keyframes inside most segments
			expect(srcKeys.length).toBeGreaterThan(bounds.length + 4);
			const p = await mint('irr', fmp4);
			expect(p.names.length).toBe(bounds.length);
			p.durations.slice(0, -1).forEach((d, i) => expect(d).toBeCloseTo(bounds[i + 1] - bounds[i], 2));
			expect(p.durations.reduce((a, b) => a + b, 0)).toBeGreaterThan(39);

			const init = fmp4 ? await fetchSeg(p, 'init.mp4') : null;
			const segs: Buffer[] = [];
			for (const name of p.names) segs.push(await fetchSeg(p, name));

			// 1. everything, in playlist order: the same frames as the source, on one shifted timeline
			const all = videoPts(asFile(p, init, segs));
			expect(all.length).toBe(srcPts.length);
			const shift = all[0] - srcPts[0];
			all.forEach((t, i) => expect(Math.abs(t - shift - srcPts[i])).toBeLessThan(TOL));
			expect(audioPackets(asFile(p, init, segs))).toBeGreaterThan(1500); // ~43 packets/s of AAC for 40 s

			// 2. each segment alone starts on the keyframe the playlist promised
			for (let i = 0; i < segs.length; i++) {
				const pts = videoPts(asFile(p, init, [segs[i]]));
				expect(Math.abs(pts[0] - shift - bounds[i]), `segment ${i} starts at its keyframe`).toBeLessThan(TOL);
			}
		}, 120_000);

		it(`${label}: a session that STARTS in the middle serves the same segments (seek / resumed download)`, async () => {
			const bounds = copyBoundaries(srcKeys, SEG);
			// The reference: a session read from the top.
			const a = await mint('irr2', fmp4);
			const initA = fmp4 ? await fetchSeg(a, 'init.mp4') : null;
			const ref: number[][] = [];
			for (const name of a.names) ref.push(videoPts(asFile(a, initA, [await fetchSeg(a, name)])));
			const shift = ref[0][0] - srcPts[0];

			// A new session whose FIRST request is far in: ffmpeg starts there, not at zero.
			const b = await mint('irr2', fmp4);
			expect(b.sid).not.toBe(a.sid);
			const from = 3;
			const got: Buffer[] = [];
			for (const name of b.names.slice(from)) got.push(await fetchSeg(b, name));
			// The init is whatever run wrote one first; a player keeps the one it fetched at the start.
			const initB = fmp4 ? await fetchSeg(b, 'init.mp4') : null;
			for (let i = 0; i < got.length; i++) {
				// read with the OTHER session's init: timestamps must not depend on which run made the init
				const pts = videoPts(asFile(b, initA ?? initB, [got[i]]));
				expect(pts.length, `segment ${from + i}: same frames as the from-zero run`).toBe(ref[from + i].length);
				pts.forEach((t, j) => expect(Math.abs(t - ref[from + i][j])).toBeLessThan(TOL));
				expect(Math.abs(pts[0] - shift - bounds[from + i])).toBeLessThan(TOL);
			}
			// ...and going back to the start of that session restarts once more and still lines up.
			const head = videoPts(asFile(b, initA ?? initB, [await fetchSeg(b, b.names[0])]));
			expect(head.length).toBe(ref[0].length);
			head.forEach((t, j) => expect(Math.abs(t - ref[0][j])).toBeLessThan(TOL));
		}, 120_000);
	}

	/** Plant a keyframe scan for `id` (as if ffmpeg and the scan saw the file differently), then read
	 *  its copy playlist's segments until the server refuses one. Returns the index it refused (-1 = none). */
	async function refusedAt(id: string, keys: number[], fmp4: boolean): Promise<number> {
		const abs = path.join(env.mediaRoot, 'ChanA', `${id}.mp4`);
		const key = `${abs}:${statSync(abs).mtimeMs}`;
		const dir = path.join(env.base, 'keyframes');
		mkdirSync(dir, { recursive: true });
		const lag = 2 / 24;
		writeFileSync(
			path.join(dir, crypto.createHash('sha1').update('v2|' + key).digest('hex') + '.json'),
			JSON.stringify({ keys, dts: keys.map((k, i) => (i ? k - lag : null)), end: srcPts[srcPts.length - 1], tb: [1, 1000], start: srcStart })
		);
		expect(await copyEligible(id, null)).toBe(true);
		const p = await mint(id, fmp4);
		expect(p.names.length).toBe(copyBoundaries(keys, SEG).length);
		let at = -1;
		for (let i = 0; i < p.names.length && at < 0; i++) {
			const res = await call(segRoute, { sid: p.sid, seg: p.names[i] }, `http://h/hls/s/${p.sid}/${p.names[i]}?${p.sig}`);
			await res.arrayBuffer();
			if (res.status !== 200) {
				expect(res.status).toBe(503);
				at = i;
			}
		}
		// The session is gone, the descriptor stops offering a copy, and the next playlist is an encode.
		expect(await copyEligible(id, null)).toBe(false);
		const again = await mint(id, fmp4);
		expect(again.sid).not.toBe(p.sid);
		expect(again.durations[0]).toBe(4);
		expect(again.text).not.toContain('EXT-X-MAP');
		expect(existsSync(path.join(env.base, 'hls')) && readdirSync(path.join(env.base, 'hls')).some((d) => d.includes(p.sid))).toBe(false);
		return at;
	}

	it('a scan that MISSES a keyframe (ffmpeg writes more parts than the playlist knows) is refused, then encoded', async () => {
		// Every part after the missing keyframe would be one keyframe late: the silent corruption this guards.
		// Never past the segment the keyframe belongs to (this file is short enough for the end-of-run
		// count to catch it even sooner).
		const at = await refusedAt('bad', srcKeys.filter((_, i) => i !== 4), false);
		expect(at).toBeGreaterThanOrEqual(0);
		expect(at).toBeLessThanOrEqual(2);
	}, 120_000);

	it('a segment that does not START where the playlist says is refused, and nothing after it is served', async () => {
		// Same count of keyframes, one of them 0.2 s off: only the read-back of each segment's start can see it.
		const keys = srcKeys.map((k, i) => (i === 3 ? k + 0.2 : k));
		expect(copyBoundaries(keys, SEG)[1]).toBeCloseTo(srcKeys[3] + 0.2, 3); // it IS a segment start
		expect(await refusedAt('bad2', keys, true)).toBe(1); // segment 0 was fine and was served
	}, 120_000);
});
