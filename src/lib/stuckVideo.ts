// A file the browser can READ but not DECODE, and says nothing about.
//
// The web players fall back to the live stream when the <video> raises a MediaError. One case never
// raises one: Safari, and any WebKit view, given a codec it can take apart but has no decoder for.
// Found 2026-12-24 with AV1 on a Mac without AV1 hardware (every Mac before the M3): the metadata
// arrives, the picture size is known, the file buffers to its end, and the element sits at
// HAVE_METADATA for good. No frame, no error, so the fallback had nothing to act on and the player
// showed its poster for ever. Chromium decodes AV1 in software, so it was never seen there.
//
// The sign used here does not look at the codec fields (they describe the published video and may
// not match the file: CLAUDE.md, "Codec fields are informational"). It is what the element itself
// reports: the data for the next seconds IS in its buffer, and it still has nothing to show. A
// slow disk or network looks different (the buffer does not cover what is to be played), and so
// does a browser that was told to wait for a click (it has fetched the header and little else).

/** What `readButNotDecoded` looks at; a real <video> has all of it. */
export type StuckProbe = Pick<HTMLVideoElement, 'readyState' | 'currentTime' | 'duration' | 'seeking' | 'error'> & {
	buffered: Pick<TimeRanges, 'length' | 'start' | 'end'>;
};

/** How much must be buffered past the playhead before "still nothing to show" means anything. */
export const STUCK_AHEAD_S = 10;
/** How many checks in a row, one second apart, before the file is given up on. */
export const STUCK_CHECKS = 4;

/** True when the element holds the media for the next seconds (or to the end of a short file) and
 *  has not decoded a single frame of it. One reading proves little; see `watchForStuck`. */
export function readButNotDecoded(v: StuckProbe): boolean {
	if (v.readyState >= 2 /* HAVE_CURRENT_DATA: a frame exists */ || v.error || v.seeking) return false;
	const t = v.currentTime;
	const end = Number.isFinite(v.duration) && v.duration > 0 ? v.duration : Infinity;
	const need = Math.min(t + STUCK_AHEAD_S, end - 0.5);
	if (need <= t) return false;
	for (let i = 0; i < v.buffered.length; i++) {
		if (v.buffered.start(i) <= t + 0.25 && v.buffered.end(i) >= need) return true;
	}
	return false;
}

/** Watches a <video> that has just loaded its metadata. Calls `onStuck` once if it stays read but
 *  not decoded for STUCK_CHECKS seconds while the page is visible (a hidden page may put decoding
 *  off, and that is not a failure). Returns the function that stops the watch: call it when a frame
 *  plays, when the source changes, and when the player goes away. */
export function watchForStuck(video: HTMLVideoElement, onStuck: () => void): () => void {
	let hits = 0;
	const timer = setInterval(() => {
		if (document.visibilityState !== 'visible') return void (hits = 0);
		hits = readButNotDecoded(video) ? hits + 1 : 0;
		if (hits < STUCK_CHECKS) return;
		clearInterval(timer);
		onStuck();
	}, 1000);
	return () => clearInterval(timer);
}
