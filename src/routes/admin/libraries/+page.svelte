<script lang="ts">
	import { deserialize, enhance } from '$app/forms';
	import { goto, invalidateAll } from '$app/navigation';
	import { showsInRecentByDefault } from '$lib/libraryDefaults';
	import ScanProgress, { type Progress } from '$lib/components/ScanProgress.svelte';
	import { onMount, tick } from 'svelte';
	import type { SubmitFunction } from '@sveltejs/kit';
	import type { PageData, ActionData } from './$types';

	let { data, form }: { data: PageData; form: ActionData } = $props();

	// Live indexing feedback right where the owner just clicked Add: the background scan's
	// per-library progress (server-owned, same /api/status the header ring polls; every second
	// while a scan runs, every two otherwise). When the scan we watched finishes, refresh the page
	// data so the library rows + nav tabs reflect the newly indexed content.
	type ScanBanner = { running: boolean; library: string | null; videos: number; progress: Progress | null };
	let scanBanner = $state<ScanBanner | null>(null);
	onMount(() => {
		let sawScan = false;
		let stopped = false;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const poll = async () => {
			try {
				const r = await fetch('/api/status');
				if (!r.ok) return;
				const j = await r.json();
				if (j.scanning) {
					sawScan = true;
					scanBanner = {
						running: true,
						library: j.progress?.library ?? null,
						videos: j.progress?.videos ?? 0,
						// The owner's status names every library of the scan (ScanProgress draws them).
						progress: j.progress?.libraries?.length ? (j.progress as Progress) : null
					};
				} else if (goOn && j.seq > goOn.seq && j.videos > 0) {
					// The first index is done (the scan counter moved and nothing is running): on to
					// where the videos are. Told by the counter, not by having seen the scan run: a
					// small library is indexed between two polls.
					await goto(goOn.href, { invalidateAll: true });
					return;
				} else if (sawScan) {
					sawScan = false;
					scanBanner = { running: false, library: null, videos: j.videos, progress: null };
					await invalidateAll();
				} else if (scanBanner?.running) {
					scanBanner = null; // scan vanished between polls — drop the stale spinner
				}
			} catch {
				/* transient — try again next tick */
			}
		};
		const loop = async () => {
			await poll();
			if (!stopped) timer = setTimeout(loop, scanBanner?.running ? 1000 : 2000);
		};
		loop();
		return () => {
			stopped = true;
			clearTimeout(timer);
		};
	});

	type Format = 'channels' | 'series' | 'movies';
	type Lib = PageData['libraries'][number];

	// Add/edit form model. editId === null → "Add"; a number → editing that library.
	let editId = $state<number | null>(null);
	let name = $state('');
	let path = $state('');
	let format = $state<Format>('channels');
	let newPrivate = $state(false);
	let showInRecent = $state(true);
	// "Show in Recent" proposes the format's default (libraryDefaults.ts: off for movies) for a NEW
	// library, until the owner ticks or unticks the box themselves. An edit shows what is stored.
	let recentTouched = $state(false);
	function formatChanged() {
		if (editId == null && !recentTouched) showInRecent = showsInRecentByDefault(format);
	}

	function reset() {
		editId = null;
		name = '';
		path = '';
		format = 'channels';
		newPrivate = false;
		showInRecent = true;
		recentTouched = false;
		browsing = false;
	}
	// Virtual (federation mapping target) being edited → path/format controls render disabled.
	const editingVirtual = $derived(
		editId != null && (data.libraries.find((l) => l.id === editId)?.virtual ?? false)
	);

	function startEdit(l: Lib) {
		editId = l.id;
		name = l.name;
		path = l.path ?? ''; // virtual (federation) libraries have no folder; the field renders disabled
		format = l.format;
		newPrivate = l.newPrivate;
		showInRecent = l.showInRecent;
		browsing = false;
	}

	// --- the libraries, as cards dragged into order -------------------------------------------------
	// The order is the server's (it is the order of the tabs here and of the libraries in the apps).
	// While a card is dragged the list itself does not change: the other cards make room with a
	// transform, measured from where every card stood when the drag began. The list changes once, on
	// the drop, and the new order is sent whole (`?/reorder`). Mouse: the card is grabbed anywhere
	// but its buttons. Touch and pen: by the handle only, so a finger on a card still scrolls the
	// page. Keyboard: the up and down arrows on the handle move a card one place (`?/move`).
	let cards = $derived(data.libraries); // reassigned on a drop, until the server's list comes back
	const cardEls = new Map<number, HTMLElement>();
	function cardEl(node: HTMLElement, id: number) {
		cardEls.set(id, node);
		return {
			destroy() {
				if (cardEls.get(id) === node) cardEls.delete(id);
			}
		};
	}
	type Drag = {
		id: number;
		from: number;
		to: number;
		/** How far the card has been carried, in page pixels. */
		dy: number;
		startY: number;
		clientY: number;
		tops: number[];
		heights: number[];
		gap: number;
	};
	let drag = $state<Drag | null>(null);
	/** The dropped card on its way into its new place, and the one frame in which nothing animates. */
	let settle = $state<{ id: number; y: number } | null>(null);
	let still = $state(false);
	let orderErr = $state('');
	let announce = $state('');
	let scroller = 0;

	function dragStart(e: PointerEvent, id: number) {
		if (e.button !== 0 || cards.length < 2 || drag) return;
		const from = cards.findIndex((c) => c.id === id);
		const rects = cards.map((c) => cardEls.get(c.id)?.getBoundingClientRect());
		const el = cardEls.get(id);
		if (from < 0 || !el || rects.some((r) => !r)) return;
		e.preventDefault(); // no text selection, no native image or link drag
		el.setPointerCapture(e.pointerId);
		orderErr = '';
		drag = {
			id,
			from,
			to: from,
			dy: 0,
			startY: e.clientY + window.scrollY,
			clientY: e.clientY,
			tops: rects.map((r) => r!.top + window.scrollY),
			heights: rects.map((r) => r!.height),
			gap: rects.length > 1 ? rects[1]!.top - rects[0]!.bottom : 0
		};
		// Near the top or bottom edge of the window the page scrolls under the card.
		const edge = () => {
			if (!drag) return;
			const y = drag.clientY;
			const by = y < 70 ? -12 : y > window.innerHeight - 70 ? 12 : 0;
			if (by) {
				window.scrollBy(0, by);
				dragTo(y);
			}
			scroller = requestAnimationFrame(edge);
		};
		scroller = requestAnimationFrame(edge);
	}
	// A press on the card itself (mouse only), anywhere but on something that is clicked.
	function cardDown(e: PointerEvent, id: number) {
		if (e.pointerType !== 'mouse') return;
		if ((e.target as HTMLElement).closest('button, a, input, select, textarea')) return;
		dragStart(e, id);
	}
	function dragTo(clientY: number) {
		const d = drag;
		if (!d) return;
		d.clientY = clientY;
		const last = d.tops.length - 1;
		const lowest = d.tops[0] - d.tops[d.from];
		const highest = d.tops[last] + d.heights[last] - (d.tops[d.from] + d.heights[d.from]);
		const carried = clientY + window.scrollY - d.startY;
		d.dy = Math.max(lowest, Math.min(highest, carried)); // the card itself stays within the list
		// Its new place: past every card whose middle the dragged card's middle has crossed. Judged
		// by the pointer, not by the card held back at the list's edge: held there, its middle only
		// ever REACHES the first card's middle, and it would land second (found by driving it).
		const middle = d.tops[d.from] + d.heights[d.from] / 2 + carried;
		let to = d.from;
		for (let j = 0; j <= last; j++) {
			const m = d.tops[j] + d.heights[j] / 2;
			if (j < d.from && middle < m) to = Math.min(to, j);
			if (j > d.from && middle > m) to = Math.max(to, j);
		}
		d.to = to;
	}
	/** How far card `i` stands aside while another is carried past it. */
	function aside(i: number): number {
		const d = drag;
		if (!d || i === d.from) return 0;
		const room = d.heights[d.from] + d.gap;
		if (i < d.from && i >= d.to) return room;
		if (i > d.from && i <= d.to) return -room;
		return 0;
	}
	async function dragEnd(commit: boolean) {
		const d = drag;
		if (!d) return;
		cancelAnimationFrame(scroller);
		if (!commit || d.to === d.from) {
			drag = null; // back to where it was (the transition carries it)
			return;
		}
		const next = [...cards];
		const [moved] = next.splice(d.from, 1);
		next.splice(d.to, 0, moved);
		// The cards that stood aside are now simply in those places, so for one frame nothing may
		// animate; the dropped card then glides the last stretch into its own.
		const el = cardEls.get(d.id);
		const was = el?.getBoundingClientRect().top ?? 0;
		still = true;
		drag = null;
		cards = next;
		await tick();
		settle = { id: d.id, y: was - (el?.getBoundingClientRect().top ?? was) };
		await tick();
		el?.getBoundingClientRect(); // the browser takes note of where it starts from
		requestAnimationFrame(() => {
			still = false;
			settle = null;
		});
		await saveOrder('reorder', { order: next.map((c) => c.id).join(',') }, moved.name, d.to, next.length);
	}
	// Up and down on a card's handle: one place at a time.
	async function nudge(e: KeyboardEvent, id: number) {
		const dir = e.key === 'ArrowUp' ? 'up' : e.key === 'ArrowDown' ? 'down' : null;
		if (!dir || drag) return;
		e.preventDefault();
		const i = cards.findIndex((c) => c.id === id);
		const j = dir === 'up' ? i - 1 : i + 1;
		if (i < 0 || j < 0 || j >= cards.length) return;
		const next = [...cards];
		[next[i], next[j]] = [next[j], next[i]];
		cards = next;
		// Moving a card in the page takes the focus off its handle; give it back, so the next
		// arrow key moves the same card again.
		const refocus = () => cardEls.get(id)?.querySelector<HTMLElement>('.grip')?.focus();
		await tick();
		refocus();
		await saveOrder('move', { id: String(id), dir }, next[j].name, j, next.length);
		await tick();
		refocus();
	}
	async function saveOrder(action: string, fields: Record<string, string>, name: string, at: number, of: number) {
		const body = new FormData();
		for (const [k, v] of Object.entries(fields)) body.set(k, v);
		let ok = false;
		try {
			const res = await fetch(`?/${action}`, { method: 'POST', body, headers: { 'x-sveltekit-action': 'true' } });
			ok = deserialize(await res.text()).type === 'success';
		} catch {
			ok = false;
		}
		announce = ok ? `${name} is now number ${at + 1} of ${of}.` : '';
		orderErr = ok ? '' : 'The new order could not be saved.';
		await invalidateAll(); // the tabs in the header follow; after a failure, the true order comes back
	}

	// --- folder browser -----------------------------------------------------------------------------
	let browsing = $state(false);
	let browsePath = $state('');
	let browseDirs = $state<string[]>([]);
	let browseErr = $state('');

	async function browse(to: string) {
		browseErr = '';
		try {
			const res = await fetch('/admin/libraries/browse?path=' + encodeURIComponent(to));
			if (!res.ok) throw new Error();
			const j = (await res.json()) as { path: string; dirs: string[] };
			browsePath = j.path;
			browseDirs = j.dirs;
		} catch {
			browseErr = 'Could not read that folder.';
		}
	}
	function openBrowser() {
		browsing = true;
		browse(path);
	}
	function up() {
		const parts = browsePath.split('/').filter(Boolean);
		parts.pop();
		browse(parts.join('/'));
	}
	const crumbs = $derived(browsePath ? browsePath.split('/').filter(Boolean) : []);

	// On a successful add/edit/delete: clear the form model + refresh the list. update() still runs so
	// a validation FAIL populates `form` (and its error message) as usual.
	const afterSubmit: SubmitFunction = () => async ({ result, update }) => {
		if (result.type === 'success') {
			reset();
			await invalidateAll();
		}
		await update();
	};

	// --- suggestions: which folders of the media folder look like libraries ------------------------
	// The server reads the folder (librarysuggest.ts) and answers with candidates; this card only
	// lets the owner tick, rename and retype them. Asked for after the page has rendered, and on its
	// own when there are no libraries yet (the first run, in Docker and in the desktop app alike).
	type Suggestion = {
		path: string;
		name: string;
		format: Format;
		confident: boolean;
		items: number;
		reason: string;
		examples: string[];
		showInRecent: boolean;
	};
	type Found = { suggestions: Suggestion[]; leftOut: { path: string; reason: string }[]; partial: boolean };
	let looking = $state(false);
	let found = $state<Found | null>(null);
	// `recentTouched`: as in the add form, a row's "in Recent" box follows its format until touched.
	let rows = $state<(Suggestion & { on: boolean; recentTouched: boolean })[]>([]);
	let lookErr = $state('');
	async function look() {
		looking = true;
		lookErr = '';
		try {
			const res = await fetch('/admin/libraries/suggest');
			if (!res.ok) throw new Error();
			const j = (await res.json()) as Found;
			rows = j.suggestions.map((s) => ({ ...s, on: s.confident, recentTouched: false }));
			found = j;
		} catch {
			lookErr = 'Could not read the media folder.';
		}
		looking = false;
	}
	onMount(() => {
		if (data.libraries.length === 0) look();
	});
	const picked = $derived(rows.filter((r) => r.on).length);
	const afterSuggested: SubmitFunction = () => async ({ result, update }) => {
		if (result.type === 'success') {
			found = null;
			rows = [];
			// The server's first libraries: go on when they are indexed (see `goOn`).
			goOn = (result.data?.then as typeof goOn | undefined) ?? null;
		}
		await update();
	};

	// First run only: when the scan that indexes the first libraries ends, the owner is taken to
	// where their videos now are: Recent, or the first library when none of them shows in Recent
	// (the server says which, `afterFirstIndex`). Anything they do on this page in the meantime (a
	// click, a key) cancels it: they are busy here, and being moved away mid-edit is worse than one
	// link.
	let goOn = $state<{ href: string; label: string; seq: number } | null>(null);
	const stay = () => {
		goOn = null;
	};
	const addedSuggested = $derived(form && 'addedSuggested' in form ? (form.addedSuggested as string[]) : null);
	const suggestErrors = $derived(form && 'suggestErrors' in form ? (form.suggestErrors as string[]) : []);

	const errorMsg = $derived(form && 'error' in form ? (form.error as string) : null);
	const scanStarted = $derived(!!(form && 'scanned' in form));

	const input =
		'w-full rounded-sm border border-line bg-base-200 px-2.5 py-1.5 text-sm text-base-content focus:border-primary/70 focus:outline-none';
	const fmtBadge = (f: Format) => (f === 'channels' ? 'bg-base-300 text-muted' : 'bg-primary/15 text-primary');
</script>

<svelte:head><title>Libraries · MytView</title></svelte:head>
<svelte:window
	onpointerdown={stay}
	onkeydown={(e) => {
		stay();
		if (e.key === 'Escape') dragEnd(false); // a card being carried goes back to where it was
	}}
/>

<a href="/channels" class="mb-4 inline-flex gap-1.5 font-mono text-xs text-muted hover:text-base-content">← channels</a>

<div class="mb-5 flex items-start justify-between gap-4">
	<div>
		<h1 class="mb-1 text-xl font-bold">Libraries</h1>
		<p class="max-w-[70ch] text-[13px] leading-relaxed text-muted">
			Point MytView at folders inside your media mount. Each library has a <b class="text-base-content"
				>format</b
			>
			— <span class="text-base-content">channels</span> (videos + <code>.info.json</code>),
			<span class="text-base-content">series</span> (TV shows with <code>.nfo</code> + seasons) or
			<span class="text-base-content">movies</span> (film folders with <code>movie.nfo</code> + posters) —
			and its own default visibility for newly-found items. Nothing is indexed until at least one
			library exists — to index the whole media folder as one, add a channels library with the folder
			left empty.
		</p>
	</div>
	<form method="POST" action="?/scan" use:enhance>
		<button
			class="whitespace-nowrap rounded-sm border border-line px-3 py-1.5 text-sm text-muted transition-colors hover:border-primary/60 hover:text-base-content"
			>Scan now</button
		>
	</form>
</div>

{#if errorMsg}
	<p class="mb-3 rounded-sm border border-error/40 bg-error/10 px-3 py-1.5 text-sm text-error">{errorMsg}</p>
{/if}
{#if scanBanner?.running && scanBanner.progress}
	<div class="mb-4">
		<ScanProgress progress={scanBanner.progress}>
			{#if goOn}
				You will be taken to {goOn.label} when this is done. Click anywhere on this page to stay here instead.
			{:else}
				Videos show up as they are read:
				<a href="/" class="text-primary hover:underline">open Recent</a>. You can leave this page, indexing carries on.
			{/if}
		</ScanProgress>
	</div>
{:else if scanBanner}
	<p class="mb-3 flex items-center gap-2 rounded-sm border border-line bg-base-200 px-3 py-1.5 text-sm text-muted">
		{#if scanBanner.running}
			<span class="h-3.5 w-3.5 flex-none animate-spin rounded-full border-2 border-primary/25 border-t-primary" aria-hidden="true"></span>
			{#if scanBanner.library}
				<span>Indexing <span class="text-base-content">{scanBanner.library}</span>: {scanBanner.videos.toLocaleString('en-US')} videos so far…</span>
			{:else}
				<span>Looking for changes…</span>
			{/if}
		{:else}
			<span>Indexing finished: {scanBanner.videos.toLocaleString('en-US')} videos.</span>
		{/if}
	</p>
{:else if scanStarted}
	<p class="mb-3 text-sm text-muted">Reading every library again in the background. Progress shows here and around your avatar.</p>
{/if}

<!-- existing libraries: one card each, dragged into the order every surface shows them in (the
     tabs here, the TV apps' promoted tabs, the library pickers) -->
<div class="mb-6">
	{#if cards.length === 0}
		<p class="rounded-lg border border-line px-3 py-4 text-sm text-muted">
			No libraries yet. Nothing is indexed until you add one below.
			<!-- The other way to fill a server: with what another one had (lib/server/backup.ts). An
			     owner who exists before any library does (MytView Desktop makes its own on a first
			     run) never sees the sign-up page, where a brand-new server offers this. -->
			<span class="mt-1.5 block" data-restore-offer>
				Moving from another MytView server?
				<a href="/admin/backup" class="text-primary hover:underline">Restore a backup</a>
				and its libraries come with it.
			</span>
		</p>
	{/if}
	<ul class="space-y-2 {drag ? 'select-none' : ''}">
		{#each cards as l, i (l.id)}
			<!-- svelte-ignore a11y_no_noninteractive_element_interactions (the pointer is one way to
			     move a card; the handle is a button and takes the arrow keys) -->
			<li
				use:cardEl={l.id}
				class="lib-card flex items-center gap-3 rounded-lg border bg-base-200 px-3 py-3 {drag?.id === l.id
					? 'dragging border-primary/70'
					: 'border-line'}"
				class:still
				style:transform={drag?.id === l.id
					? `translateY(${drag.dy}px) scale(1.012)`
					: settle?.id === l.id
						? `translateY(${settle.y}px)`
						: aside(i)
							? `translateY(${aside(i)}px)`
							: undefined}
				onpointerdown={(e) => cardDown(e, l.id)}
				onpointermove={(e) => drag && dragTo(e.clientY)}
				onpointerup={() => dragEnd(true)}
				onpointercancel={() => dragEnd(false)}
			>
				<button
					type="button"
					class="grip -my-1 -ml-1 flex h-9 w-7 flex-none items-center justify-center rounded-sm text-faint transition-colors hover:text-base-content focus-visible:text-base-content focus-visible:outline focus-visible:outline-1 focus-visible:outline-primary/70"
					aria-label="Move {l.name}: drag, or press the up and down arrow keys. Number {i + 1} of {cards.length}."
					disabled={cards.length < 2}
					onpointerdown={(e) => dragStart(e, l.id)}
					onkeydown={(e) => nudge(e, l.id)}
				>
					<svg viewBox="0 0 10 16" class="h-4 w-2.5 fill-current" aria-hidden="true">
						<circle cx="2" cy="2" r="1.5" /><circle cx="8" cy="2" r="1.5" />
						<circle cx="2" cy="8" r="1.5" /><circle cx="8" cy="8" r="1.5" />
						<circle cx="2" cy="14" r="1.5" /><circle cx="8" cy="14" r="1.5" />
					</svg>
				</button>
				<div class="min-w-0 flex-1">
					<div class="flex items-center gap-2">
						<span class="truncate font-medium text-base-content">{l.name}</span>
						<span class="rounded-sm px-1.5 py-0.5 font-mono text-[10px] {fmtBadge(l.format)}">{l.format}</span>
						{#if l.virtual}
							<span
								class="rounded-sm bg-info/15 px-1.5 py-0.5 text-[10px] text-info"
								title="A federation mapping target — no local folder; content syncs from a peer server"
								>federated</span
							>
						{:else if !l.exists}
							<span
								class="rounded-sm bg-warning/15 px-1.5 py-0.5 text-[10px] text-warning"
								title="This folder wasn't found under the media root">missing</span
							>
						{/if}
					</div>
					<div class="mt-0.5 truncate font-mono text-xs text-muted">
						{l.virtual ? 'no local folder (federated)' : `/media/${l.path}`} · new items {l.newPrivate ? 'private' : 'public'}{l.showInRecent ? '' : ' · not in Recent'}
					</div>
				</div>
				<button
					class="rounded-sm border border-line px-2 py-1 text-xs text-muted transition-colors hover:border-primary/60 hover:text-base-content"
					onclick={() => startEdit(l)}>Edit</button
				>
				<form method="POST" action="?/delete" use:enhance={afterSubmit}>
					<input type="hidden" name="id" value={l.id} />
					<button
						class="rounded-sm border border-line px-2 py-1 text-xs text-muted transition-colors hover:border-error/60 hover:text-error"
						>Delete</button
					>
				</form>
			</li>
		{/each}
	</ul>
	{#if cards.length > 1}
		<p class="mt-2 text-xs text-faint">
			Drag a library to change its place. This is the order of the tabs here and of the libraries in the apps.
		</p>
	{/if}
	{#if orderErr}<p class="mt-2 text-xs text-error">{orderErr}</p>{/if}
	<p class="sr-only" aria-live="polite">{announce}</p>
</div>

<!-- suggestions: folders of the media folder that look like libraries -->
{#if addedSuggested}
	<p class="mb-3 rounded-sm border border-line bg-base-200 px-3 py-1.5 text-sm text-muted">
		Added {addedSuggested.length === 1 ? 'one library' : `${addedSuggested.length} libraries`}:
		<span class="text-base-content">{addedSuggested.join(', ')}</span>. Indexing has started.
		{#each suggestErrors as e}<span class="block text-error">{e}</span>{/each}
	</p>
{/if}
<div class="mb-6 rounded-sm border border-line p-4">
	<div class="flex items-start justify-between gap-4">
		<div>
			<h2 class="text-sm font-semibold text-base-content">
				{found ? 'Found in your media folder' : 'Not sure what to add?'}
			</h2>
			{#if !found}
				<p class="mt-1 text-xs text-muted">
					{#if looking}
						<span class="inline-block animate-spin text-primary">⟳</span> Looking at your media folder…
					{:else}
						MytView can look at your media folder and suggest libraries. It only reads: nothing is
						added until you say so, and nothing in the folder is changed.
					{/if}
				</p>
			{/if}
		</div>
		<button
			type="button"
			disabled={looking}
			class="whitespace-nowrap rounded-sm border border-line px-3 py-1.5 text-sm text-muted transition-colors hover:border-primary/60 hover:text-base-content disabled:pointer-events-none disabled:opacity-40"
			onclick={look}>{found ? 'Look again' : 'Suggest libraries'}</button
		>
	</div>
	{#if lookErr}<p class="mt-2 text-xs text-error">{lookErr}</p>{/if}

	{#if found}
		{#if rows.length}
			<p class="mb-3 mt-1 max-w-[70ch] text-xs text-muted">
				These folders look like libraries. Untick what you do not want, change a name or a format, then
				add them. Nothing in your media folder is changed. Movies stay out of the Recent feed unless
				you tick "in Recent": a film collection is browsed from its own page.
			</p>
			<form method="POST" action="?/addSuggested" use:enhance={afterSuggested}>
				<div class="divide-y divide-line rounded-sm border border-line">
					{#each rows as r, i (r.path)}
						<div class="flex flex-wrap items-center gap-x-3 gap-y-2 px-3 py-2.5">
							<input
								type="checkbox"
								name="pick"
								value={i}
								bind:checked={r.on}
								aria-label="Add {r.name}"
								class="accent-primary"
							/>
							<input type="hidden" name="path:{i}" value={r.path} />
							<input class="{input} !w-44" name="name:{i}" bind:value={r.name} aria-label="Library name" />
							<select
								class="{input} !w-28"
								name="format:{i}"
								bind:value={r.format}
								aria-label="Format"
								onchange={() => {
									if (!r.recentTouched) r.showInRecent = showsInRecentByDefault(r.format);
								}}
							>
								<option value="channels">channels</option>
								<option value="series">series</option>
								<option value="movies">movies</option>
							</select>
							<div class="min-w-0 flex-1 basis-64">
								<div class="truncate font-mono text-xs text-base-content">/media/{r.path}</div>
								<div class="mt-0.5 text-xs {r.confident ? 'text-muted' : 'text-warning'}">{r.reason}</div>
								{#if r.examples.length}
									<div class="mt-0.5 truncate text-xs text-faint" title={r.examples.join(', ')}>
										{r.examples.join(' · ')}{r.items > r.examples.length ? ' · …' : ''}
									</div>
								{/if}
							</div>
							<label
								class="flex items-center gap-1.5 whitespace-nowrap text-xs text-muted"
								title="Show this library's items in the Recent feed. Search, genres and the library's own page are not affected."
							>
								<input
									type="checkbox"
									name="recent:{i}"
									bind:checked={r.showInRecent}
									onchange={() => (r.recentTouched = true)}
									class="accent-primary"
								/>
								in Recent
							</label>
						</div>
					{/each}
				</div>
				<button
					disabled={picked === 0}
					class="mt-3 rounded-sm bg-primary/90 px-4 py-1.5 text-sm font-medium text-base-100 hover:bg-primary disabled:pointer-events-none disabled:opacity-40"
					>{picked === 1 ? 'Add 1 library' : `Add ${picked} libraries`}</button
				>
			</form>
		{:else}
			<p class="mt-1 text-xs text-muted">
				{data.libraries.length
					? 'Nothing else in your media folder looks like a library.'
					: 'Nothing in your media folder looks like a library yet. A library is a folder of channels, of shows or of movies, each in a folder of its own.'}
			</p>
		{/if}
		{#if found.leftOut.length}
			<h3 class="mb-1 mt-4 text-xs font-semibold text-base-content">Left out</h3>
			<ul class="space-y-1 text-xs text-muted">
				{#each found.leftOut as l (l.path)}
					<li><span class="font-mono text-base-content">/media/{l.path}</span> · {l.reason}</li>
				{/each}
			</ul>
			<p class="mt-2 text-xs text-muted">Any folder can still be added by hand below.</p>
		{/if}
		{#if found.partial}
			<p class="mt-3 text-xs text-warning">
				This is a very large folder and it was not read to the end. Add what is missing by hand below.
			</p>
		{/if}
	{/if}
</div>

<!-- add / edit -->
<form
	method="POST"
	action={editId == null ? '?/add' : '?/update'}
	use:enhance={afterSubmit}
	class="rounded-sm border border-line p-4"
>
	<h2 class="mb-3 text-sm font-semibold text-base-content">
		{editId == null ? 'Add a library' : 'Edit library'}
	</h2>
	{#if editId != null}<input type="hidden" name="id" value={editId} />{/if}

	<div class="grid gap-3 sm:grid-cols-2">
		<label class="block">
			<span class="mb-1 block text-xs text-muted">Name</span>
			<input class={input} name="name" bind:value={name} placeholder="e.g. TV Shows" />
		</label>
		<label class="block">
			<span class="mb-1 block text-xs text-muted">Format</span>
			<!-- A virtual's format is inherited from the federated source and locked (the server
			     ignores/rejects changes; the disabled control just says so up front). -->
			<select class={input} name="format" bind:value={format} disabled={editingVirtual} onchange={formatChanged}>
				<option value="channels">channels — videos + .info.json</option>
				<option value="series">series — TV shows (.nfo + seasons)</option>
				<option value="movies">movies — films (movie.nfo + posters)</option>
			</select>
			{#if editingVirtual}<input type="hidden" name="format" value={format} />{/if}
		</label>
	</div>

	<div class="mt-3">
		<span class="mb-1 block text-xs text-muted">Folder</span>
		<div class="flex gap-2">
			<input
				class={input}
				name="path"
				bind:value={path}
				placeholder={editingVirtual ? 'no local folder (federated)' : '(media root)'}
				disabled={editingVirtual}
			/>
			<button
				type="button"
				disabled={editingVirtual}
				class="whitespace-nowrap rounded-sm border border-line px-3 text-sm text-muted transition-colors hover:border-primary/60 hover:text-base-content disabled:pointer-events-none disabled:opacity-40"
				onclick={openBrowser}>Browse…</button
			>
		</div>
		<p class="mt-1 font-mono text-[11px] text-muted">/media/{path}</p>
	</div>

	{#if browsing}
		<div class="mt-2 rounded-sm border border-line bg-base-200 p-2">
			<div class="mb-1.5 flex flex-wrap items-center gap-1 font-mono text-[11px] text-muted">
				<button type="button" class="hover:text-base-content" onclick={() => browse('')}>media</button>
				{#each crumbs as c, i}
					<span>/</span>
					<button
						type="button"
						class="hover:text-base-content"
						onclick={() => browse(crumbs.slice(0, i + 1).join('/'))}>{c}</button
					>
				{/each}
			</div>
			{#if browseErr}<p class="text-xs text-error">{browseErr}</p>{/if}
			<div class="max-h-48 overflow-y-auto">
				{#if browsePath}
					<button
						type="button"
						class="block w-full px-1 py-1 text-left text-sm text-muted hover:text-base-content"
						onclick={up}>../</button
					>
				{/if}
				{#each browseDirs as d}
					<button
						type="button"
						class="block w-full px-1 py-1 text-left text-sm text-base-content hover:text-primary"
						onclick={() => browse(browsePath ? browsePath + '/' + d : d)}>{d}/</button
					>
				{:else}
					<p class="px-1 py-1 text-xs text-muted">No subfolders here.</p>
				{/each}
			</div>
			<div class="mt-2 flex justify-end gap-2">
				<button
					type="button"
					class="rounded-sm border border-line px-2.5 py-1 text-xs text-muted hover:text-base-content"
					onclick={() => (browsing = false)}>Cancel</button
				>
				<button
					type="button"
					class="rounded-sm bg-primary/90 px-2.5 py-1 text-xs font-medium text-base-100 hover:bg-primary"
					onclick={() => {
						path = browsePath;
						browsing = false;
					}}>Use this folder</button
				>
			</div>
		</div>
	{/if}

	<label class="mt-3 flex items-center gap-2 text-sm text-base-content">
		<input type="checkbox" name="newPrivate" bind:checked={newPrivate} class="accent-primary" />
		New {format === 'series' ? 'shows' : format === 'movies' ? 'movie libraries' : 'channels'} in this library are private by default
	</label>

	<label class="mt-2 flex items-center gap-2 text-sm text-base-content">
		<input
			type="checkbox"
			name="showInRecent"
			bind:checked={showInRecent}
			onchange={() => (recentTouched = true)}
			class="accent-primary"
		/>
		Show this library’s items in the Recent feed
		<span class="font-mono text-[11px] text-muted">(uncheck for collections people browse deliberately — search and tags still find everything)</span>
	</label>

	<div class="mt-4 flex gap-2">
		<button class="rounded-sm bg-primary/90 px-4 py-1.5 text-sm font-medium text-base-100 hover:bg-primary"
			>{editId == null ? 'Add library' : 'Save'}</button
		>
		{#if editId != null}
			<button
				type="button"
				class="rounded-sm border border-line px-4 py-1.5 text-sm text-muted hover:text-base-content"
				onclick={reset}>Cancel</button
			>
		{/if}
	</div>
</form>

<!-- Cast photos: the one thing the server fetches from outside for a library (credits.ts). Saves on
     change; no scan needed, the switch acts on the next page someone opens. -->
<form
	method="POST"
	action="?/castImages"
	use:enhance={() =>
		async ({ update }) => {
			await update({ reset: false });
		}}
	class="mt-6 rounded-sm border border-line p-4"
>
	<h2 class="mb-1 text-sm font-semibold text-base-content">Cast photos</h2>
	<p class="mb-3 text-xs text-muted">
		Movies and shows list their cast from the metadata files in your library. Those files name each
		person's photo by its address on an image host. With this on, the server fetches a photo the first
		time someone opens the title, keeps it, and serves it itself, so the apps and the browser only ever
		talk to this server. With it off the server fetches nothing and people are shown by their initials.
	</p>
	<label class="flex items-center gap-2 text-sm text-base-content">
		<input
			type="checkbox"
			name="enabled"
			checked={data.castImages}
			class="accent-primary"
			onchange={(e) => e.currentTarget.form?.requestSubmit()}
		/>
		Fetch cast photos from the image hosts named in my metadata
	</label>
	<p class="mt-2 font-mono text-[11px] text-muted">
		Only these hosts are contacted, over https: {data.castImageHosts.join(', ')}.
		{#if form?.castSaved}<span class="text-primary">Saved.</span>{/if}
	</p>
</form>


<style>
	/* A library card. It follows the pointer exactly while carried (no transition on its transform),
	   and every other card slides to make room. `still`: the one frame after a drop in which the
	   cards that stood aside become the cards in those places, and nothing may animate. */
	.lib-card {
		position: relative;
		cursor: grab;
		transition:
			transform 170ms ease,
			box-shadow 170ms ease,
			border-color 170ms ease;
	}
	.lib-card.dragging {
		z-index: 10;
		cursor: grabbing;
		box-shadow: 0 14px 34px rgb(0 0 0 / 0.5);
		transition:
			box-shadow 170ms ease,
			border-color 170ms ease;
	}
	.lib-card.still {
		transition: none;
	}
	.grip {
		cursor: grab;
		touch-action: none; /* a finger on the handle moves the card, not the page */
	}
	.lib-card.dragging .grip {
		cursor: grabbing;
	}
	.grip:disabled {
		cursor: default;
		opacity: 0.3;
	}
	@media (prefers-reduced-motion: reduce) {
		.lib-card {
			transition: none;
		}
	}
</style>
