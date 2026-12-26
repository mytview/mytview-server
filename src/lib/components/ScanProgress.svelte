<script lang="ts">
	// The scan in flight: a ring around the count of videos found so far (the same looping arc as the
	// one around the avatar, large), the folder being read, the pictures of the titles just added,
	// and every library with a bar of its own. Fed by `progress` from /api/status, which carries
	// `libraries` and `found` for the OWNER only (they name every library and title, including ones
	// other accounts may not see). Presentation only: every number and name comes from the server.
	//
	// There is deliberately no single percentage and no time left. A library is measured in its
	// top-level folders (the one thing known before anything is opened), and a show of 300 episodes
	// is one folder like a single film, so the libraries cannot be added up into one honest number.
	// Each library gets a bar of its own, in its own unit, and the count of videos is what ticks.
	import { untrack, type Snippet } from 'svelte';
	import { Tween } from 'svelte/motion';
	import { flip } from 'svelte/animate';
	import { scale } from 'svelte/transition';

	type Lib = {
		name: string;
		format: 'channels' | 'series' | 'movies';
		state: 'waiting' | 'scanning' | 'done';
		/** Videos recognised in this library so far. */
		videos: number;
		/** Top-level folders read / to read: channels, shows, or movies. */
		done: number;
		total: number;
		/** The folder being read right now. */
		current?: string | null;
	};
	/** A title the scan has just added; its picture is at `/<art>/<id>`. `n` counts up. */
	type Found = { n: number; art: 'poster' | 'thumb'; id: string; title: string };
	export type Progress = { library: string | null; videos: number; libraries?: Lib[]; found?: Found[] };

	let { progress, children }: { progress: Progress; children?: Snippet } = $props();

	const libs = $derived(progress.libraries ?? []);
	const at = $derived(libs.findIndex((l) => l.state === 'scanning'));
	const finishing = $derived(libs.length > 0 && libs.every((l) => l.state === 'done'));

	const calm = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;

	// The count rolls up to each new number instead of jumping once a second.
	const shown = new Tween(
		untrack(() => progress.videos),
		{ duration: calm ? 0 : 900 }
	);
	$effect(() => {
		shown.target = progress.videos;
	});

	// The pictures of what was just added, newest first. The server keeps the last dozen titles;
	// the ones not shown yet join a queue that is let in one at a time, so a burst (films are
	// indexed hundreds a second) reads as a stream and asks for a few pictures, not for hundreds.
	const SHOWN = 14;
	const QUEUED = 8;
	let tiles = $state<Found[]>([]);
	let queue: Found[] = [];
	let lastN = 0;
	$effect(() => {
		const found = progress.found ?? [];
		if (found.length && found[found.length - 1].n < lastN) {
			// The count started again: another scan followed the one this card was showing.
			lastN = 0;
			queue = [];
		}
		const fresh = found.filter((f) => f.n > lastN);
		if (!fresh.length) return;
		lastN = fresh[fresh.length - 1].n;
		queue = [...queue, ...fresh].slice(-QUEUED);
	});
	$effect(() => {
		const timer = setInterval(() => {
			const next = queue.shift();
			if (next) tiles = [next, ...tiles].slice(0, SHOWN);
		}, 320);
		return () => clearInterval(timer);
	});
	const drop = (n: number) => {
		tiles = tiles.filter((t) => t.n !== n); // no picture after all: leave no hole
	};

	const num = (n: number): string => n.toLocaleString('en-US');
	const plural = (n: number, one: string, many: string): string => `${num(n)} ${n === 1 ? one : many}`;
	const videos = (l: Lib): string =>
		l.format === 'movies' ? plural(l.videos, 'movie', 'movies') : l.format === 'series' ? plural(l.videos, 'episode', 'episodes') : plural(l.videos, 'video', 'videos');
	// "Folders", not "shows" or "channels": the count is of the library's top-level folders, and a
	// folder with nothing in it is not a show. What a library turned out to hold is its videos.
	function detail(l: Lib): string {
		if (l.state === 'waiting') return l.total ? `${plural(l.total, 'folder', 'folders')} to read` : 'waiting';
		if (l.state === 'done') return videos(l);
		return `${num(l.done)} of ${plural(l.total, 'folder', 'folders')} · ${videos(l)}`;
	}
	const pct = (l: Lib): number =>
		l.state === 'done' ? 100 : l.total ? Math.min(100, Math.round((l.done / l.total) * 100)) : 0;
	const count = $derived(num(Math.round(shown.current)));
</script>

<div class="rounded-lg border border-primary/40 bg-base-200 p-4 text-left font-sans sm:p-5" role="status" aria-live="polite">
	<div class="flex items-center gap-4 sm:gap-5">
		<div class="relative flex h-[88px] w-[88px] flex-none flex-col items-center justify-center rounded-full bg-base-100">
			<span class="arc absolute inset-0 rounded-full border-[3px] border-primary/15 border-t-primary border-r-primary/50" aria-hidden="true"></span>
			<span class="font-mono font-semibold leading-none tabular-nums text-primary {count.length > 6 ? 'text-sm' : count.length > 5 ? 'text-base' : 'text-xl'}">{count}</span>
			<span class="mt-1 text-[10px] leading-none text-muted">videos</span>
		</div>
		<div class="min-w-0 flex-1">
			<div class="text-base font-semibold text-base-content">Indexing your libraries</div>
			<div class="mt-0.5 truncate text-sm text-muted">
				{#if finishing || at < 0}
					Finishing up
				{:else}
					Reading <span class="text-base-content">{libs[at].name}</span>, library {at + 1} of {libs.length}
				{/if}
			</div>
			<!-- The folder being read: the line that shows the scan is moving, name by name. -->
			<div class="mt-1 h-4 truncate font-mono text-xs text-primary/80">
				{#if !finishing && at >= 0 && libs[at].current}{libs[at].current}{/if}
			</div>
		</div>
	</div>

	{#if tiles.length}
		<!-- What was just added, as its artwork: newest on the left, the rest moving along. Decoration
		     for the eye (the titles are in the lists below as soon as they are indexed). -->
		<div class="strip mt-4 flex h-[78px] gap-2 overflow-hidden" aria-hidden="true">
			{#each tiles as t (t.n)}
				<div
					class="h-full flex-none overflow-hidden rounded-sm bg-base-300 {t.art === 'poster' ? 'w-[52px]' : 'w-[139px]'}"
					title={t.title}
					animate:flip={{ duration: calm ? 0 : 300 }}
					in:scale={{ duration: calm ? 0 : 300, start: 0.5 }}
				>
					<img
						src="/{t.art}/{encodeURIComponent(t.id)}?w={t.art === 'poster' ? 320 : 480}"
						alt=""
						class="h-full w-full object-cover"
						decoding="async"
						onerror={() => drop(t.n)}
					/>
				</div>
			{/each}
		</div>
	{/if}

	<ul class="mt-4 space-y-3">
		{#each libs as l (l.name)}
			<li>
				<div class="flex items-baseline gap-2 text-sm">
					<span class="flex h-4 w-4 flex-none items-center justify-center self-center">
						{#if l.state === 'done'}
							<span class="text-primary">✓</span>
						{:else if l.state === 'scanning'}
							<span class="h-3.5 w-3.5 animate-spin rounded-full border-2 border-primary/25 border-t-primary"></span>
						{:else}
							<span class="h-1.5 w-1.5 rounded-full bg-line"></span>
						{/if}
					</span>
					<span class="min-w-0 flex-1 truncate {l.state === 'waiting' ? 'text-muted' : 'text-base-content'}">{l.name}</span>
					<span class="flex-none font-mono text-xs tabular-nums text-muted">{detail(l)}</span>
				</div>
				<div class="mt-1.5 ml-6 overflow-hidden rounded-full bg-base-300 {l.state === 'scanning' ? 'h-1.5' : 'h-1'}">
					<div
						class="bar h-full rounded-full {l.state === 'done' ? 'bg-primary/45' : 'bg-primary'} {l.state === 'scanning' ? 'live' : ''}"
						style="width: {pct(l)}%"
					></div>
				</div>
			</li>
		{/each}
	</ul>

	{#if children}<div class="mt-4 border-t border-line pt-3 text-xs text-muted">{@render children()}</div>{/if}
</div>

<style>
	/* The same looping arc as the one around the avatar while a scan runs, at the size of a headline. */
	.arc {
		animation: turn 1.1s linear infinite;
	}
	@keyframes turn {
		to {
			transform: rotate(360deg);
		}
	}
	/* The strip runs off the card's right edge instead of being cut. */
	.strip {
		-webkit-mask-image: linear-gradient(90deg, #000 82%, transparent);
		mask-image: linear-gradient(90deg, #000 82%, transparent);
	}
	.bar {
		transition: width 700ms ease-out;
	}
	/* The library being read: a soft highlight travelling along its bar, so a long folder (a show
	   with hundreds of episodes) still reads as "working", not stuck. */
	.live {
		background-image: linear-gradient(90deg, transparent 0%, rgb(255 255 255 / 0.45) 50%, transparent 100%);
		background-size: 40% 100%;
		background-repeat: no-repeat;
		animation: travel 1.6s linear infinite;
	}
	@keyframes travel {
		from {
			background-position: -70% 0;
		}
		to {
			background-position: 170% 0;
		}
	}
	@media (prefers-reduced-motion: reduce) {
		.arc {
			animation-duration: 4s;
		}
		.bar {
			transition: none;
		}
		.live {
			animation: none;
			background-image: none;
		}
	}
</style>
