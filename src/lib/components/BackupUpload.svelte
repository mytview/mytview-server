<script lang="ts">
	/**
	 * Choosing a backup file and getting it to the server: the first half of a restore, the same
	 * on the first screen (/restore) and on the owner's Backup page. The file goes up in parts
	 * (the server takes no large request: lib/server/backup.ts); when the last one is in, the
	 * server says what the file holds and `upload` + `summary` are set for the page's own form.
	 * Nothing is restored here.
	 */
	import { backupContents, fileSize, type BackupSummary } from '$lib/backupSummary';

	let {
		upload = $bindable(''),
		summary = $bindable(null)
	}: { upload?: string; summary?: BackupSummary | null } = $props();

	let sent = $state(0);
	let total = $state(0);
	let busy = $state(false);
	let problem = $state('');

	const when = (ts: number) =>
		new Date(ts).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });

	async function choose(e: Event) {
		const input = e.currentTarget as HTMLInputElement;
		const file = input.files?.[0];
		if (!file) return;
		problem = '';
		summary = null;
		upload = '';
		sent = 0;
		total = file.size;
		busy = true;
		try {
			const started = await fetch('/restore/upload', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ size: file.size })
			});
			const begin = (await started.json().catch(() => ({}))) as { id?: string; part?: number; error?: string };
			if (!started.ok || !begin.id || !begin.part) {
				throw new Error(begin.error ?? 'The server did not take the file. Reload the page and try again.');
			}
			let found: BackupSummary | null = null;
			while (sent < file.size) {
				const res = await fetch(`/restore/upload?id=${begin.id}&offset=${sent}`, {
					method: 'PUT',
					headers: { 'content-type': 'application/octet-stream' },
					body: file.slice(sent, sent + begin.part)
				});
				const answer = (await res.json().catch(() => ({}))) as {
					received?: number;
					summary?: BackupSummary | null;
					error?: string;
				};
				if (!res.ok || typeof answer.received !== 'number') {
					throw new Error(answer.error ?? 'The upload stopped half way. Choose the file again.');
				}
				sent = answer.received;
				found = answer.summary ?? null;
			}
			if (!found) throw new Error('The server did not get the whole file. Choose it again.');
			upload = begin.id;
			summary = found;
		} catch (err) {
			problem = (err as Error).message;
			input.value = '';
		} finally {
			busy = false;
		}
	}
</script>

<div class="flex flex-col gap-3">
	<input
		type="file"
		accept=".db,application/octet-stream"
		onchange={choose}
		disabled={busy}
		aria-label="Backup file"
		class="w-full rounded-lg border border-line bg-base-100 px-3 py-2 font-mono text-xs text-muted file:mr-3 file:rounded-sm file:border-0 file:bg-base-300 file:px-2.5 file:py-1 file:font-mono file:text-xs file:text-base-content disabled:opacity-50"
	/>

	{#if busy}
		<div>
			<div class="h-1.5 overflow-hidden rounded-full bg-base-300">
				<div
					class="h-full rounded-full bg-primary transition-[width]"
					style:width="{total ? Math.round((sent / total) * 100) : 0}%"
				></div>
			</div>
			<div class="mt-1 font-mono text-[11px] text-faint">
				{fileSize(sent)} of {fileSize(total)}
			</div>
		</div>
	{/if}

	{#if problem}
		<div class="rounded-lg border border-error/40 bg-error/10 p-3 font-mono text-xs text-error" role="alert">
			{problem}
		</div>
	{/if}

	{#if summary}
		<div class="rounded-lg border border-line bg-base-100 p-3" data-backup-summary>
			<div class="text-sm font-semibold">
				{summary.createdAt ? `Backup of ${when(summary.createdAt)}` : 'A copy of a MytView database'}
			</div>
			<div class="mt-1 font-mono text-[11px] text-muted">{backupContents(summary)}</div>
			{#if summary.libraries.length}
				<div class="mt-1 font-mono text-[11px] text-faint">{summary.libraries.join(', ')}</div>
			{/if}
			<div class="mt-1 font-mono text-[11px] text-faint">
				{summary.origin === 'desktop' ? 'From MytView Desktop' : 'From a MytView server'}{summary.serverVersion
					? `, version ${summary.serverVersion}`
					: ''} · {fileSize(summary.bytes)}
			</div>
		</div>
	{/if}
</div>
