/**
 * Embedded subtitle tracks — ask the container what it has, and extract one as WebVTT.
 *
 * ASKED AT PLAYBACK TIME, NEVER PERSISTED. An earlier version stored the probe result in the
 * database against the file's mtime. That was the wrong instinct twice over: ffprobe is a header
 * read (tens of ms — the *extraction* is what costs, and that is keyed by content and cached on
 * disk), and persisting it created a cache that could go stale, a second writer for a table the
 * scan already owned, and a poisoned state where a file marked "probed" whose rows had been wiped
 * would never be looked at again. All of that vanishes if the answer is simply recomputed: it is
 * always current, there is one writer, and there is nothing to invalidate.
 *
 * A bounded in-memory memo keyed by (path, mtime) keeps repeat views free without any of that.
 */
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile, rename } from 'node:fs/promises';
import path from 'node:path';
import { EMBEDDED_SUBS, MEDIA_ROOT, PREFER_HLS_TEXT_STREAMS, SUBS_CACHE_DIR } from './config';
import { db } from './db';
import { subtitlesFor } from './queries';
import { parseProbedStreams, LANG3_PUBLIC, LANG_NAMES_PUBLIC, type SubtitleTrack } from './subtitles';

const execFileP = promisify(execFile);

/** Containers worth looking inside. mp4 can carry mov_text; webm/mkv carry the rest. */
const PROBE_EXTS = new Set(['.mkv', '.mp4', '.m4v', '.webm']);

export type EmbeddedTrack = SubtitleTrack & { streamIndex: number };

export interface AudioTrack {
	/** Absolute stream index — what `-map 0:<index>` takes. */
	index: number;
	lang: string | null;
	/** Menu text: "English · 5.1", "Italian · stereo", "Track 3" when the file says nothing. */
	label: string;
	/** The container's own default flag: what plays when nobody chooses. */
	default: boolean;
}

const audioMemo = new Map<string, AudioTrack[]>();

/** Codec names as a viewer would recognise them — often the only thing separating two tracks. */
const CODEC_NAMES: Record<string, string> = {
	aac: 'AAC', ac3: 'AC3', eac3: 'E-AC3', dts: 'DTS', truehd: 'TrueHD', flac: 'FLAC',
	opus: 'Opus', vorbis: 'Vorbis', mp3: 'MP3', pcm_s16le: 'PCM', pcm_s24le: 'PCM'
};

/**
 * The audio tracks inside this file. Asked live and memoised per (path, mtime), same as subtitles —
 * a cached answer that could go stale is what made the subtitle feature fail twice.
 *
 * Labels are built server-side so every client shows the same words. Two tracks in one language are
 * common (a stereo mix and a 5.1), so the channel layout is part of the label — without it a menu
 * reads "Italian, Italian" and the viewer has to guess which is which.
 */
export async function audioTracks(relPath: string, mtime: number): Promise<AudioTrack[]> {
	if (!PROBE_EXTS.has(path.extname(relPath).toLowerCase())) return [];
	const key = `${relPath}|${Math.trunc(mtime)}`;
	const memo = audioMemo.get(key);
	if (memo) return memo;

	let tracks: AudioTrack[] = [];
	try {
		const { stdout } = await execFileP(
			'ffprobe',
			[
				'-v', 'error', '-probesize', '5M', '-analyzeduration', '0',
				'-select_streams', 'a',
				'-show_entries', 'stream=index,channels,codec_name:stream_tags=language,title:stream_disposition=default',
				'-of', 'json',
				path.join(MEDIA_ROOT, relPath)
			],
			{ timeout: 8_000, maxBuffer: 1 << 20 }
		);
		const streams = (JSON.parse(stdout) as {
			streams?: {
				index: number;
				channels?: number;
				codec_name?: string;
				tags?: { language?: string; title?: string };
				disposition?: Record<string, number>;
			}[];
		}).streams ?? [];
		tracks = streams.map((st, i) => {
			const raw = st.tags?.language?.toLowerCase();
			const lang = raw && raw !== 'und' ? (LANG3_PUBLIC[raw] ?? raw) : null;
			const name = lang ? (LANG_NAMES_PUBLIC[lang.split('-')[0]] ?? lang.toUpperCase()) : null;
			const layout =
				st.channels === 1 ? 'mono' : st.channels === 2 ? 'stereo' : st.channels === 6 ? '5.1'
					: st.channels === 8 ? '7.1' : st.channels ? `${st.channels}ch` : null;
			// LANGUAGE FIRST, always. An earlier version led with the stream's `title` on the
			// assumption it would say something a language code cannot ("Commentary", "Original").
			// Real releases put CODEC blurb there — "AC3 5.1 @ DOLBY" — so the menu showed three
			// tracks and no language at all. Codec follows the layout because it is often the only
			// thing separating two tracks of the same language.
			const parts = [name ?? `Track ${i + 1}`, layout, CODEC_NAMES[st.codec_name ?? ''] ?? null];
			return {
				index: st.index,
				lang,
				label: parts.filter(Boolean).join(' · '),
				default: !!st.disposition?.default
			};
		});
		// Two tracks can be genuinely different — a standard mix and a narrated/audio-described one —
		// while the container records nothing that says so (Plex shows them identically for the same
		// reason). Number the duplicates rather than inventing a distinction we cannot know:
		// "Italian · 5.1 · E-AC3" and "… (2)" at least let someone pick the other one.
		const seen = new Map<string, number>();
		tracks = tracks.map((t) => {
			const n = (seen.get(t.label) ?? 0) + 1;
			seen.set(t.label, n);
			return n === 1 ? t : { ...t, label: `${t.label} (${n})` };
		});
	} catch {
		tracks = [];
	}
	if (audioMemo.size >= PROBE_MEMO_MAX) audioMemo.delete(audioMemo.keys().next().value as string);
	audioMemo.set(key, tracks);
	return tracks;
}

/** Audio tracks for a video id — the path/mtime lookup every caller would otherwise repeat. */
export async function audioTracksFor(videoId: string): Promise<AudioTrack[]> {
	const v = db()
		.prepare('SELECT video_path, mtime, peer_id FROM videos WHERE id = ?')
		.get(videoId) as { video_path: string; mtime: number; peer_id: string | null } | undefined;
	if (!v || v.peer_id != null) return []; // a peer describes its own file
	return audioTracks(v.video_path, v.mtime);
}

/** SERVER DECISION (contract §playback descriptor `preferHls`): should clients START on HLS because
 *  the container carries too many embedded text streams? Field-pinned 2026-09-18 on a 2018 Samsung
 *  panel: 44 interleaved SRT streams choke the demuxer in BOTH the HTML5 and native engines while
 *  every health metric reads perfect — nothing fires the error the fail-open ladder waits for, so
 *  the decision can only live here, where the stream count is known. The HLS rung drops the text
 *  tracks (they are served separately as WebVTT). 0 disables. */
export function prefersHlsForTextStreams(embeddedTextStreams: number): boolean {
	return PREFER_HLS_TEXT_STREAMS > 0 && embeddedTextStreams > PREFER_HLS_TEXT_STREAMS;
}

/** One track as every caller sees it: sidecar (path) or embedded (streamIndex), never both. */
export interface ResolvedTrack {
	lang: string | null;
	label: string;
	kind: 'captions' | 'subtitles';
	path: string | null;
	streamIndex: number | null;
}

/**
 * THE list of subtitle tracks for a video: sidecars found by the scan, then whatever is inside the
 * container right now. One function so the descriptor, the web page and /subs/[id]/[n] all agree on
 * what index N means — they used to derive it separately, which is how an index can silently point
 * at a different track than the one the viewer picked.
 */
export async function resolveTracks(videoId: string): Promise<ResolvedTrack[]> {
	const v = db()
		.prepare('SELECT video_path, mtime, peer_id FROM videos WHERE id = ?')
		.get(videoId) as { video_path: string; mtime: number; peer_id: string | null } | undefined;
	if (!v) return [];
	const sidecars: ResolvedTrack[] = subtitlesFor(videoId).map((t) => ({
		lang: t.lang,
		label: t.label,
		kind: t.kind,
		path: t.path,
		streamIndex: null
	}));
	// Federated rows describe a peer's file; its subtitles come from the peer's own descriptor.
	if (v.peer_id != null) return sidecars;
	const embedded = (await embeddedTracks(v.video_path, v.mtime)).map((t) => ({
		lang: t.lang,
		label: t.label,
		kind: t.kind,
		path: null,
		streamIndex: t.streamIndex
	}));
	return [...sidecars, ...embedded];
}

// (path|mtime) → tracks. Memory only: a restart re-asks, which costs one header read and can never
// be wrong. Bounded because a big library would otherwise accumulate an entry per file viewed.
const probeMemo = new Map<string, EmbeddedTrack[]>();
const PROBE_MEMO_MAX = 500;

/**
 * The subtitle tracks inside this file, right now. Returns [] for anything we can't or shouldn't
 * look at — no ffprobe, an unreadable file, a container with only bitmap subtitles, or the owner
 * having set EMBEDDED_SUBS=off. Never throws: subtitles are an enhancement, never a reason a video
 * page fails to load.
 */
export async function embeddedTracks(relPath: string, mtime: number): Promise<EmbeddedTrack[]> {
	if (!EMBEDDED_SUBS) return [];
	if (!PROBE_EXTS.has(path.extname(relPath).toLowerCase())) return [];
	const key = `${relPath}|${Math.trunc(mtime)}`;
	const memo = probeMemo.get(key);
	if (memo) return memo;

	let tracks: EmbeddedTrack[] = [];
	try {
		const { stdout } = await execFileP(
			'ffprobe',
			[
				'-v', 'error',
				// Header-only: MKV/MP4 declare every track up front, so there is no reason to read
				// packets. This is what keeps the call cheap enough to make on a request.
				'-probesize', '5M', '-analyzeduration', '0',
				'-select_streams', 's',
				'-show_entries', 'stream=index,codec_name:stream_tags=language,title:stream_disposition=forced,hearing_impaired,default',
				'-of', 'json',
				path.join(MEDIA_ROOT, relPath)
			],
			{ timeout: 8_000, maxBuffer: 1 << 20 }
		);
		const probed = parseProbedStreams(stdout);
		tracks = probed.tracks;
		if (probed.skipped.length && !tracks.length) {
			// Prescriptive, like the .nfo requirement: text subtitles are supported, PGS/VobSub are
			// pictures of text and would need OCR or a burn-in transcode. Say which file and codec, so
			// an empty menu is explainable rather than mysterious.
			console.warn(
				`[mytview] subs: ${relPath} has only image-based subtitles (${[...new Set(probed.skipped)].join(', ')}) — not supported; add a text (.srt) version`
			);
		}
	} catch {
		tracks = [];
	}

	if (probeMemo.size >= PROBE_MEMO_MAX) probeMemo.delete(probeMemo.keys().next().value as string);
	probeMemo.set(key, tracks);
	return tracks;
}

/**
 * Extracted WebVTT, cached on DISK and in memory.
 *
 * This is the expensive half of the feature and the cost is unavoidable: pulling one stream out of
 * a Matroska file makes ffmpeg demux the entire container, so a 40-minute episode on network
 * storage is a multi-second, I/O-heavy read — competing with the very file being streamed to the
 * player. Hence five rules, learned the hard way from a server that went unplayable:
 *   1. ONCE PER FILE, EVER — a disk cache, so a restart doesn't redo it, and everybody who asks for
 *      a track while it is being extracted shares that one extraction.
 *   2. ONE AT A TIME — a global queue, so picking captions on two videos can't double the load.
 *   3. Never on the playback path — the result is a small text file once it exists.
 *   4. ANSWER AT ONCE — the text follows when it is ready (`embeddedVtt`).
 *   5. ONLY WHILE SOMEBODY WAITS — a track whose last asker hung up is dropped (`leave`).
 *
 * Rules 4 and 5 are what rule 3 takes in practice (2026-12-30, seen on an Android TV). The Android
 * player (media3) opens EVERY listed track when a video starts and shows no picture until each one
 * has begun to answer. When the answer came only after the extraction, a film with text tracks
 * inside it started when the player gave up on them: 35 seconds, four tries of eight. And every try
 * queued the same extraction again, so a film with 16 tracks could leave 64 reads of the whole file
 * behind. Answered at once the film starts, the player hangs up on the tracks nobody chose, and
 * those are never extracted. This is server-side on purpose: it corrects every app already shipped.
 */
const memCache = new Map<string, string>();
const MEM_CACHE_MAX = 40;
let chain: Promise<unknown> = Promise.resolve(); // global serialiser (rule 2)

/** Run `fn` after every other extraction. One reader of one disk at a time, always. */
function queue<T>(fn: () => Promise<T>): Promise<T> {
	const run = chain.then(fn);
	chain = run.catch(() => {});
	return run;
}

const cacheKey = (relPath: string, streamIndex: number, mtime: number) =>
	createHash('sha1').update(`${relPath}|${streamIndex}|${Math.trunc(mtime)}`).digest('hex');

/** One whole-track extraction under way, shared by every request waiting for that track. */
interface Extraction {
	vtt: Promise<string | null>;
	waiting: number;
	/** When ffmpeg began reading; null while the extraction is still queued. */
	startedAt: number | null;
	stop: AbortController;
}
const underway = new Map<string, Extraction>();

/** Somebody who waited this long wanted the track: it is finished and cached even if they left. */
const WANTED_AFTER_MS = 10_000;

/** How often a waiting answer sends a comment. The Android player gives up after 8 s without a byte,
 *  and one that has hung up only closes the connection when the next byte arrives. */
const HEARTBEAT_MS = 1_000;

/** Tracks ffmpeg could not turn into text, and until when not to try again: a player asks several
 *  times in a row, and each try is another read of the whole file. */
const failedUntil = new Map<string, number>();
const RETRY_FAILED_MS = 10 * 60_000;

/**
 * One embedded track as WebVTT, in the form the /subs route can send: the whole text when it has
 * been extracted before, null when ffmpeg isn't there or the track won't convert, and otherwise a
 * STREAM that begins at once (the header, then a comment every second) and ends with the cues.
 * If the extraction fails, the stream breaks off instead of ending: a complete answer without cues
 * would say "this track is empty" and be remembered as that.
 */
export async function embeddedVtt(
	relPath: string,
	streamIndex: number,
	mtime: number
): Promise<string | ReadableStream<Uint8Array> | null> {
	const key = cacheKey(relPath, streamIndex, mtime);
	const done = await extracted(key);
	if (done !== null) return done;
	if ((failedUntil.get(key) ?? 0) > Date.now()) return null;
	return streamed(key, join(key, relPath, streamIndex));
}

/** The track's text if it was extracted before: from memory, then from disk. */
async function extracted(key: string): Promise<string | null> {
	const hit = memCache.get(key);
	if (hit !== undefined) return hit;
	if (!SUBS_CACHE_DIR) return null;
	try {
		const cached = await readFile(path.join(SUBS_CACHE_DIR, `${key}.vtt`), 'utf-8');
		remember(key, cached);
		return cached;
	} catch {
		return null; // not extracted yet
	}
}

/** Wait for this track with everybody else who does, starting the extraction if nobody has. */
function join(key: string, relPath: string, streamIndex: number): Extraction {
	let job = underway.get(key);
	if (!job) {
		const stop = new AbortController();
		const mine: Extraction = { vtt: Promise.resolve(null), waiting: 0, startedAt: null, stop };
		mine.vtt = queue(async () => {
			if (stop.signal.aborted) return null;
			mine.startedAt = Date.now();
			const vtt = await extractOnce(relPath, streamIndex, stop.signal);
			if (vtt !== null) await keep(key, vtt);
			else if (!stop.signal.aborted) rememberFailure(key);
			return vtt;
		})
			.catch(() => null)
			.finally(() => {
				if (underway.get(key) === mine) underway.delete(key);
			});
		underway.set(key, mine);
		job = mine;
	}
	job.waiting++;
	return job;
}

/** One asker less. With nobody left the extraction is dropped, unless it was plainly wanted. */
function leave(key: string, job: Extraction): void {
	if (--job.waiting > 0) return;
	if (job.startedAt !== null && Date.now() - job.startedAt >= WANTED_AFTER_MS) return;
	job.stop.abort();
	if (underway.get(key) === job) underway.delete(key); // the next asker starts a fresh one
}

function streamed(key: string, job: Extraction): ReadableStream<Uint8Array> {
	const utf8 = new TextEncoder();
	let heartbeat: ReturnType<typeof setInterval> | undefined;
	let open = true;
	return new ReadableStream<Uint8Array>({
		start(out) {
			out.enqueue(utf8.encode('WEBVTT\n\n'));
			heartbeat = setInterval(() => out.enqueue(utf8.encode('NOTE\n\n')), HEARTBEAT_MS);
			void job.vtt.then((vtt) => {
				clearInterval(heartbeat);
				if (!open) return;
				open = false;
				if (vtt === null) return out.error(new Error('subtitle track could not be extracted'));
				out.enqueue(utf8.encode(vtt.replace(/^\uFEFF?WEBVTT[^\n]*\n+/, ''))); // our header is out already
				out.close();
			});
		},
		// The other end hung up.
		cancel() {
			clearInterval(heartbeat);
			if (!open) return;
			open = false;
			leave(key, job);
		}
	});
}

async function keep(key: string, vtt: string): Promise<void> {
	remember(key, vtt);
	if (!SUBS_CACHE_DIR) return;
	const file = path.join(SUBS_CACHE_DIR, `${key}.vtt`);
	try {
		await mkdir(path.dirname(file), { recursive: true });
		// Write-then-rename: a half-written cache file must never be served as a subtitle track.
		const tmp = `${file}.${process.pid}.tmp`;
		await writeFile(tmp, vtt, 'utf-8');
		await rename(tmp, file);
	} catch {
		/* cache is an optimisation — a failure here costs a re-extract, nothing more */
	}
}

function remember(key: string, vtt: string): void {
	if (memCache.size >= MEM_CACHE_MAX) memCache.delete(memCache.keys().next().value as string);
	memCache.set(key, vtt);
}

function rememberFailure(key: string): void {
	if (failedUntil.size >= PROBE_MEMO_MAX) failedUntil.delete(failedUntil.keys().next().value as string);
	failedUntil.set(key, Date.now() + RETRY_FAILED_MS);
}

/** Extract one embedded track as WebVTT. Null if ffmpeg isn't there, the track won't convert, or
 *  `signal` said that nobody wants it any more. */
function extractOnce(relPath: string, streamIndex: number, signal: AbortSignal): Promise<string | null> {
	return new Promise<string | null>((resolve) => {
		// -map 0:<absolute index> takes exactly the stream ffprobe reported, so the numbering can't
		// drift between probe and extract the way `0:s:N` (nth subtitle stream) would. -vn -an so
		// ffmpeg never touches the video/audio streams while walking the container.
		const proc = spawn(
			'ffmpeg',
			['-v', 'error', '-nostdin', '-threads', '1', '-i', path.join(MEDIA_ROOT, relPath),
			 '-map', `0:${streamIndex}`, '-vn', '-an', '-f', 'webvtt', '-'],
			{ stdio: ['ignore', 'pipe', 'ignore'] }
		);
		let out = '';
		const kill = () => proc.kill('SIGKILL');
		const timer = setTimeout(kill, 120_000); // a stuck read must not pin a slot
		signal.addEventListener('abort', kill, { once: true });
		const done = (v: string | null) => {
			clearTimeout(timer);
			signal.removeEventListener('abort', kill);
			resolve(v);
		};
		proc.stdout.on('data', (d) => {
			out += d.toString();
			if (out.length > 8 << 20) kill(); // a runaway/mislabelled stream, not a subtitle
		});
		proc.on('error', () => done(null)); // ffmpeg missing → same as no track
		proc.on('close', (code) => done(code === 0 && out.trim() ? out : null));
	});
}

// --- a short WINDOW of an embedded track, for the card hover preview ---------------------------

/** How many seconds of captions a hover preview gets, counted from where the preview starts. The
 *  cost is linear in this (ffmpeg has to read that much of the FILE, since subtitle packets are
 *  interleaved with the video), so it is sized for a hover, not for watching: a minute. */
export const PREVIEW_SUB_WINDOW_SEC = 60;

// (file|stream|mtime|from) → VTT. Memory only and small: a window is cheap to redo and only worth
// keeping so that moving the pointer off a card and back doesn't spawn ffmpeg twice.
const windowCache = new Map<string, string>();
const WINDOW_CACHE_MAX = 60;
// Its own one-at-a-time queue, separate from the whole-track one above: a window must not wait
// behind a 30-second full extraction, and two windows still never read the disk at once.
let windowChain: Promise<unknown> = Promise.resolve();

/**
 * The captions for ONE WINDOW of an embedded track: `fromSec` to `fromSec + PREVIEW_SUB_WINDOW_SEC`.
 *
 * Why this exists: a whole track costs a demux of the entire container (`embeddedVtt` — tens
 * of seconds for an episode on network storage), which is fine once when someone sits down to watch
 * and far too much for a pointer resting on a card. A window is not: ffmpeg seeks to the start and
 * stops as soon as the first packet past the end arrives, so it reads a few seconds of the file.
 * Measured 2026-11-11 from a laptop over NFS: a 395 MB episode's whole track took 33.8 s, a
 * three-minute window of it 2 s; a high-bitrate 90-minute episode took 10.8 s for three minutes,
 * which is why the window is one minute (MKV subrip and MP4 mov_text behave alike).
 *
 * The cue times are ABSOLUTE (they match the video's own clock), which takes a specific spelling:
 * `-ss` before `-i` with `-copyts`, and the end given as an OUTPUT `-to`. Without `-copyts` ffmpeg
 * rebases the cues to the keyframe it landed on, a few seconds before `fromSec`, so they drift by
 * that much; with `-copyts` an output `-t` counts from zero and yields nothing; and an input-side
 * `-t`/`-to` is not applied to a lone subtitle stream, so it reads to the end of the file.
 *
 * If the whole track has already been extracted (someone watched this with captions on), that is
 * returned instead: it is a superset and costs nothing. `signal` aborts the read when the request
 * goes away (the pointer left). Null when ffmpeg is missing or the track won't convert.
 */
export async function extractEmbeddedWindow(
	relPath: string,
	streamIndex: number,
	mtime: number,
	fromSec: number,
	signal?: AbortSignal
): Promise<string | null> {
	const fullKey = cacheKey(relPath, streamIndex, mtime);
	const full = await extracted(fullKey);
	if (full !== null) return full;

	const from = Number.isFinite(fromSec) ? Math.max(0, Math.floor(fromSec)) : 0;
	const key = `${fullKey}|${from}`;
	const hit = windowCache.get(key);
	if (hit !== undefined) return hit;

	const run = windowChain.then(() => (signal?.aborted ? null : extractWindowOnce(relPath, streamIndex, from, signal)));
	windowChain = run.catch(() => {});
	const vtt = await run;
	if (vtt === null) return null;
	if (windowCache.size >= WINDOW_CACHE_MAX) windowCache.delete(windowCache.keys().next().value as string);
	windowCache.set(key, vtt);
	return vtt;
}

function extractWindowOnce(
	relPath: string,
	streamIndex: number,
	from: number,
	signal?: AbortSignal
): Promise<string | null> {
	return new Promise<string | null>((resolve) => {
		const proc = spawn(
			'ffmpeg',
			['-v', 'error', '-nostdin', '-threads', '1',
			 ...(from > 0 ? ['-ss', String(from)] : []),
			 '-copyts', '-i', path.join(MEDIA_ROOT, relPath),
			 '-map', `0:${streamIndex}`, '-vn', '-an',
			 '-to', String(from + PREVIEW_SUB_WINDOW_SEC), '-f', 'webvtt', '-'],
			{ stdio: ['ignore', 'pipe', 'ignore'] }
		);
		let out = '';
		const kill = () => proc.kill('SIGKILL');
		const timer = setTimeout(kill, 20_000); // a window that takes this long is not a window
		signal?.addEventListener('abort', kill, { once: true });
		const done = (v: string | null) => {
			clearTimeout(timer);
			signal?.removeEventListener('abort', kill);
			resolve(v);
		};
		proc.stdout.on('data', (d) => {
			out += d.toString();
			if (out.length > 2 << 20) kill(); // three minutes of captions is kilobytes, not megabytes
		});
		proc.on('error', () => done(null)); // ffmpeg missing → same as no track
		// A window with no dialogue in it is still a valid (empty) track: "WEBVTT" and nothing else.
		proc.on('close', (code) => done(code === 0 && out.trim() ? out : null));
	});
}

