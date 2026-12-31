// Which player a live stream gets on the web (`$lib/hlsPlayer`). The answers below are what the browsers
// themselves said when they were asked: WebKit on macOS 27, Chrome 159.
import { describe, expect, it } from 'vitest';
import { canPlayHls, newPlayerId, OWN_PLAYER_MAX_PAUSE_MS, prefersOwnHls } from '../src/lib/hlsPlayer';
import { HLS_SESSION_TTL } from '../src/lib/server/config';

const video = (answer: string, extra: Record<string, unknown> = {}) =>
	({ canPlayType: (t: string) => (t === 'application/vnd.apple.mpegurl' ? answer : ''), ...extra }) as unknown as HTMLVideoElement;

const safari = video('maybe', { webkitShowPlaybackTargetPicker: () => {} });
const chrome = video('maybe'); // it has a player of its own now, and says so
const firefox = video('');

describe('the player a stream gets', () => {
	it('is the browser’s own in WebKit', () => {
		expect(prefersOwnHls(safari)).toBe(true);
	});

	it('is hls.js in Chrome, although Chrome says it can play a playlist', () => {
		expect(canPlayHls(chrome)).toBe(true); // what is left to try when hls.js cannot run
		expect(prefersOwnHls(chrome)).toBe(false);
	});

	it('is hls.js where the browser has none, whatever else it has', () => {
		expect(canPlayHls(firefox)).toBe(false);
		expect(prefersOwnHls(firefox)).toBe(false);
		expect(prefersOwnHls(video('', { webkitShowPlaybackTargetPicker: () => {} }))).toBe(false);
	});
});

describe('a player’s name', () => {
	it('is one the server takes, and no two are alike', () => {
		const names = Array.from({ length: 200 }, newPlayerId);
		for (const n of names) expect(n).toMatch(/^[0-9a-f]{16}$/);
		expect(new Set(names).size).toBe(200);
	});
});

describe('a long pause', () => {
	it('gets a new stream well before the server ends the old one', () => {
		expect(OWN_PLAYER_MAX_PAUSE_MS / 1000).toBeLessThan(HLS_SESSION_TTL / 2);
	});
});
