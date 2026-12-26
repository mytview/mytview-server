// A file the browser reads but cannot decode raises no MediaError (AV1 in Safari on a Mac without
// AV1 hardware): the element holds the data and never shows a frame. `readButNotDecoded` is the
// sign the web players watch for; these are the states it must and must not take for it.
import { describe, expect, it } from 'vitest';
import { readButNotDecoded, STUCK_AHEAD_S, type StuckProbe } from '../src/lib/stuckVideo';

function video(over: Partial<Omit<StuckProbe, 'buffered'>> & { ranges?: [number, number][] }): StuckProbe {
	const ranges = over.ranges ?? [];
	return {
		readyState: 1, // HAVE_METADATA
		currentTime: 0,
		duration: 3600,
		seeking: false,
		error: null,
		...over,
		buffered: { length: ranges.length, start: (i: number) => ranges[i][0], end: (i: number) => ranges[i][1] }
	};
}

describe('a file that is read but not decoded', () => {
	it('is what was measured: the whole file buffered, still no frame', () => {
		expect(readButNotDecoded(video({ duration: 30.01, ranges: [[0, 30.0135]] }))).toBe(true);
	});

	it('is a long file with the next seconds buffered and no frame', () => {
		expect(readButNotDecoded(video({ ranges: [[0, STUCK_AHEAD_S + 1]] }))).toBe(true);
		expect(readButNotDecoded(video({ currentTime: 600, ranges: [[0, 4], [598, 640]] }))).toBe(true);
	});

	it('is not a browser that has a frame, whatever else is true', () => {
		for (const readyState of [2, 3, 4]) {
			expect(readButNotDecoded(video({ readyState, ranges: [[0, 3600]] }))).toBe(false);
		}
	});

	it('is not a slow disk or network: the buffer does not reach far enough yet', () => {
		expect(readButNotDecoded(video({ ranges: [] }))).toBe(false);
		expect(readButNotDecoded(video({ ranges: [[0, 2.5]] }))).toBe(false);
		expect(readButNotDecoded(video({ ranges: [[0, STUCK_AHEAD_S - 0.1]] }))).toBe(false);
	});

	it('is not a browser waiting for a click with only the header fetched', () => {
		expect(readButNotDecoded(video({ ranges: [[0, 0.04]] }))).toBe(false);
	});

	it('is not a seek in progress, nor a buffer that lies elsewhere in the file', () => {
		expect(readButNotDecoded(video({ seeking: true, ranges: [[0, 3600]] }))).toBe(false);
		expect(readButNotDecoded(video({ currentTime: 600, ranges: [[0, 120]] }))).toBe(false);
		expect(readButNotDecoded(video({ currentTime: 600, ranges: [[605, 700]] }))).toBe(false);
	});

	it('is not an element that already reported an error: that path has its own handling', () => {
		const error = { code: 4, message: '' } as MediaError;
		expect(readButNotDecoded(video({ error, ranges: [[0, 3600]] }))).toBe(false);
	});

	it('copes with a length that is not known, and with the last moments of a file', () => {
		expect(readButNotDecoded(video({ duration: NaN, ranges: [[0, 60]] }))).toBe(true);
		expect(readButNotDecoded(video({ duration: Infinity, ranges: [[0, 5]] }))).toBe(false);
		// At the very end there is nothing left to be stuck on.
		expect(readButNotDecoded(video({ duration: 30, currentTime: 29.8, ranges: [[0, 30]] }))).toBe(false);
	});
});
