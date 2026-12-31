// Which player a live stream (HLS) gets on the web: the browser's own, or hls.js.
//
// "Can this browser open a playlist?" (`canPlayType`) stopped being the question when Chrome got a
// player of its own: it answers "maybe", as Safari does. Measured on Chrome 159 with a film left at 25
// minutes, that player asks for the first parts of the film (part 0 twice, then 1 and 2) and only then
// jumps to where the viewer is, so the server starts its encoder at the beginning, throws that away and
// starts again. It does so on every resumed start and on every change of sound track, and
// `#EXT-X-START` in the playlist changes nothing. hls.js is told where to begin.
//
// So the browser's own player is used where it is the better one, or the only one:
// - WebKit (Safari, every browser on an iPhone or iPad, the window of MytView Desktop on a Mac). It goes
//   straight to the right part, and AirPlay needs it;
// - a browser hls.js cannot run in (no Media Source Extensions), or a page hls.js failed to load on.

type Video = Pick<HTMLVideoElement, 'canPlayType'>;

export function canPlayHls(video: Video): boolean {
	return video.canPlayType('application/vnd.apple.mpegurl') !== '';
}

/** Is the browser's own player the one to use? WebKit is known by the AirPlay picker on its video
 *  element, which no other engine has. */
export function prefersOwnHls(video: Video): boolean {
	return canPlayHls(video) && 'webkitShowPlaybackTargetPicker' in video;
}

/** How long a pause may last before the browser's own player is given a new stream when play is pressed.
 *  The server ends a stream nobody has asked anything of for half an hour, and Apple's player never says so:
 *  it plays what it still had and then asks for the same part every five seconds, for good, with no error
 *  (measured for 100 s). A new stream takes about a second. hls.js needs no such rule, it is told (`gone=1`). */
export const OWN_PLAYER_MAX_PAUSE_MS = 10 * 60_000;

/** A name for one player on one page: with it the server knows that a request for another sound track
 *  comes from the player whose stream is running (contract §HLS `player`). It is not a secret.
 *  (`crypto.randomUUID` does not exist on a plain http address, which is how many servers are reached.) */
export function newPlayerId(): string {
	return Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => b.toString(16).padStart(2, '0')).join('');
}
