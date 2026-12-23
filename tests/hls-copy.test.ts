/**
 * STREAM-COPY HLS sessions (contract §HLS `mode=copy`): video+audio copied untouched, no encode.
 * ffmpeg writes one PART per source keyframe (in every run, wherever it starts) and a playlist segment
 * is a run of consecutive parts, so the playlist states real durations for any GOP structure; a
 * restart is a coarse input seek + an output-side trim at the keyframe's DTS + an offset that puts the
 * packets where the from-zero run does. Every segment's start is read back before it is served.
 * ffmpeg/ffprobe are stubbed here as in hls-adaptive-scale.test.ts (arguments, grouping, the read-back);
 * tests/hls-copy-real.test.ts runs the same thing through the real ffmpeg.
 */
import { describe, it, expect, afterAll, beforeAll, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { tempEnv, writeChannelVideo } from './helpers';

interface FakeProc extends EventEmitter {
	args: string[];
	stdout: PassThrough;
	stderr: PassThrough;
	kill: (sig: string) => boolean;
}
const spawned: FakeProc[] = [];
let vcodec = 'hevc';
let acodec = 'eac3';
// 10.417s GOPs from 0.083 (the field file's cadence), 1200s long → 116 boundaries.
const KEYS: number[] = [];
for (let t = 0.083; t < 1200; t += 10.417) KEYS.push(Number(t.toFixed(3)));
// A real encode's shape: a keyframe every 1.5 s, so a 4 s segment holds three of them.
const SHORT: number[] = [];
for (let t = 0; t < 240; t += 1.5) SHORT.push(t);
const LAG = 0.083; // the reorder delay: a keyframe's DTS trails its PTS by two frames
/** What the keyframe scan's ffprobe prints for a key list (`-of csv=p=1`). */
const scanOut = (keys: number[]) =>
	keys.map((k, i) => `packet,${k.toFixed(6)},${i ? (k - LAG).toFixed(6) : 'N/A'},K__\npacket,${(k + 0.042).toFixed(6)},${(k - LAG + 0.042).toFixed(6)},___`).join('\n') +
	'\nstream,1/1000\nformat,0.000000\n';

vi.mock('node:child_process', async (orig) => {
	const real = await orig<typeof import('node:child_process')>();
	return {
		...real,
		spawn: (_cmd: string, args: string[]) => {
			const p = new EventEmitter() as FakeProc;
			p.args = args;
			p.stdout = new PassThrough();
			p.stderr = new PassThrough();
			p.kill = () => true;
			spawned.push(p);
			return p;
		},
		execFile: (cmd: string, args: string[], _opts: unknown, cb: (e: unknown, r?: unknown) => void) => {
			if (cmd !== 'ffprobe') return cb(new Error('not stubbed'));
			const a = args.join(' ');
			if (a.includes('format=duration')) return cb(null, { stdout: '1200\n', stderr: '' });
			if (a.includes('color_transfer'))
				return cb(null, { stdout: JSON.stringify({ streams: [{ codec_name: vcodec, color_transfer: 'bt709', width: 1280, height: 720 }] }), stderr: '' });
			if (a.includes('packet=pts_time,dts_time,flags'))
				return cb(null, { stdout: scanOut(a.includes('short') ? SHORT : KEYS), stderr: '' });
			if (a.includes('stream=index,codec_name'))
				return cb(null, { stdout: JSON.stringify({ streams: [{ index: 1, codec_name: acodec }] }), stderr: '' });
			return cb(null, { stdout: JSON.stringify({ streams: [] }), stderr: '' }); // default-audio probe: one track
		}
	};
});

const env = tempEnv();
process.env.HLS_DIR = path.join(env.base, 'hls');
const { scan } = await import('../src/lib/server/indexer');
const { addLibrary } = await import('../src/lib/server/libraries');
const { startHlsSession, hlsSegment, copyBoundaries, copySegments, copySeek, parseKeyScan, tsStartPts, copyEligible, sourceCodecs } =
	await import('../src/lib/server/hls');

const ep2Path = path.join(env.mediaRoot, 'Shows/Kingdom', 'ep2.mp4');
const sid = (playlist: string) => /\/hls\/s\/([0-9a-f]+)\//.exec(playlist)![1];
const extinf = (playlist: string) => [...playlist.matchAll(/#EXTINF:([\d.]+),/g)].map((m) => Number(m[1]));
const arg = (p: FakeProc, flag: string, nth = 0) => {
	let i = -1;
	for (let k = 0; k <= nth; k++) i = p.args.indexOf(flag, i + 1);
	return i >= 0 ? p.args[i + 1] : undefined;
};

beforeAll(async () => {
	writeChannelVideo(env.mediaRoot, 'Shows/Kingdom', 'ep1');
	writeChannelVideo(env.mediaRoot, 'Shows/Kingdom', 'ep2');
	writeChannelVideo(env.mediaRoot, 'Shows/Kingdom', 'ep3');
	writeChannelVideo(env.mediaRoot, 'Shows/Kingdom', 'short1');
	writeChannelVideo(env.mediaRoot, 'Shows/Kingdom', 'short2');
	writeChannelVideo(env.mediaRoot, 'Shows/Kingdom', 'short3');
	addLibrary('Shows', 'Shows', 'channels', false);
	await scan();
});
afterAll(() => env.cleanup());

describe('copy segments: OUR grouping of the per-keyframe parts', () => {
	it('a segment starts at every keyframe at least SEG after the previous start', () => {
		expect(copyBoundaries([0, 1, 2, 3, 4, 5, 6, 7, 8, 9], 4)).toEqual([0, 4, 8]);
		expect(copyBoundaries([0.083, 10.5, 20.917, 31.333], 4)).toEqual([0.083, 10.5, 20.917, 31.333]);
		expect(copyBoundaries([], 4)).toEqual([]);
	});
	it('each segment is the parts from its keyframe to the next segment’s, whatever the GOP', () => {
		// irregular GOPs: three keyframes in the first segment, one in the second, two in the last
		expect(copySegments([0, 1.3, 2.1, 7.5, 14.8, 16], Infinity, 4)).toEqual({ bounds: [0, 7.5, 14.8], partAt: [0, 3, 4, 6] });
		// long GOPs: one part per segment
		expect(copySegments([0, 10, 20], Infinity, 4).partAt).toEqual([0, 1, 2, 3]);
		// keyframes past the stream's real end start no segment, but their parts still belong to the last one
		expect(copySegments([0, 5, 10, 15], 12, 4)).toEqual({ bounds: [0, 5, 10], partAt: [0, 1, 2, 4] });
	});
});

describe('the keyframe scan', () => {
	it('keeps keyframes in file order with their DTS, the stream time base and the start time', () => {
		const s = parseKeyScan(
			'packet,1.483000,1.400000,K__,\npacket,1.608000,1.441000,___,\npacket,2.816000,2.733000,K__\n' +
				'program,stream,1/90000\nstream,1/90000\nformat,1.460000\n'
		)!;
		expect(s).toEqual({ keys: [1.483, 2.816], dts: [1.4, 2.733], end: 2.816, tb: [1, 90000], start: 1.46 });
	});
	it('a keyframe with no DTS keeps null, one with no PTS is not a cut point, a non-rising one is skipped', () => {
		const s = parseKeyScan('packet,0.000000,N/A,K__\npacket,N/A,0.040000,K__\npacket,0.000000,0.010000,K__\npacket,2.000000,1.900000,K__\nstream,1/1000\nformat,0.000000\n')!;
		expect(s.keys).toEqual([0, 2]);
		expect(s.dts).toEqual([null, 1.9]);
	});
	it('nothing usable is a failed scan', () => expect(parseKeyScan('stream,1/1000\nformat,0.000000\n')).toBeNull());
});

/** One TS packet that starts a video PES with this PTS: what the head of a real part looks like to `tsStartPts`. */
function tsPart(seconds: number): Buffer {
	const b = Buffer.alloc(188 * 3, 0xff);
	// a PAT-like table packet first (payload unit start, no PES start code), as in a real part
	b[0] = 0x47; b[1] = 0x40; b[2] = 0x00; b[3] = 0x10; b[4] = 0x00; b[5] = 0x00; b[6] = 0xb0;
	const o = 188;
	const pts = Math.round(seconds * 90000);
	b[o] = 0x47; b[o + 1] = 0x41; b[o + 2] = 0x00; b[o + 3] = 0x10;
	b.set([0, 0, 1, 0xe0, 0, 0, 0x80, 0x80, 5], o + 4);
	b[o + 13] = 0x21 | ((Math.floor(pts / 2 ** 30) & 7) << 1);
	b[o + 14] = Math.floor(pts / 2 ** 22) & 0xff;
	b[o + 15] = ((Math.floor(pts / 2 ** 15) & 0x7f) << 1) | 1;
	b[o + 16] = Math.floor(pts / 2 ** 7) & 0xff;
	b[o + 17] = ((pts & 0x7f) << 1) | 1;
	b[o + 188] = 0x47;
	return b;
}

describe('stream-copy HLS session', () => {
	it('states the REAL segment durations and plays from the start with no seek and no encoder', async () => {
		const s = (await startHlsSession('ep1', null, null, true))!;
		const d = extinf(s.playlist);
		expect(d.length).toBe(KEYS.length);
		expect(d[0]).toBeCloseTo(10.417, 3);
		expect(d[1]).toBeCloseTo(10.417, 3);
		expect(s.playlist).toContain('#EXT-X-TARGETDURATION:11');
		// The last segment ends where the DATA ends (the scan's last packet), not at the declared duration.
		const last = KEYS[KEYS.length - 1];
		expect(d[d.length - 1]).toBeCloseTo(last + 0.042 + 0.1 - last, 2);
		void hlsSegment(sid(s.playlist), 0);
		const p = spawned.at(-1)!;
		expect(p.args).toContain('copy');
		expect(p.args).toContain('-sn');
		expect(p.args).not.toContain('libx264');
		expect(p.args).not.toContain('-force_key_frames');
		expect(p.args).not.toContain('-ss'); // from the top: nothing to seek or trim
		// One PART per source keyframe, whatever the GOP: the muxer's own segment length is a millisecond.
		expect(arg(p, '-hls_time')).toBe('0.001');
		expect(arg(p, '-hls_list_size')).toBe('1');
		expect(arg(p, '-hls_segment_filename')).toMatch(/p%06d\.ts$/);
		// Every run sits on the same offset timeline, the from-zero one included.
		expect(arg(p, '-output_ts_offset')).toBe('10');
		// A copy runs at disk speed: the ahead-throttle rides its progress feed, which must report
		// often (production 2026-09-21: the 5s tick alone let copies fill the transcode volume).
		expect(p.args).toContain('-stats_period');
		expect(p.args[p.args.indexOf('-stats_period') + 1]).toBe('0.1');
		expect(arg(p, '-start_number')).toBe('0');
	});

	it('fMP4 copy (fmt=fmp4): CMAF segments, an init section, and HEVC tagged hvc1 for Apple', async () => {
		const s = (await startHlsSession('ep2', null, null, true, new Set(['h264', 'hevc']), true, true))!;
		expect(s.playlist).toContain('#EXT-X-VERSION:7');
		expect(s.playlist).toMatch(/#EXT-X-MAP:URI="\/hls\/s\/[0-9a-f]+\/init\.mp4\?/);
		expect(s.playlist).toContain('seg00000.m4s');
		expect(s.playlist).not.toContain('.ts?');
		void hlsSegment(sid(s.playlist), 0);
		const p = spawned.at(-1)!;
		expect(p.args).toContain('copy');
		expect(arg(p, '-hls_segment_type')).toBe('fmp4');
		expect(arg(p, '-hls_fmp4_init_filename')).toBe('init.mp4');
		expect(arg(p, '-tag:v')).toBe('hvc1'); // the stub's source is HEVC
		expect(arg(p, '-hls_segment_filename')).toMatch(/p%06d\.m4s$/);
		// Fragments any run can produce: absolute decode times, no per-fragment index, no edit list.
		const opts = arg(p, '-hls_segment_options')!;
		for (const o of ['frag_discont', 'skip_sidx', 'use_editlist=0', 'avoid_negative_ts=make_non_negative']) expect(opts).toContain(o);
		expect(p.args).not.toContain('-bsf:a'); // the stub's audio is E-AC-3: only AAC needs the ADTS repack
	});

	/** The fake ffmpegs never exit, and the copy POOL (HLS_MAX_COPY_SESSIONS = 4) is what gates a spawn at
	 *  segment time: end every earlier one so each case below gets its own process to inspect. Ended the
	 *  way a KILLED ffmpeg ends (no exit code): a clean exit claims the run reached the end of the file,
	 *  and the server then checks the parts it must have written. */
	const drainPool = () => { for (const p of spawned) p.emit('close', null); };

	it('copya narrows the AUDIO allowlist: the video is copied, the excluded audio is encoded to AAC', async () => {
		drainPool();
		// A phone with no E-AC-3 decoder asks copya=aac,mp3 for the stub's HEVC + E-AC-3 source.
		const s = (await startHlsSession('ep2', null, null, true, new Set(['h264', 'hevc']), true, false, false, new Set(['aac', 'mp3'])))!;
		expect(extinf(s.playlist).length).toBeGreaterThan(100); // still a COPY session: real keyframe boundaries
		void hlsSegment(sid(s.playlist), 0);
		const p = spawned.at(-1)!;
		expect(arg(p, '-c:v')).toBe('copy');
		expect(arg(p, '-c:a')).toBe('aac');
		expect(p.args).not.toContain('libx264');
		expect(p.args).toContain('-sn');
	});

	it('without copya (or with the codec allowed) the audio rides untouched', async () => {
		drainPool();
		const s = (await startHlsSession('ep2', null, null, true, null, true, false, false, new Set(['eac3', 'aac'])))!;
		void hlsSegment(sid(s.playlist), 0);
		const p = spawned.at(-1)!;
		expect(arg(p, '-c:v')).toBe('copy');
		expect(arg(p, '-c:a')).toBe('copy');
	});

	it('an audio codec TS cannot carry (DTS) no longer forces a video encode: copy video, AAC audio', async () => {
		acodec = 'dts';
		drainPool();
		try {
			expect(await copyEligible('ep2', null)).toBe(true); // the descriptor says "copy" — video decides
			// A fresh session: the probe cache is keyed on path+mtime, so bump the file's mtime.
			const { utimesSync } = await import('node:fs');
			const when = new Date(Date.now() + 5000);
			utimesSync(ep2Path, when, when);
			const s = (await startHlsSession('ep2', null, null, true, null, true))!;
			void hlsSegment(sid(s.playlist), 0);
			const p = spawned.at(-1)!;
			expect(arg(p, '-c:v')).toBe('copy');
			expect(arg(p, '-c:a')).toBe('aac');
		} finally {
			acodec = 'eac3';
		}
	});

	it('sourceCodecs reports the probed pair for the descriptor', async () => {
		expect(await sourceCodecs('ep2')).toEqual({ video: 'hevc', audio: expect.any(String) });
	});

	it('restarts at a far segment ON its keyframe: coarse seek, trim at the DTS, the from-zero timeline', async () => {
		drainPool();
		const s = (await startHlsSession('ep2', null, null, true))!;
		void hlsSegment(sid(s.playlist), 0);
		const first = spawned.at(-1)!;
		void hlsSegment(sid(s.playlist), 40); // far beyond CATCHUP → restart at segment 40
		const p = spawned.at(-1)!;
		expect(p).not.toBe(first);
		const dts = KEYS[40] - LAG; // this segment's keyframe, where ffmpeg's copy start test looks
		const inSeek = Number((dts - 20).toFixed(3)); // on the stream's millisecond tick
		expect(Number(arg(p, '-ss', 0))).toBeCloseTo(inSeek, 6); // coarse INPUT seek (before -i)
		expect(Number(arg(p, '-ss', 1))).toBeCloseTo(dts - 0.0002 - inSeek, 6); // OUTPUT trim, a hair before the DTS
		// what ffmpeg subtracts (the trim rounded to the tick) is added back, plus the constant offset:
		// the keyframe's DTS lands at dts + 10, exactly where the from-zero run puts it
		expect(Number(arg(p, '-output_ts_offset'))).toBeCloseTo(dts + 10, 6);
		expect(arg(p, '-start_number')).toBe('40'); // 10 s GOPs: one part per segment, so part 40
		expect(p.args.indexOf('-i')).toBeGreaterThan(p.args.indexOf('-ss')); // input seek precedes -i
	});

	it('copySeek: a keyframe without a DTS, or at the very start, runs from the top', () => {
		const scan = { keys: [0, 0.05, 30], dts: [null, null, 29.9], end: 40, tb: [1, 1000] as [number, number], start: 0 };
		expect(copySeek({ scan, partAt: [0, 1, 2, 3] }, 0)).toEqual({ pre: [], post: ['-output_ts_offset', '10'], first: 0 });
		expect(copySeek({ scan, partAt: [0, 1, 2, 3] }, 1).first).toBe(0);
		expect(copySeek({ scan, partAt: [0, 1, 2, 3] }, 2).first).toBe(2);
	});

	it('copySeek: a container that does not start at zero (MPEG-TS) and a 90 kHz tick', () => {
		const scan = { keys: [1.483, 61.483], dts: [1.4, 61.4], end: 95, tb: [1, 90000] as [number, number], start: 1.46 };
		const r = copySeek({ scan, partAt: [0, 1, 2] }, 1);
		// ffmpeg seeks to (-ss + start time): 41.4 s absolute, 20 s before the keyframe's DTS
		expect(Number(r.pre[1])).toBeCloseTo(41.4 - 1.46, 6);
		// the keyframe's DTS, relative to the file's start, on the offset timeline
		const cut = Math.round((61.4 - 0.0002 - 41.4) * 90000) / 90000;
		expect(Number(r.post[3])).toBeCloseTo(cut + (41.4 - 1.46) + 10, 5);
		expect(r.first).toBe(1);
	});

	it('SHORT GOPs: a segment is several parts, served only once ALL of them exist, and a restart names its part', async () => {
		drainPool();
		const s = (await startHlsSession('short1', null, null, true))!;
		// keyframes every 1.5 s → a segment every third keyframe (4.5 s), not one per keyframe and not a 4 s grid
		const d = extinf(s.playlist);
		expect(d.length).toBe(Math.ceil(SHORT.length / 3));
		expect(d[0]).toBeCloseTo(4.5, 3);
		const id = sid(s.playlist);
		const pending = hlsSegment(id, 0);
		const p = spawned.at(-1)!;
		const dir = path.dirname(arg(p, '-hls_segment_filename')!);
		const part = (k: number, pts = SHORT[k] + 10 + 1.4) => writeFileSync(path.join(dir, `p${String(k).padStart(6, '0')}.ts`), tsPart(pts));
		part(0);
		part(1);
		const early = await Promise.race([pending, new Promise((r) => setTimeout(() => r('waiting'), 250))]);
		expect(early).toBe('waiting'); // two of three parts are not a segment
		part(2);
		expect((await pending)!.map((f) => path.basename(f))).toEqual(['p000000.ts', 'p000001.ts', 'p000002.ts']);
		// a far seek restarts at the segment's FIRST part: segment 40 = keyframe 120
		void hlsSegment(id, 40);
		const far = spawned.at(-1)!;
		expect(far).not.toBe(p);
		expect(arg(far, '-start_number')).toBe('120');
		expect(Number(arg(far, '-output_ts_offset'))).toBeCloseTo(SHORT[120] - LAG + 10, 6);
	});

	it('a run that reaches the END of the file without its last keyframe’s part retires the file', async () => {
		drainPool();
		const s = (await startHlsSession('short3', null, null, true))!;
		void hlsSegment(sid(s.playlist), 0);
		expect(await copyEligible('short3', null)).toBe(true);
		spawned.at(-1)!.emit('close', 0); // "done", yet no part for the last keyframe was written
		expect(await copyEligible('short3', null)).toBe(false);
		expect(await hlsSegment(sid(s.playlist), 0)).toBeNull();
	});

	it('a segment that does not start on its keyframe is never served: the file is retired from copy mode', async () => {
		drainPool();
		const s = (await startHlsSession('short2', null, null, true))!;
		const id = sid(s.playlist);
		void hlsSegment(id, 0);
		const dir = path.dirname(arg(spawned.at(-1)!, '-hls_segment_filename')!);
		const part = (k: number, pts: number) => writeFileSync(path.join(dir, `p${String(k).padStart(6, '0')}.ts`), tsPart(pts));
		for (const k of [0, 1, 2]) part(k, SHORT[k] + 11.4);
		expect(await hlsSegment(id, 0)).toHaveLength(3); // starts at 0 + offset + the TS muxer's lead
		// segment 1 should start at keyframe 3 (4.5 s); the files hold keyframe 4's picture there
		for (const k of [3, 4, 5]) part(k, SHORT[k + 1] + 11.4);
		expect(await copyEligible('short2', null)).toBe(true);
		expect(await hlsSegment(id, 1)).toBeNull();
		expect(await hlsSegment(id, 0)).toBeNull(); // the whole session is gone
		expect(await copyEligible('short2', null)).toBe(false); // the descriptor stops offering a copy
		const again = (await startHlsSession('short2', null, null, true))!;
		expect(extinf(again.playlist)[0]).toBe(4); // and the next session encodes
	});

	it('tsStartPts reads the first VIDEO PES of a part, past the tables', () => {
		expect(tsStartPts(tsPart(11.4))).toBeCloseTo(11.4, 4);
		expect(tsStartPts(tsPart(95000))).toBeCloseTo(95000, 3); // past 2^32 ticks
		expect(tsStartPts(Buffer.alloc(188 * 2, 0xff))).toBeNull(); // not a TS head
	});

	it('refuses a segment past the last real boundary', async () => {
		const s = (await startHlsSession('ep2', null, null, true))!;
		expect(await hlsSegment(sid(s.playlist), KEYS.length + 5)).toBeNull();
	});

	it('never reuses a copy session for an encode request (they address different segments)', async () => {
		const a = (await startHlsSession('ep1', null, null, true))!;
		const b = (await startHlsSession('ep1', null, null, false))!;
		expect(sid(a.playlist)).not.toBe(sid(b.playlist));
		expect(extinf(b.playlist)[0]).toBe(4); // the encode grid
	});

	it('silently encodes when the codecs cannot ride in TS', async () => {
		vcodec = 'vp9'; // probes are cached per file, so this must be a file not probed yet
		const s = (await startHlsSession('ep3', null, null, true))!;
		expect(extinf(s.playlist)[0]).toBe(4);
		void hlsSegment(sid(s.playlist), 0);
		expect(spawned.at(-1)!.args).toContain('libx264');
		vcodec = 'hevc';
	});
});
