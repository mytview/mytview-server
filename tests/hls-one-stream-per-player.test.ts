/**
 * One stream per player (contract §HLS, `player` and `gone`).
 *
 * Field 2026-12-31: changing the language of a film took three seconds in a browser, and the next change
 * about five. A browser cannot change the sound track inside a file, so every change is a new stream, and
 * the one just left went on being encoded beside it, holding one of the few encoder slots. A player that
 * says who it is (`player=`) now has the stream it left ended by the server. The page also learns when its
 * stream is over (`gone=1` → 410), where it used to retry a 503 for a minute.
 *
 * What must not happen is as important: another viewer's stream ended, or a player that asks twice for the
 * track it is playing (browsers do) ending its own. ffmpeg/ffprobe are stubbed; the routes are the real ones.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import path from 'node:path';
import { tempEnv, writeChannelVideo } from './helpers';

interface FakeProc extends EventEmitter {
	args: string[];
	stdout: PassThrough;
	stderr: PassThrough;
	killed: string[];
	kill: (sig: string) => boolean;
}
const encoders: FakeProc[] = [];

vi.mock('node:child_process', async (orig) => {
	const real = await orig<typeof import('node:child_process')>();
	return {
		...real,
		spawn: (_cmd: string, args: string[]) => {
			const p = new EventEmitter() as FakeProc;
			Object.assign(p, { args, stdout: new PassThrough(), stderr: new PassThrough(), killed: [] });
			p.kill = (sig: string) => (p.killed.push(sig), true);
			encoders.push(p);
			return p;
		},
		execFile: (cmd: string, args: string[], _opts: unknown, cb: (e: unknown, r?: unknown) => void) => {
			if (cmd !== 'ffprobe') return cb(new Error('not stubbed'));
			const a = args.join(' ');
			if (a.includes('format=duration')) return cb(null, { stdout: '600\n', stderr: '' });
			// Three sound tracks: Italian (the default), Spanish, English.
			const audio = [1, 2, 3].map((index) => ({
				index,
				codec_name: 'aac',
				codec_type: 'audio',
				channels: 2,
				disposition: { default: index === 1 ? 1 : 0 },
				tags: { language: ['ita', 'spa', 'eng'][index - 1] }
			}));
			const video = [{ index: 0, codec_name: 'hevc', codec_type: 'video', width: 1280, height: 720 }];
			const streams = /-select_streams a\b/.test(a) ? audio : /-select_streams V/i.test(a) ? video : [];
			return cb(null, { stdout: JSON.stringify({ streams }), stderr: '' });
		}
	};
});

const env = tempEnv();
process.env.HLS_DIR = path.join(env.base, 'hls');
const { scan } = await import('../src/lib/server/indexer');
const { addLibrary } = await import('../src/lib/server/libraries');
const { createUser } = await import('../src/lib/server/auth');
const { hlsSessionLive } = await import('../src/lib/server/hls');
const { newPlayerId } = await import('../src/lib/hlsPlayer');
const playlistRoute = await import('../src/routes/hls/v/[id]/index.m3u8/+server');
const partRoute = await import('../src/routes/hls/s/[sid]/[seg]/+server');

let user: { id: number; username: string };
beforeAll(async () => {
	writeChannelVideo(env.mediaRoot, 'Films/One', 'film');
	writeChannelVideo(env.mediaRoot, 'Films/Two', 'other');
	addLibrary('Films', 'Films', 'channels', false);
	await scan();
	user = { id: (await createUser('owner', 'pw123456')).id, username: 'owner' };
});
afterAll(() => env.cleanup());
// Every test starts with free encoder slots: whatever was running is reported as ended.
beforeEach(() => {
	for (const p of encoders.splice(0)) p.emit('close', null);
});

const call = (route: { GET: (e: never) => Promise<Response> | Response }, params: Record<string, string>, at: string) => {
	const url = new URL(at, 'http://h');
	return route.GET({
		params,
		url,
		request: new Request(url),
		cookies: { get: () => undefined },
		locals: { user },
		getClientAddress: () => '127.0.0.1'
	} as never);
};

interface Stream {
	sid: string;
	parts: string[];
}
/** What a player does to start: the playlist, with the addresses of its parts. */
async function playlist(query: string, id = 'film'): Promise<Stream> {
	const res = await call(playlistRoute, { id }, `/hls/v/${id}/index.m3u8${query}`);
	expect(res.status).toBe(200);
	const parts = (await res.text()).split('\n').filter((l) => l.startsWith('/hls/s/'));
	expect(parts.length).toBe(150); // 600 s in parts of 4
	return { sid: parts[0].split('/')[3], parts };
}
/** Ask for one part. The stand-in encoder never writes one, so the answer comes only when the stream ends. */
const part = (s: Stream, n = 0): Promise<Response> => {
	const at = s.parts[n];
	return Promise.resolve(call(partRoute, { sid: s.sid, seg: at.split('/')[4].split('?')[0] }, at));
};
const tick = () => new Promise((r) => setTimeout(r, 10));
/** A stream that is being watched: its first part was asked for, and its encoder runs. */
async function watched(query: string, id = 'film') {
	const s = await playlist(query, id);
	const waiting = part(s);
	await tick();
	return { ...s, waiting, encoder: encoders.at(-1)! };
}

describe('a change of sound track', () => {
	it('ends the stream the same player had, encoder included', async () => {
		const me = newPlayerId();
		const italian = await watched(`?player=${me}`);
		expect(hlsSessionLive(italian.sid)).toBe(true);
		const spanish = await playlist(`?player=${me}&a=2`);
		expect(italian.encoder.killed).toContain('SIGKILL');
		expect(hlsSessionLive(italian.sid)).toBe(false);
		expect(hlsSessionLive(spanish.sid)).toBe(true);
		expect((await italian.waiting).status).toBe(503); // the request that was waiting is let go
		// …and the next one ends that one, back to the file's own track included.
		await playlist(`?player=${me}&a=3`);
		expect(hlsSessionLive(spanish.sid)).toBe(false);
		await playlist(`?player=${me}`);
	});

	it('leaves everybody else alone: another viewer of the same film, a client that gives no name', async () => {
		const friend = await watched(`?player=${newPlayerId()}`);
		const tv = await watched('');
		const me = newPlayerId();
		await playlist(`?player=${me}`);
		await playlist(`?player=${me}&a=2`);
		await playlist('?a=3'); // a client without a name changes its own language: nothing is ended
		for (const s of [friend, tv]) {
			expect(hlsSessionLive(s.sid)).toBe(true);
			expect(s.encoder.killed).toEqual([]);
		}
	});

	it('leaves the same player alone when it asks again for the track it plays, or for another video', async () => {
		const me = newPlayerId();
		const first = await watched(`?player=${me}&a=2`);
		const again = await playlist(`?player=${me}&a=2`);
		expect(again.sid).not.toBe(first.sid); // it is being watched, so it is not handed out twice
		await playlist(`?player=${me}`, 'other');
		expect(hlsSessionLive(first.sid)).toBe(true);
		expect(first.encoder.killed).toEqual([]);
	});

	it('never hands two players one stream, or the first change of language would end both', async () => {
		const a = newPlayerId();
		const b = newPlayerId();
		const mine = await playlist(`?player=${a}`);
		expect((await playlist(`?player=${b}`)).sid).not.toBe(mine.sid);
		expect((await playlist('')).sid).not.toBe(mine.sid);
		expect((await playlist(`?player=${a}`)).sid).toBe(mine.sid); // the browser that asks twice at the start
	});

	it('takes a name only when it looks like one', async () => {
		for (const bad of ['short', 'x'.repeat(65), '../../etc/passwd', 'with%20space%20in%20it', '']) {
			const s = await playlist(`?player=${bad}`);
			await playlist(`?player=${bad}&a=2`);
			expect(hlsSessionLive(s.sid), bad).toBe(true); // no name, so nobody's stream to end
		}
	});
});

describe('a stream that is over', () => {
	it('is a 410 to the client that asked to be told, and the 503 it always was to every other', async () => {
		const me = newPlayerId();
		const told = await playlist(`?player=${me}&gone=1`);
		expect(told.parts.every((p) => p.endsWith('&gone=1'))).toBe(true);
		await playlist(`?player=${me}&a=2`); // ends it
		const res = await part(told, 7);
		expect(res.status).toBe(410);

		// Apple's player leaves out a part that answers 410 and runs on to the end of the film, which then
		// counts as watched. It never asks for `gone`, and must never get one.
		const apple = await playlist(`?player=${me}`);
		expect(apple.parts.some((p) => p.includes('gone'))).toBe(false);
		await playlist(`?player=${me}&a=2`);
		const old = await part(apple, 7);
		expect(old.status).toBe(503);
		expect(old.headers.get('retry-after')).toBe('30');
	});

	it('is not one that has to wait for an encoder: that stays a 503, which is worth asking again', async () => {
		for (let i = 0; i < 3; i++) await watched(`?player=${newPlayerId()}`); // every slot of a host without a GPU
		const s = await playlist(`?player=${newPlayerId()}&gone=1`);
		const res = await part(s);
		expect(res.status).toBe(503);
		expect(hlsSessionLive(s.sid)).toBe(true);
	});

	it('is still refused to a caller without the signature', async () => {
		const me = newPlayerId();
		const s = await playlist(`?player=${me}&gone=1`);
		await playlist(`?player=${me}&a=2`);
		const at = s.parts[0].split('?')[0];
		await expect(
			(async () => call(partRoute, { sid: s.sid, seg: at.split('/')[4] }, `${at}?gone=1`))()
		).rejects.toMatchObject({ status: 404 });
	});
});
