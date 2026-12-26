<script lang="ts">
	import { onMount } from 'svelte';
	import { enhance } from '$app/forms';
	import { invalidateAll } from '$app/navigation';
	import BackupUpload from '$lib/components/BackupUpload.svelte';
	import ScanProgress, { type Progress } from '$lib/components/ScanProgress.svelte';
	import { fileSize, type BackupSummary } from '$lib/backupSummary';
	import type { ActionData, PageData } from './$types';

	let { data, form }: { data: PageData; form: ActionData } = $props();

	let upload = $state('');
	let summary = $state<BackupSummary | null>(null);
	/** The kept copy whose "Restore" was pressed and waits for the second press. */
	let asked = $state('');
	let working = $state(false);

	const when = (ts: number) =>
		new Date(ts).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });

	/** Counts restores that went through: the upload box starts again after each (the file it
	 *  held is gone from the server, and its summary describes what is now the server's own). */
	let round = $state(0);

	// The media folder being read, drawn here as on the Libraries page: a restore starts a full
	// re-read, and this is the page the owner is on when it does (the same /api/status the header
	// ring polls; every second while a scan runs, every two otherwise). A restore is refused while
	// a scan runs, so the buttons wait for it too.
	type Reading = { running: boolean; videos: number; progress: Progress | null };
	let reading = $state<Reading | null>(null);
	let sawScan = false;
	async function look() {
		try {
			const r = await fetch('/api/status');
			if (!r.ok) return;
			const j = await r.json();
			if (j.scanning) {
				sawScan = true;
				reading = {
					running: true,
					videos: j.progress?.videos ?? 0,
					// The owner's status names every library of the scan (ScanProgress draws them).
					progress: j.progress?.libraries?.length ? (j.progress as Progress) : null
				};
			} else if (sawScan) {
				sawScan = false;
				reading = { running: false, videos: j.videos, progress: null };
				await invalidateAll(); // the library tabs, and this page's own counts
			} else if (reading?.running) {
				reading = null;
			}
		} catch {
			/* a moment without an answer: the next look tries again */
		}
	}
	onMount(() => {
		let stopped = false;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const loop = async () => {
			await look();
			if (!stopped) timer = setTimeout(loop, reading?.running ? 1000 : 2000);
		};
		loop();
		return () => {
			stopped = true;
			clearTimeout(timer);
		};
	});
	const scanning = $derived(!!reading?.running);

	// Every restore form on the page: one at a time, and the button says so while it runs.
	const submitting = () => {
		working = true;
		return async ({ result, update }: { result: { type: string }; update: () => Promise<void> }) => {
			await update();
			working = false;
			asked = '';
			if (result.type === 'redirect') {
				upload = '';
				summary = null;
				round++;
				await look(); // the re-read has started: show it now, not at the next look
			}
		};
	};

	const quiet =
		'rounded-lg border border-line px-3 py-1.5 text-xs text-muted transition-colors hover:border-primary/60 hover:text-base-content disabled:opacity-50';
	const loud =
		'rounded-lg bg-primary px-3 py-1.5 text-xs font-semibold text-primary-content hover:opacity-90 disabled:opacity-50';
</script>

<svelte:head><title>Backup · MytView</title></svelte:head>

<a href="/admin" class="mb-4 inline-flex gap-1.5 font-mono text-xs text-muted hover:text-base-content">← server</a>

<div class="max-w-2xl">
	<h1 class="text-xl font-bold tracking-tight">Backup</h1>
	<p class="mt-1 max-w-[70ch] text-[13px] leading-relaxed text-muted">
		A backup is one file with everything this server knows that is not in your media folder: the
		accounts, what everybody watched, the libraries, who sees what, the links to other servers and
		to Plex, the settings. With it you can bring this server back, or move to another one. Your
		videos are not in it, and the list of them is read from the media folder again.
	</p>

	{#if data.restored}
		<div class="mt-4 rounded-xl border border-primary/40 bg-base-200 p-3.5" data-restored>
			<div class="text-sm font-semibold">The backup is restored</div>
			<p class="mt-1 text-[13px] leading-relaxed text-muted">
				This server now has {data.accounts} account{data.accounts === 1 ? '' : 's'} and
				{data.libraries} librar{data.libraries === 1 ? 'y' : 'ies'}, and you are signed in as
				<span class="text-base-content">{data.owner}</span>, the owner.
				Phones and TVs that were signed in to another address sign in again at this one.
			</p>
			<p class="mt-2 text-[13px] leading-relaxed text-muted" data-after-restore>
				{#if data.readsAll}
					A backup does not hold the list of your videos, and this server had none for these
					libraries, so the media folder is read from the start, as on a first index. Everything
					else is already in place: a video shows as watched as soon as it is listed.
				{:else}
					The list of videos this server had is kept. Only what changed in the media folder is read.
				{/if}
			</p>
			{#if data.missing.length}
				<p class="mt-2 text-[13px] leading-relaxed text-warning">
					{data.missing.length === 1 ? 'One library points' : 'Some libraries point'} at a folder that
					is not in this server's media folder:
					{data.missing.map((l) => `${l.name} (${l.path || 'the media folder itself'})`).join(', ')}.
					Give {data.missing.length === 1 ? 'it' : 'each'} its folder on
					<a href="/admin/libraries" class="underline hover:text-base-content">Libraries</a>.
				</p>
			{/if}
			<a href="/" class="mt-2 inline-block font-mono text-xs text-primary hover:underline">Go to the library →</a>
		</div>
	{/if}

	{#if reading?.running && reading.progress}
		<div class="mt-4" data-reading>
			<ScanProgress progress={reading.progress}>
				Videos show up as they are read:
				<a href="/" class="text-primary hover:underline">open Recent</a>. You can leave this page,
				reading carries on.
			</ScanProgress>
		</div>
	{:else if reading}
		<p
			class="mt-4 flex items-center gap-2 rounded-lg border border-line bg-base-200 px-3 py-2 text-[13px] text-muted"
			data-reading
		>
			{#if reading.running}
				<span
					class="h-3.5 w-3.5 flex-none animate-spin rounded-full border-2 border-primary/25 border-t-primary"
					aria-hidden="true"
				></span>
				<span>Reading the media folder: {reading.videos.toLocaleString('en-US')} videos so far…</span>
			{:else}
				<span>The media folder has been read: {reading.videos.toLocaleString('en-US')} videos.</span>
			{/if}
		</p>
	{/if}

	{#if form?.error}
		<div class="mt-4 rounded-lg border border-error/40 bg-error/10 p-3 font-mono text-xs text-error" role="alert">
			{form.error}
		</div>
	{/if}

	<section class="mt-6 rounded-xl border border-line p-4">
		<h2 class="font-semibold">Download a backup</h2>
		<p class="mt-0.5 max-w-[70ch] text-[13px] leading-relaxed text-muted">
			Made now, while the server keeps running. Keep the file where you would keep a password: it
			holds every account's password in scrambled form, the sign-in of every device, and the keys
			of every link to another server or to Plex.
		</p>
		<a href="/admin/backup/download" download class="{loud} mt-3 inline-block">Download a backup</a>
	</section>

	<section class="mt-6 rounded-xl border border-line p-4">
		<h2 class="font-semibold">Copies this server keeps</h2>
		<p class="mt-0.5 max-w-[70ch] text-[13px] leading-relaxed text-muted">
			The server keeps a copy by itself before the first start of a new version and before every
			restore, the last {data.keptPerKind} of each, in the <span class="font-mono text-xs">backups</span>
			folder beside its database. They are on the same disk as the server, so they undo a mistake
			and do not replace a backup you keep somewhere else.
		</p>
		{#if data.copies.length === 0}
			<p class="mt-3 font-mono text-[11px] text-faint">None yet.</p>
		{:else}
			<ul class="mt-3 divide-y divide-line-soft">
				{#each data.copies as copy (copy.name)}
					<li class="flex flex-wrap items-center gap-x-3 gap-y-2 py-2.5">
						<div class="min-w-0 flex-1">
							<div class="text-[13px]">
								{copy.kind === 'update' ? `Before version ${copy.version} first started` : 'Before a restore'}
							</div>
							<div class="font-mono text-[11px] text-faint">{when(copy.at)} · {fileSize(copy.bytes)}</div>
						</div>
						{#if asked === copy.name}
							<form method="POST" action="?/restore" use:enhance={submitting} class="flex items-center gap-2">
								<input type="hidden" name="copy" value={copy.name} />
								<span class="font-mono text-[11px] text-muted">Replace what is here now?</span>
								<button disabled={working || scanning} class={loud}>{working ? 'Restoring…' : 'Replace'}</button>
								<button type="button" disabled={working} class={quiet} onclick={() => (asked = '')}>Cancel</button>
							</form>
						{:else}
							<a href="/admin/backup/download?copy={encodeURIComponent(copy.name)}" download class={quiet}>Download</a>
							<button
								type="button"
								class={quiet}
								disabled={scanning}
								title={scanning ? 'A restore can start when the media folder has been read' : undefined}
								onclick={() => (asked = copy.name)}>Restore…</button
							>
						{/if}
					</li>
				{/each}
			</ul>
		{/if}
	</section>

	<section class="mt-6 rounded-xl border border-line p-4">
		<h2 class="font-semibold">Restore a backup</h2>
		<p class="mt-0.5 mb-3 max-w-[70ch] text-[13px] leading-relaxed text-muted">
			Everything on this server is replaced by what the backup holds: the accounts, the watch
			state, the libraries, the sharing, the links, the settings. You stay signed in, with the name
			and the password you use now, as the owner. What is here now is kept first, in the list above.
		</p>
		<div class="max-w-md">
			{#key round}
				<BackupUpload bind:upload bind:summary />
			{/key}
			{#if summary}
				<form method="POST" action="?/restore" use:enhance={submitting} class="mt-3">
					<input type="hidden" name="upload" value={upload} />
					<button disabled={working || scanning} class={loud}>
						{working ? 'Restoring…' : 'Replace what is on this server with this backup'}
					</button>
					{#if scanning}
						<p class="mt-2 font-mono text-[11px] text-faint">
							The media folder is being read. A restore can start when that is done.
						</p>
					{/if}
				</form>
			{/if}
		</div>
	</section>
</div>
