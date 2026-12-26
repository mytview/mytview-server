<script lang="ts">
	import { enhance } from '$app/forms';
	import BackupUpload from '$lib/components/BackupUpload.svelte';
	import type { BackupSummary } from '$lib/backupSummary';
	import type { ActionData } from './$types';

	let { form }: { form: ActionData } = $props();

	let upload = $state('');
	let summary = $state<BackupSummary | null>(null);
	let working = $state(false);

	// An owner MytView Desktop made: a name and a password have to be chosen for it.
	const fromDesktop = $derived(!!summary?.appMadeOwner);
	// What the name field starts with: the name typed before a refusal, else the backup's owner
	// (but not the name MytView Desktop gives its own account, which nobody chose).
	const nameStart = $derived(
		(form && 'username' in form && form.username) || (summary && !fromDesktop ? summary.owner : '')
	);

	const field =
		'w-full rounded-lg border border-line bg-base-100 px-3 py-2 font-mono text-sm outline-none focus:border-primary/50';
</script>

<svelte:head><title>Restore a backup · MytView</title></svelte:head>

<div class="mx-auto mt-16 max-w-sm px-4 pb-16">
	<div class="mb-6 flex justify-center">
		<img src="/logo.png" alt="MytView" class="h-8 w-auto" />
	</div>

	<div class="flex flex-col gap-3 rounded-xl border border-line bg-base-200 p-6">
		<h1 class="text-sm font-semibold">Restore a backup</h1>
		<p class="text-[13px] leading-relaxed text-muted">
			Start this server with the accounts, the watch state, the libraries and the settings of
			another one. The file is the one you downloaded on that server's Backup page.
		</p>

		{#if form?.error}
			<div class="rounded-lg border border-error/40 bg-error/10 p-3 font-mono text-xs text-error" role="alert">
				{form.error}
			</div>
		{/if}

		<BackupUpload bind:upload bind:summary />

		{#if summary}
			<form
				method="POST"
				class="flex flex-col gap-3"
				use:enhance={() => {
					working = true;
					return async ({ update }) => {
						await update();
						working = false;
					};
				}}
			>
				<input type="hidden" name="upload" value={upload} />
				<p class="text-[13px] leading-relaxed text-muted">
					{#if fromDesktop}
						In MytView Desktop the owner signs in without a name or a password. Choose the ones
						the owner will use on this server.
					{:else}
						The owner in this backup is <span class="text-base-content">{summary.owner}</span>.
						Keep that name and its password, or set new ones here.
					{/if}
				</p>
				<input
					name="username"
					placeholder="owner's name"
					autocomplete="username"
					value={nameStart}
					required={fromDesktop}
					class={field}
				/>
				<input
					name="password"
					type="password"
					placeholder={fromDesktop ? 'password (min 6)' : 'new password, or empty to keep it'}
					autocomplete="new-password"
					required={fromDesktop}
					class={field}
				/>
				<button
					disabled={working}
					class="mt-1 rounded-lg bg-primary px-3 py-2 text-sm font-semibold text-primary-content hover:opacity-90 disabled:opacity-50"
				>
					{working ? 'Restoring…' : 'Restore'}
				</button>
			</form>
		{/if}

		<a href="/signup" class="text-center font-mono text-xs text-muted hover:text-base-content">
			Start with an empty server instead
		</a>
	</div>
</div>
