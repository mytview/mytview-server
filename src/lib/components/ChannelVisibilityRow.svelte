<script lang="ts">
	import { untrack } from 'svelte';
	import { enhance } from '$app/forms';

	let {
		channel,
		users,
		links = [],
		libraryUserIds = [],
		hidden = false,
		banded = false,
		focusUserId = null,
		onPrivateChange,
		onGrantsChange
	}: {
		channel: {
			id: string;
			name: string;
			library_id?: number | null;
			private: boolean;
			grantedUserIds: number[];
		};
		users: { id: number; username: string }[];
		/** Federated servers as additional share principals (allow-list, independent of `private`).
		 *  A whole-library grant renders the box checked+locked — the library header controls it. */
		links?: { id: number; name: string; grantedChannelIds: string[]; grantedLibraryIds: number[] }[];
		/** Users who have this channel's WHOLE LIBRARY (the tick on the library's own row): their box
		 *  here is on and locked, like a server's, and the library row is where it changes. */
		libraryUserIds?: number[];
		hidden?: boolean;
		/** Every second shown row of a library carries a band (the page counts; see there). */
		banded?: boolean;
		focusUserId?: number | null;
		onPrivateChange?: (isPrivate: boolean) => void;
		/** The row's ticks changed (users, then federated servers), so the library's own row can show
		 *  "some of it" without a reload. */
		onGrantsChange?: (userIds: number[], linkIds: number[]) => void;
	} = $props();

	// Seed from props, then own it locally (untrack silences the "captures initial value" note — the row
	// owns its state; the page bumps a key to remount + re-seed after a bulk action).
	let priv = $state(untrack(() => channel.private));
	let grantedIds = $state<number[]>(untrack(() => [...channel.grantedUserIds]));
	// Ticks of users whose box is LOCKED here because the whole library is theirs. Their box is not
	// one of the group's, and a checkbox group is rebuilt from its own boxes on every change, so
	// these are held apart, as they came, and sent along unchanged with every save: the tick is
	// there again when the library's tick is taken away. (The page remounts the row whenever a
	// library tick changes, so "as they came" is current.)
	let keptIds = $state<number[]>(
		untrack(() => channel.grantedUserIds.filter((id) => libraryUserIds.includes(id)))
	);
	let fedIds = $state<number[]>(
		untrack(() => links.filter((l) => l.grantedChannelIds.includes(channel.id)).map((l) => l.id))
	);
	let status = $state<'idle' | 'saving' | 'saved' | 'error'>('idle');

	let form: HTMLFormElement;
	let saveTimer: ReturnType<typeof setTimeout>;
	// Auto-save: debounce so rapid grant toggles batch into one POST. The row's form always carries the
	// FULL grant set (checkboxes for every user, even ones hidden by the focus filter), so a save never
	// silently drops another user's grant.
	function scheduleSave() {
		clearTimeout(saveTimer);
		saveTimer = setTimeout(() => form?.requestSubmit(), 300);
		// After the tick that called this has reached the two lists, whichever handler ran first.
		queueMicrotask(() => onGrantsChange?.([...new Set([...grantedIds, ...keptIds])], [...fedIds]));
	}
	function togglePrivate(e: Event) {
		priv = (e.currentTarget as HTMLInputElement).checked;
		if (!priv) {
			grantedIds = []; // public → no grants (matches the server, which clears them)
			keptIds = [];
		}
		onPrivateChange?.(priv);
		scheduleSave();
	}
</script>

<form
	bind:this={form}
	method="POST"
	action="?/setVisibility"
	class:hidden
	class="flex items-center gap-2 border-b border-line-soft py-1.5 transition-colors last:border-b-0 hover:bg-base-content/15 {banded
		? 'bg-base-content/4'
		: ''}"
	use:enhance={() => {
		status = 'saving';
		// No update() — the row owns its state; re-running the page load on every change would be wasteful.
		return async ({ result }) => {
			if (result.type === 'success') {
				status = 'saved';
				setTimeout(() => {
					if (status === 'saved') status = 'idle';
				}, 1400);
			} else {
				status = 'error';
			}
		};
	}}
>
	<input type="hidden" name="channelId" value={channel.id} />
	<!-- Indented under its library's name, and smaller than it: the library's row is the parent. -->
	<span class="min-w-[9rem] flex-1 truncate pl-11 text-[13px]" title={channel.name}
		>{channel.name}</span
	>

	<span
		class="w-4 shrink-0 text-center text-[11px] {status === 'error'
			? 'text-error'
			: status === 'saved'
				? 'text-primary'
				: status === 'saving'
					? 'text-faint'
					: 'text-transparent'}"
		aria-live="polite"
	>
		{status === 'saving' ? '⟳' : status === 'saved' ? '✓' : status === 'error' ? '!' : '·'}
	</span>

	<div class="flex w-16 shrink-0 justify-center">
		<input
			type="checkbox"
			name="private"
			checked={priv}
			onchange={togglePrivate}
			class="accent-primary"
			aria-label="private"
		/>
	</div>

	{#each users as u (u.id)}
		<div
			class="flex w-20 shrink-0 justify-center"
			class:hidden={focusUserId !== null && focusUserId !== u.id}
		>
			{#if priv && libraryUserIds.includes(u.id)}
				<!-- The whole library is ticked for this user: on and locked (no name, so it is never
				     submitted; the library's own row is the control). A tick the user had on this very
				     channel is still sent, so it is there again if the library's tick is taken away. -->
				{#if keptIds.includes(u.id)}<input type="hidden" name="grant" value={u.id} />{/if}
				<input
					type="checkbox"
					checked
					disabled
					class="accent-primary opacity-60"
					aria-label="{u.username} (whole library shared)"
					title="{u.username} has the whole library: use the library's row to change"
				/>
			{:else}
				<input
					type="checkbox"
					name="grant"
					value={u.id}
					bind:group={grantedIds}
					disabled={!priv}
					onchange={scheduleSave}
					class="accent-primary disabled:opacity-25"
					aria-label={u.username}
					title={priv ? u.username : `${u.username}: only applies to private channels`}
				/>
			{/if}
		</div>
	{/each}

	{#each links as l (l.id)}
		{@const covered = channel.library_id != null && l.grantedLibraryIds.includes(channel.library_id)}
		<div class="flex w-20 shrink-0 justify-center">
			{#if covered}
				<!-- Whole-library grant covers it: locked on (no name → never submitted; the library
				     header's "whole" toggle is the control). -->
				<input
					type="checkbox"
					checked
					disabled
					class="accent-info opacity-60"
					aria-label="{l.name} (whole library shared)"
					title="{l.name} has the whole library: use the library's row to change"
				/>
			{:else}
				<input
					type="checkbox"
					name="fedgrant"
					value={l.id}
					bind:group={fedIds}
					onchange={scheduleSave}
					class="accent-info"
					aria-label={l.name}
					title="Share “{channel.name}” with {l.name}'s server"
				/>
			{/if}
		</div>
	{/each}
</form>
