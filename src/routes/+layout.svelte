<script lang="ts">
	import '../app.css';
	import { onMount, type Snippet } from 'svelte';
	import { page } from '$app/state';
	import { goto, invalidateAll } from '$app/navigation';
	import { enhance } from '$app/forms';
	import { libraryHref } from '$lib/libraryHref';
	import { LAYOUT_OPTIONS, type Nav } from '$lib/layoutOptions';
	import { hostServersUrl } from '$lib/host';
	import type { LayoutData } from './$types';

	let { data, children }: { data: LayoutData; children: Snippet } = $props();

	// Search box: mirrors ?q on the Recent page; debounced; drives navigation.
	let q = $state(page.url.pathname === '/' ? (page.url.searchParams.get('q') ?? '') : '');
	let searchEl = $state<HTMLInputElement>();
	let searchTimer: ReturnType<typeof setTimeout>;
	function onSearch() {
		clearTimeout(searchTimer);
		searchTimer = setTimeout(() => {
			const v = q.trim();
			goto(v ? `/?q=${encodeURIComponent(v)}` : '/', { keepFocus: true });
		}, 220);
	}
	$effect(() => {
		const urlQ = page.url.pathname === '/' ? (page.url.searchParams.get('q') ?? '') : '';
		// NEVER clobber the box while the user is typing: our own debounced goto changes page.url
		// mid-word, and rebinding from the (one-keystroke-older) URL here is what "ate" characters
		// during fast typing. Sync from the URL only when the input isn't focused — i.e. on real
		// navigation (back/forward, a link, landing on /?q=…).
		if (document.activeElement !== searchEl) q = urlQ;
	});

	const path = $derived(page.url.pathname);
	const recentActive = $derived(path === '/');
	const channelsActive = $derived(path === '/channels' || path.startsWith('/channel/'));
	// Per-library nav: the ?library id currently shown (string form, for cheap comparison), or null.
	const currentLib = $derived(path === '/channels' ? page.url.searchParams.get('library') : null);
	// A movies library has no ?library page: its link is its poster wall, so that is where it is "on".
	const wall = $derived.by(() => {
		try {
			return decodeURIComponent(path).match(/^\/channel\/movies:(\d+)$/)?.[1] ?? null;
		} catch {
			return null;
		}
	});
	const libOn = (lib: { id: number; format: string }) =>
		(lib.format === 'movies' ? wall : currentLib) === String(lib.id);

	// Avatar monogram: initials from the username (up to two word-parts), fallback "?".
	const initials = $derived(
		(data.user?.username ?? '')
			.split(/[\s._-]+/)
			.filter(Boolean)
			.slice(0, 2)
			.map((s) => s[0])
			.join('')
			.toUpperCase() || '?'
	);

	// The menu's place (layout option "nav"): across the top, or at the side, open or collapsed. The
	// collapse button saves the choice to the account like every other appearance setting; `navAsked`
	// is what was just clicked, shown at once while the save is on its way.
	let navAsked = $state<Nav | null>(null);
	const nav = $derived(navAsked ?? data.layout.nav);

	// The server drew the page shell in this viewer's theme and layout (hooks + appearance.ts). Keep
	// it in step when an answer changes without a page load: signing in or out, picking another
	// theme, moving the menu.
	$effect(() => {
		const root = document.documentElement;
		root.dataset.theme = data.theme;
		for (const o of LAYOUT_OPTIONS) root.dataset[o.id] = o.id === 'nav' ? nav : data.layout[o.id];
	});

	// Inside MytView Desktop's window the app says where another server is picked (lib/host.ts).
	// Read in the browser only: a browser has no host, and the server never draws this.
	let hostServers = $state<string | null>(null);
	onMount(() => {
		hostServers = hostServersUrl();
	});

	// Account/actions dropdown — closes on navigation.
	let menuOpen = $state(false);
	$effect(() => {
		page.url.pathname;
		menuOpen = false;
	});

	let scanning = $state(false);
	let toast = $state('');
	let toastTimer: ReturnType<typeof setTimeout>;
	function flash(msg: string) {
		toast = msg;
		clearTimeout(toastTimer);
		toastTimer = setTimeout(() => (toast = ''), 3200);
	}
	async function rescan(full = false) {
		if (scanning) return;
		scanning = true;
		try {
			const r = await fetch(full ? '/api/scan?full=1' : '/api/scan', { method: 'POST' });
			if (!r.ok) throw new Error();
			const s = await r.json();
			flash(`Indexed ${s.videos} videos · ${s.channels} channels · ${s.elapsed_s}s`);
			await invalidateAll();
		} catch {
			flash('Scan failed');
		} finally {
			scanning = false;
		}
	}

	// Syncing indicator: reflects manual rescans AND server-side scans (startup / the
	// 5-min auto-rescan) via a light status poll, so mobile gets a cue too.
	let serverScanning = $state(false);
	let serverProgress = $state<{ library: string | null; videos: number } | null>(null);
	let lastScanSeq: number | null = null; // last seen scan-seq (plain var — drives no rendering)
	const syncing = $derived(scanning || serverScanning);
	async function pollStatus() {
		if (!data.user) return; // logged out (e.g. on /login) → nothing to poll, and avoids a redirect loop
		try {
			const r = await fetch('/api/status');
			if (r.status === 401) {
				// Session ended (revoked, or the server lost it) → bounce to sign-in, returning here. Catches
				// an expired session app-wide within one poll instead of a silent 401 until the next navigation.
				goto(`/login?next=${encodeURIComponent(location.pathname + location.search)}`);
				return;
			}
			if (r.ok) {
				const j = await r.json();
				serverScanning = j.scanning;
				serverProgress = j.progress ?? null;
				// A scan CHANGED the index since our last poll → re-run every load. Keyed on the seq
				// counter, not on watching the `scanning` flag flip — a fast scan (interval rescan, a
				// small library) completes BETWEEN polls and a flag-based check misses it, which is how
				// a just-added library's nav tab used to stay invisible until a hard refresh.
				if (lastScanSeq !== null && j.seq !== lastScanSeq) await invalidateAll();
				lastScanSeq = j.seq ?? null;
			}
		} catch {
			/* ignore */
		}
	}
	onMount(() => {
		pollStatus();
		const iv = setInterval(pollStatus, 8000);
		return () => clearInterval(iv);
	});

	// Pull-to-refresh (mobile): drag down at the top of the page to rescan.
	let pull = $state(0);
	let startY = 0;
	let pulling = false;
	function onTouchStart(e: TouchEvent) {
		if (data.user && !scanning && window.scrollY <= 0) {
			startY = e.touches[0].clientY;
			pulling = true;
		}
	}
	function onTouchMove(e: TouchEvent) {
		if (!pulling) return;
		const dy = e.touches[0].clientY - startY;
		pull = dy > 0 && window.scrollY <= 0 ? Math.min(dy * 0.5, 80) : 0;
	}
	function onTouchEnd() {
		if (!pulling) return;
		pulling = false;
		const go = pull > 55;
		pull = 0;
		if (go) rescan();
	}
</script>

<svelte:window
	ontouchstart={onTouchStart}
	ontouchmove={onTouchMove}
	ontouchend={onTouchEnd}
	onkeydown={(e) => {
		// `/` focuses the filter box from anywhere (Esc clears it and drops focus) — power-tool
		// affordance for the keyboard-first crowd; inert while typing in any field.
		const t = e.target as HTMLElement | null;
		const typing =
			!!t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable);
		if (e.key === '/' && !typing && !e.metaKey && !e.ctrlKey && !e.altKey) {
			e.preventDefault();
			searchEl?.focus();
			searchEl?.select();
		} else if (e.key === 'Escape' && t === searchEl) {
			q = '';
			onSearch();
			searchEl?.blur();
		}
	}}
/>

{#if data.user}
	<!-- Pull-to-refresh feedback ONLY (mobile, while dragging). An active scan is shown by the
	     spinning ring on the avatar instead — the old centered "syncing…" pill sat on top of the
	     search input on desktop. -->
	{#if pull > 0}
		<div
			class="pointer-events-none fixed inset-x-0 top-0 z-30 flex justify-center pt-[env(safe-area-inset-top)]"
			style="transform: translateY({pull - 10}px)"
		>
			<div class="mt-2 rounded-full border border-line bg-base-300 px-3 py-1 font-mono text-[11px] text-muted shadow-lg">
				<span class="inline-block">⟳</span>
				{pull > 55 ? 'release to rescan' : 'pull to rescan'}
			</div>
		</div>
	{/if}

	{#snippet menulink(href: string, label: string)}
		<a
			href={href}
			role="menuitem"
			class="block px-3.5 py-2 font-mono text-xs text-muted hover:bg-base-300 hover:text-base-content"
			>{label}</a
		>
	{/snippet}

	<!-- The few pictures the side menu needs, drawn here: one per kind of library, so two kinds are
	     told apart at a glance when the menu is collapsed. -->
	{#snippet glyph(kind: 'menu' | 'recent' | 'channels' | 'series' | 'movies' | 'library')}
		<svg
			viewBox="0 0 24 24"
			class="h-5 w-5 flex-none"
			fill="none"
			stroke="currentColor"
			stroke-width="1.7"
			stroke-linecap="round"
			stroke-linejoin="round"
			aria-hidden="true"
		>
			{#if kind === 'menu'}
				<path d="M4 7h16M4 12h16M4 17h16" />
			{:else if kind === 'recent'}
				<circle cx="12" cy="12" r="8.5" /><path d="M12 7.5V12l3 2" />
			{:else if kind === 'channels'}
				<rect x="3.5" y="5.5" width="17" height="13" rx="2.5" /><path d="M10.5 9.5v5l4-2.5z" />
			{:else if kind === 'series'}
				<rect x="3.5" y="7.5" width="17" height="11.5" rx="2" /><path d="M8.5 3.5 12 7l3.5-3.5" />
			{:else if kind === 'movies'}
				<rect x="4" y="4" width="16" height="16" rx="2" /><path
					d="M8 4v16M16 4v16M4 9h4M4 15h4M16 9h4M16 15h4"
				/>
			{:else}
				<rect x="4" y="4" width="6.5" height="6.5" rx="1" /><rect x="13.5" y="4" width="6.5" height="6.5" rx="1" /><rect
					x="4"
					y="13.5"
					width="6.5"
					height="6.5"
					rx="1"
				/><rect x="13.5" y="13.5" width="6.5" height="6.5" rx="1" />
			{/if}
		</svg>
	{/snippet}

	<header
		class="sticky top-0 z-20 flex min-h-14 items-center gap-2 border-b border-line bg-base-100/90 px-4 pt-[env(safe-area-inset-top)] backdrop-blur-md sm:gap-4 sm:px-[22px]"
	>
		{#if nav !== 'top'}
			<!-- The side menu's collapse button. Shown with the side menu (app.css decides: wide screens,
			     not in theater mode). It posts the choice to the account, from whichever page this is. -->
			<form
				method="POST"
				action="/account?/layout"
				class="side-toggle -ml-1.5 shrink-0"
				use:enhance={({ formData }) => {
					navAsked = formData.get('nav') as Nav;
					return async ({ update }) => {
						await update({ reset: false });
						navAsked = null;
					};
				}}
			>
				<input type="hidden" name="nav" value={nav === 'rail' ? 'side' : 'rail'} />
				<button
					aria-label={nav === 'rail' ? 'Open the menu' : 'Collapse the menu'}
					aria-expanded={nav === 'side'}
					aria-controls="side-nav"
					class="flex h-9 w-9 items-center justify-center rounded-full text-muted transition-colors hover:bg-base-200 hover:text-base-content"
				>
					{@render glyph('menu')}
				</button>
			</form>
		{/if}

		<a href="/" class="shrink-0">
			<img src="/logo.png" alt="MytView" class="h-7 w-auto" />
		</a>

		<nav class="top-nav flex shrink-0 gap-0.5 sm:gap-1" aria-label="Libraries">
			<a
				href="/"
				class="rounded-md px-2 py-1.5 text-[13px] font-medium transition-colors hover:bg-base-200 sm:px-3 {recentActive
					? 'text-base-content'
					: 'text-muted'}">Recent</a
			>
			{#if data.libraries.length > 0}
				<!-- One tab per configured library → /channels?library=<id>. Names are usually lowercase
				     ("shows"), so capitalize for a tidy tab without mutating the stored name. A MOVIES
				     library goes STRAIGHT to its poster wall (the one synthetic movies:<id> channel) —
				     a channels page listing a single tile would be a pointless hop. -->
				{#each data.libraries as lib (lib.id)}
					<a
						href={libraryHref(lib)}
						class="rounded-md px-2 py-1.5 text-[13px] font-medium capitalize transition-colors hover:bg-base-200 sm:px-3 {libOn(lib)
							? 'text-base-content'
							: 'text-muted'}">{lib.name}</a
					>
				{/each}
			{:else}
				<a
					href="/channels"
					class="rounded-md px-2 py-1.5 text-[13px] font-medium transition-colors hover:bg-base-200 sm:px-3 {channelsActive
						? 'text-base-content'
						: 'text-muted'}">Library</a
				>
			{/if}
		</nav>

		<input
			bind:this={searchEl}
			bind:value={q}
			oninput={onSearch}
			type="search"
			placeholder="filter titles"
			autocomplete="off"
			spellcheck="false"
			class="mr-auto min-w-0 flex-1 rounded-lg border border-line bg-base-200 px-3 py-2 font-mono text-[12.5px] outline-none transition-[width,border-color] duration-200 placeholder:text-faint focus:border-primary/50 lg:w-[280px] lg:flex-none lg:focus:w-[320px]"
		/>

		<!-- Everything else (account, admin, rescan, sign out) folds into this avatar menu. -->
		<button
			onclick={() => (menuOpen = !menuOpen)}
			aria-label="Account menu"
			aria-haspopup="menu"
			aria-expanded={menuOpen}
			title={syncing
				? serverProgress?.library
					? `Indexing ${serverProgress.library} — ${serverProgress.videos} videos…`
					: 'Scanning library…'
				: undefined}
			class="relative flex h-9 w-9 shrink-0 items-center justify-center rounded-full border bg-base-200 font-mono text-xs font-semibold text-base-content transition-colors hover:border-primary/60 {menuOpen
				? 'border-primary/60'
				: 'border-line'}"
		>
			{#if syncing}
				<!-- Scan-in-progress: a spinning amber arc AROUND the avatar — unmissable but takes no
				     space; the initials stay visible underneath (the tiny inline ⟳ was too easy to miss). -->
				<span
					class="absolute -inset-[3px] animate-spin rounded-full border-2 border-transparent border-t-primary border-r-primary/40"
					aria-hidden="true"
				></span>
			{/if}
			{initials}
		</button>
	</header>

	{#if menuOpen}
		<!-- Click-away backdrop + panel rendered OUTSIDE the header: the header's backdrop-blur creates a
		     containing block + stacking context, which would trap a fixed backdrop and mis-layer the panel. -->
		<button
			aria-label="Close menu"
			tabindex="-1"
			class="fixed inset-0 z-30 cursor-default"
			onclick={() => (menuOpen = false)}
		></button>
		<div
			role="menu"
			class="fixed top-[calc(3.25rem_+_env(safe-area-inset-top))] right-3 z-40 w-56 overflow-hidden rounded-xl border border-line bg-base-200 py-1 shadow-2xl sm:right-5"
		>
			<div class="px-3.5 py-2">
				<div class="truncate text-sm font-semibold">{data.user.username}</div>
				<div class="font-mono text-[11px] text-faint">{data.isOwner ? 'owner' : 'signed in'}</div>
			</div>
			<div class="border-t border-line-soft"></div>

			<!-- Personal first, then ONE owner entry. The per-page admin links used to live here and the
			     menu grew with every feature (federation + plex in one week); they now sit on the /admin
			     hub, which is where new admin surfaces go — the menu stays this length. Devices is
			     reachable from Account, which already links it. -->
			{@render menulink('/account', 'Account')}
			{@render menulink('/about', 'About MytView')}
			{@render menulink('/shares', 'Public links')}
			{#if data.canInvite}{@render menulink('/invite', 'Invite someone')}{/if}
			{#if data.isOwner}
				<div class="border-t border-line-soft"></div>
				{@render menulink('/admin', 'Server')}
			{/if}

			<div class="border-t border-line-soft"></div>
			<button
				role="menuitem"
				onclick={() => {
					menuOpen = false;
					rescan();
				}}
				disabled={scanning}
				class="block w-full px-3.5 py-2 text-left font-mono text-xs text-muted hover:bg-base-300 hover:text-base-content disabled:opacity-50"
				>{scanning ? 'Scanning…' : 'Rescan library'}</button
			>

			<div class="border-t border-line-soft"></div>
			{#if hostServers}
				<!-- Only inside the desktop app's window: its own page lists the servers (lib/host.ts).
				     rel="external": the address is the app's, not a page of this site. -->
				<a
					href={hostServers}
					rel="external"
					role="menuitem"
					class="block px-3.5 py-2 font-mono text-xs text-muted hover:bg-base-300 hover:text-base-content"
					>Switch server…</a
				>
			{/if}
			<form method="POST" action="/logout">
				<button
					role="menuitem"
					class="block w-full px-3.5 py-2 text-left font-mono text-xs text-muted hover:bg-base-300 hover:text-base-content"
					>Sign out</button
				>
			</form>
		</div>
	{/if}

	<div class="shell">
		{#if nav !== 'top'}
			<!-- The menu at the side: the header's links again, as a column with a picture each. Drawn only
			     for a viewer who chose it; app.css shows it on a wide screen and the header's links
			     everywhere else, so exactly one of the two is ever on the page for a reader. -->
			<nav id="side-nav" class="side-nav" aria-label="Libraries">
				<a href="/" class="side-link" class:is-on={recentActive} aria-current={recentActive ? 'page' : undefined}>
					{@render glyph('recent')}<span class="side-label">Recent</span>
				</a>
				{#each data.libraries as lib (lib.id)}
					<a
						href={libraryHref(lib)}
						class="side-link"
						class:is-on={libOn(lib)}
						aria-current={libOn(lib) ? 'page' : undefined}
						title={lib.name}
					>
						{@render glyph(lib.format)}<span class="side-label">{lib.name}</span>
					</a>
				{:else}
					<a href="/channels" class="side-link" class:is-on={channelsActive} aria-current={channelsActive ? 'page' : undefined}>
						{@render glyph('library')}<span class="side-label">Library</span>
					</a>
				{/each}
			</nav>
		{/if}
		<main class="wrap">
			{@render children()}
		</main>
	</div>

	{#if toast}
		<div
			class="fixed bottom-[calc(1.5rem_+_env(safe-area-inset-bottom))] left-1/2 z-50 -translate-x-1/2 rounded-lg border border-line bg-base-300 px-4 py-2.5 font-mono text-[12.5px] shadow-2xl"
		>
			{toast}
		</div>
	{/if}
{:else}
	{@render children()}
{/if}
