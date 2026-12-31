/**
 * Subtitle tracks INSIDE a video file: the answer starts at once, and the work is done once and
 * only for somebody who is still waiting.
 *
 * Field, 2026-12-30: films with text tracks inside them took 35 seconds to start on an Android
 * TV. The Android player opens every listed track when a video starts and shows no picture
 * until each has begun to answer; the route answered only after ffmpeg had read the whole file, the
 * player gave up after four tries of eight seconds, and each try queued the same extraction again.
 *
 * ffmpeg and ffprobe are stand-ins here: the point is when they run and how often, not what they do.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { tempEnv, writeChannelVideo } from './helpers';

const env = tempEnv();
const bin = path.join(env.base, 'bin');
const runsLog = path.join(bin, 'runs.log');
process.env.SUBS_CACHE_DIR = path.join(env.base, 'subs');
process.env.PATH = `${bin}${path.delimiter}${process.env.PATH}`;

const { scan } = await import('../src/lib/server/indexer');
const { addLibrary } = await import('../src/lib/server/libraries');
const { createUser } = await import('../src/lib/server/auth');
const { GET } = await import('../src/routes/subs/[id]/[n]/+server');

type User = Awaited<ReturnType<typeof createUser>>;
let owner: User;

const program = (name: string, body: string) =>
	writeFileSync(path.join(bin, name), `#!${process.execPath}\n${body}\n`, { mode: 0o755 });
/** How long the stand-in ffmpeg reads, and whether it fails at the end. */
const ffmpeg = (ms: number, fails = false) =>
	writeFileSync(path.join(bin, 'plan.json'), JSON.stringify({ ms, fails }));
/** Every ffmpeg run so far: which track, and its process. */
const runs = () =>
	(existsSync(runsLog) ? readFileSync(runsLog, 'utf-8').trim().split('\n').filter(Boolean) : []).map((l) => {
		const [track, pid] = l.split(' ');
		return { track, pid: Number(pid) };
	});
const alive = (pid: number) => {
	try {
		return process.kill(pid, 0);
	} catch {
		return false;
	}
};
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (ok: () => boolean, ms = 15_000) => {
	for (const end = Date.now() + ms; !ok() && Date.now() < end; ) await wait(20);
	expect(ok()).toBe(true);
};

const ask = (id: string, n: number) =>
	GET({
		params: { id, n: String(n) },
		url: new URL(`http://x/subs/${id}/${n}`),
		cookies: { get: () => undefined },
		locals: { user: owner }
	} as never) as Promise<Response>;
const status = (r: Promise<Response>) => r.then((x) => x.status, (e: { status: number }) => e.status);

beforeAll(async () => {
	mkdirSync(bin, { recursive: true });
	program('ffmpeg', `
		const fs = require('node:fs'), path = require('node:path');
		const track = process.argv[process.argv.indexOf('-map') + 1].split(':')[1];
		const plan = JSON.parse(fs.readFileSync(path.join(__dirname, 'plan.json'), 'utf-8'));
		fs.appendFileSync(path.join(__dirname, 'runs.log'), track + ' ' + process.pid + '\\n');
		setTimeout(() => {
			if (plan.fails) process.exit(1);
			process.stdout.write('WEBVTT\\n\\n00:01.000 --> 00:02.000\\nline of track ' + track + '\\n\\n');
		}, plan.ms);`);
	program('ffprobe', `
		const subs = [2, 3, 4].map((index, i) => ({ index, codec_name: 'subrip', tags: { language: ['eng', 'spa', 'fre'][i] } }));
		process.stdout.write(JSON.stringify({ streams: process.argv.includes('s') ? subs : [] }));`);
	owner = await createUser('owner', 'pw123456');
	addLibrary('Main', '', 'channels', false);
	for (const id of ['once', 'shared', 'left', 'wanted', 'broken', 'again']) writeChannelVideo(env.mediaRoot, 'Chan', id);
	await scan();
});

beforeEach(() => rmSync(runsLog, { force: true }));
afterAll(() => env.cleanup());

describe('a subtitle track inside a video file', { timeout: 30_000 }, () => {
	it('answers at once and sends the text when it is ready, then has it for good', async () => {
		const reading = 3000; // well past two heartbeats
		ffmpeg(reading);
		const asked = Date.now();
		const res = await ask('once', 0);
		const reader = res.body!.getReader();
		const utf8 = new TextDecoder();
		let text = utf8.decode((await reader.read()).value);
		expect(Date.now() - asked).toBeLessThan(reading); // before the text can be there
		expect(text).toBe('WEBVTT\n\n');
		expect(res.headers.get('content-type')).toContain('text/vtt');

		// Something every second while it waits: the player gives up on a silent connection.
		text = utf8.decode((await reader.read()).value);
		expect(text).toBe('NOTE\n\n');
		expect(Date.now() - asked).toBeLessThan(reading);

		let rest = '';
		for (let r = await reader.read(); !r.done; r = await reader.read()) rest += utf8.decode(r.value);
		expect(rest).toContain('00:01.000 --> 00:02.000\nline of track 2');
		expect(rest).not.toContain('WEBVTT'); // one header, ours

		const next = await ask('once', 0);
		expect(await next.text()).toBe('WEBVTT\n\n00:01.000 --> 00:02.000\nline of track 2\n\n');
		expect(runs()).toHaveLength(1);
	});

	it('is read once for everybody who asks while it is being read', async () => {
		ffmpeg(400);
		const texts = await Promise.all([1, 2, 3].map(async () => (await ask('shared', 1)).text()));
		for (const t of texts) expect(t).toContain('line of track 3');
		expect(runs().map((r) => r.track)).toEqual(['3']);
	});

	it('is dropped when the player hangs up: the one being read stops, the queued ones never start', async () => {
		ffmpeg(60_000);
		const all = await Promise.all([0, 1, 2].map((n) => ask('left', n)));
		await until(() => runs().length === 1);
		const [reading] = runs();
		expect(alive(reading.pid)).toBe(true);

		await Promise.all(all.map((r) => r.body!.cancel()));
		await until(() => !alive(reading.pid));
		await wait(200);
		expect(runs()).toHaveLength(1);

		// Nothing is left in the way: the track somebody picks afterwards is read right away.
		ffmpeg(50);
		expect(await (await ask('left', 2)).text()).toContain('line of track 4');
		expect(runs()).toHaveLength(2);
	});

	it('goes on when one of two askers leaves, and is finished for somebody who waited a while', async () => {
		ffmpeg(700);
		const [a, b] = await Promise.all([ask('wanted', 0), ask('wanted', 0)]);
		await until(() => runs().length === 1);
		await a.body!.cancel();
		expect(await b.text()).toContain('line of track 2');

		ffmpeg(700);
		const c = await ask('wanted', 1);
		await until(() => runs().length === 2);
		const now = Date.now();
		const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 11_000);
		await c.body!.cancel();
		clock.mockRestore();
		await until(() => !alive(runs()[1].pid));
		expect(await (await ask('wanted', 1)).text()).toContain('line of track 3');
		expect(runs()).toHaveLength(2); // the second answer came from the finished work
	});

	it('breaks the answer off when the track cannot be read, and is not tried again at once', async () => {
		ffmpeg(50, true);
		const res = await ask('broken', 0);
		await expect(res.text()).rejects.toThrow();
		expect(await status(ask('broken', 0))).toBe(404);
		expect(await status(ask('broken', 0))).toBe(404);
		expect(runs()).toHaveLength(1);
		// Only that track: its neighbour is asked for as usual.
		ffmpeg(50);
		expect(await (await ask('broken', 1)).text()).toContain('line of track 3');
	});

	it('a track that was dropped can be asked for again while others are still being read', async () => {
		ffmpeg(500);
		const first = await ask('again', 0);
		const queued = await ask('again', 1);
		await queued.body!.cancel();
		const back = await ask('again', 1);
		expect(await first.text()).toContain('line of track 2');
		expect(await back.text()).toContain('line of track 3');
		expect(runs().map((r) => r.track)).toEqual(['2', '3']);
	});
});
