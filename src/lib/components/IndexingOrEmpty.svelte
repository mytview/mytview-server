<script lang="ts">
	import { onMount } from 'svelte';
	import { invalidateAll } from '$app/navigation';
	import ScanProgress, { type Progress } from './ScanProgress.svelte';
	import { libraryHref } from '$lib/libraryHref';

	// `recent`: this is the Recent feed's empty state (the libraries page uses the card too), with
	// the libraries to point at when the index holds videos and none of them belongs in the feed.
	let {
		q = '',
		isOwner = false,
		recent = false,
		libraries = []
	}: {
		q?: string;
		isOwner?: boolean;
		recent?: boolean;
		libraries?: { id: number; name: string; format: 'channels' | 'series' | 'movies' }[];
	} = $props();

	type Status = {
		scanning: boolean;
		everScanned: boolean;
		error: string | null;
		videos: number;
		/** Live scan progress (server-owned; null unless a scan is running). The owner's also lists
		 *  every library of the scan (`libraries`), which ScanProgress draws. */
		progress: Progress | null;
		/** Owner has defined libraries — drives "add a library" vs "check your libraries" guidance. */
		librariesConfigured?: boolean;
	};
	let status = $state<Status | null>(null);
	let timer: ReturnType<typeof setInterval> | undefined;

	async function poll() {
		try {
			const r = await fetch('/api/status');
			if (!r.ok) return;
			const s: Status = await r.json();
			const before = status?.videos ?? 0;
			status = s;
			if (s.videos > 0) {
				// The scan found something: reload, which replaces this card with the feed if any of it
				// belongs here. It may not (a library kept out of Recent), so while the scan runs keep
				// looking, and reload again as more arrives; once it is over there is nothing to wait for.
				if (!s.scanning) clearInterval(timer);
				if (s.videos !== before || !s.scanning) await invalidateAll();
			}
		} catch {
			/* ignore; try again next tick */
		}
	}

	onMount(() => {
		if (q) return; // a search that matched nothing — not an indexing state
		poll();
		timer = setInterval(poll, 2000);
		return () => clearInterval(timer);
	});
</script>

{#if !q && !status?.error && status?.scanning && status.progress?.libraries?.length}
	<!-- The owner, while the first index runs: the same card as on the Libraries page. -->
	<div class="mx-auto max-w-2xl"><ScanProgress progress={status.progress} /></div>
{:else}
<div
	class="rounded-xl border border-dashed border-line p-10 text-center font-mono text-sm text-muted"
>
	{#if q}
		No titles match “{q}”.
	{:else if status?.error}
		Scan error: {status.error}<br />Check <code class="text-primary">MEDIA_ROOT</code>.
	{:else if status && status.everScanned && status.videos === 0}
		{#if isOwner && !status.librariesConfigured}
			<!-- Fresh install, implicit scan of /media found nothing — the media is almost certainly
			     movies/shows (no .info.json), so the fix is a library with the right FORMAT, not the mount. -->
			Nothing indexed yet — point MytView at your media.
			<div class="mt-4">
				<a
					href="/admin/libraries"
					class="inline-block rounded-sm bg-primary/90 px-4 py-1.5 font-sans text-sm font-medium text-base-100 transition-colors hover:bg-primary"
					>Add your first library</a
				>
			</div>
			<div class="mt-3 text-xs text-faint">
				pick a folder and its format — channels, series or movies;<br />
				if the folder browser shows nothing, check the media mount
			</div>
			<div class="mt-3 text-xs text-faint">
				moving from another MytView server?
				<a href="/admin/backup" class="text-muted underline hover:text-base-content">restore a backup</a>
			</div>
		{:else if isOwner}
			Nothing indexed. Check your
			<a href="/admin/libraries" class="text-primary hover:underline">libraries</a>’ folders and
			formats, then hit Rescan.
		{:else}
			Nothing here yet — ask the server owner for access.
		{/if}
	{:else if recent && status && !status.scanning && status.videos > 0}
		<!-- Indexed, and none of it belongs in this feed: the libraries are kept out of Recent (movies
		     are by default), or this account has hidden every channel. Not an indexing state: before
		     this branch existed the card below spun forever on a server that holds only films. -->
		Nothing to show in Recent. What is on this server is in its libraries:
		{#if libraries.length}
			<div class="mt-4 flex flex-wrap justify-center gap-2 font-sans">
				{#each libraries as lib (lib.id)}
					<a
						href={libraryHref(lib)}
						class="rounded-sm bg-primary/90 px-4 py-1.5 text-sm font-medium capitalize text-base-100 transition-colors hover:bg-primary"
						>{lib.name}</a
					>
				{/each}
			</div>
		{/if}
		{#if isOwner}
			<div class="mt-3 text-xs text-faint">
				to list a library here, tick “Show this library’s items in the Recent feed” on
				<a href="/admin/libraries" class="text-primary hover:underline">Libraries</a>
			</div>
		{/if}
	{:else}
		<!-- Indexing, as an account that is not the owner sees it (the owner gets the card above):
		     the same looping ring as the one around the avatar, and the count as it grows. -->
		<div class="mx-auto mb-4 h-10 w-10 animate-spin rounded-full border-[3px] border-primary/15 border-t-primary border-r-primary/50" aria-hidden="true"></div>
		{#if status?.progress?.library}
			Indexing <span class="text-base-content">{status.progress.library}</span>
			<div class="mt-1 text-lg font-semibold tabular-nums text-primary">{status.progress.videos.toLocaleString('en-US')}</div>
			<div class="text-xs text-faint">videos so far</div>
		{:else if status?.progress}
			Finishing up…
		{:else}
			Indexing your library…
			<div class="mt-2 text-xs text-faint">this can take a moment on first run</div>
		{/if}
	{/if}
</div>
{/if}
