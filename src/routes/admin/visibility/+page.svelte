<script lang="ts">
	import { untrack } from 'svelte';
	import { enhance } from '$app/forms';
	import { invalidateAll } from '$app/navigation';
	import type { SubmitFunction } from '@sveltejs/kit';
	import ChannelVisibilityRow from '$lib/components/ChannelVisibilityRow.svelte';
	import type { PageData } from './$types';

	let { data }: { data: PageData } = $props();

	const filters = ['all', 'private', 'public'] as const;
	type Filter = (typeof filters)[number];

	let query = $state('');
	let filter = $state<Filter>('all');
	let focusUser = $state<number | null>(null); // narrow the matrix to one user's column

	// Live private state, seeded ONCE from load (untrack) and kept current by each row's onPrivateChange,
	// so the count + private/public filter stay accurate the instant you toggle a channel (no reload).
	let privateById = $state<Record<string, boolean>>(
		untrack(() => Object.fromEntries(data.channels.map((c) => [c.id, c.private])))
	);
	const privateCount = $derived(Object.values(privateById).filter(Boolean).length);

	// The same for each channel's ticks (users, federated servers), kept current by the rows, so a
	// library's own row can say "some of it" the moment a channel inside it is ticked.
	const seedGrants = () => Object.fromEntries(data.channels.map((c) => [c.id, c.grantedUserIds]));
	const seedFed = () =>
		Object.fromEntries(
			data.channels.map((c) => [
				c.id,
				data.links.filter((l) => l.grantedChannelIds.includes(c.id)).map((l) => l.id)
			])
		);
	let grantsById = $state<Record<string, number[]>>(untrack(seedGrants));
	let fedById = $state<Record<string, number[]>>(untrack(seedFed));

	// Rows stay mounted (so a row keeps its edits) — we just hide the ones that don't match.
	function passes(ch: { id: string; name: string }): boolean {
		if (query && !ch.name.toLowerCase().includes(query.toLowerCase())) return false;
		if (filter === 'private') return !!privateById[ch.id];
		if (filter === 'public') return !privateById[ch.id];
		return true;
	}

	// A bulk action (a column's all/none, a box on a library's own row) changed many rows on the
	// server. Reload the data, re-seed the live maps, and bump `version` so the locally-owned rows
	// remount and re-seed their private + grant state. `boxes` re-draws the library rows' own boxes
	// from the data whatever the outcome: a box the browser flipped must not stay flipped when the
	// server said no.
	let version = $state(0);
	let boxes = $state(0);
	let bulkMsg = $state('');
	let bulkMsgTimer: ReturnType<typeof setTimeout>;
	function afterBulk(successMsg: string): SubmitFunction {
		return () =>
			async ({ result }) => {
				if (result.type === 'success') {
					await invalidateAll();
					privateById = Object.fromEntries(data.channels.map((c) => [c.id, c.private]));
					grantsById = seedGrants();
					fedById = seedFed();
					version++;
					bulkMsg = successMsg;
				} else {
					bulkMsg = 'That didn’t work. Try again.';
				}
				boxes++;
				clearTimeout(bulkMsgTimer);
				bulkMsgTimer = setTimeout(() => (bulkMsg = ''), 2600);
			};
	}

	// A box on a library's own row: one form each, sent when the box changes. `ask` is for a click
	// that cannot be taken back with another click: making a library public (more is shown to more
	// people, and its ticks go), and unticking somebody who also has channels ticked one by one
	// (those go too). Saying no puts the box back as it was.
	function sendBox(e: Event, was: Tri, ask?: string) {
		const box = e.currentTarget as HTMLInputElement;
		if (ask && !confirm(ask)) {
			box.checked = was === 'all';
			box.indeterminate = was === 'some';
			return;
		}
		box.form?.requestSubmit();
	}

	const miniBtn =
		'rounded-sm border border-line px-1.5 py-0.5 font-mono text-[10px] leading-none text-muted transition-colors hover:border-primary/60 hover:text-base-content';

	// Sections start COLLAPSED — the library row (with its whole-library share) is the overview;
	// expand a section for per-channel detail. An active search/filter/focus force-expands so a
	// match can never hide inside a collapsed section.
	let open = $state<Record<string, boolean>>({});
	const forceOpen = $derived(query !== '' || filter !== 'all' || focusUser !== null);
	const isOpen = (id: number | null): boolean => forceOpen || !!open[String(id)];

	// Rows grouped by LIBRARY (owner-defined order, channels in no library last). A library's own
	// row carries the boxes for the whole of it: private, each user, each federated server.
	type Channel = (typeof data.channels)[number];
	type Library = (typeof data.libraries)[number];
	type Link = (typeof data.links)[number];
	type Group = {
		id: number | null;
		name: string;
		lib: Library | null;
		channels: Channel[];
		/** A library that IS one channel (a movies library is one collection): there is nothing to
		 *  open, so its own row is the only row and its boxes stand for the channel's. */
		single: boolean;
	};
	const groups = $derived.by(() => {
		const byLib = new Map<number | null, Channel[]>();
		for (const c of data.channels) {
			const k = c.library_id ?? null;
			if (!byLib.has(k)) byLib.set(k, []);
			byLib.get(k)!.push(c);
		}
		const out: Group[] = [];
		for (const l of data.libraries) {
			const channels = byLib.get(l.id) ?? [];
			out.push({
				id: l.id,
				name: l.name,
				lib: l,
				channels,
				single: l.format === 'movies' && channels.length <= 1
			});
		}
		if (byLib.has(null))
			out.push({ id: null, name: 'Unassigned', lib: null, channels: byLib.get(null)!, single: false });
		return out;
	});
	// Every second row that is SHOWN in its library gets a band, so the eye can follow a name across
	// to its boxes on a wide window. Worked out here, not with a CSS "every second child": the rows a
	// filter hides are still in the page, and the count starts again under each library.
	const banded = $derived.by(() => {
		const out = new Set<string>();
		for (const g of groups) {
			let i = 0;
			for (const c of g.channels) if (passes(c) && i++ % 2 === 1) out.add(c.id);
		}
		return out;
	});
	// The channels that have a row of their own (a one-channel library's channel has none).
	const rowChannels = $derived(groups.filter((g) => !g.single).flatMap((g) => g.channels));
	const anyShown = $derived(rowChannels.some(passes));

	// What a library's own box shows: all of it, none of it, or some (drawn as a dash).
	type Tri = 'all' | 'some' | 'none';
	const privCount = (g: Group) => g.channels.filter((c) => privateById[c.id]).length;
	/** Private: every channel in it AND what arrives later (the library's default for new items).
	 *  A one-channel library is its channel; an empty one is its default. */
	function privState(g: Group): Tri {
		const n = g.channels.length;
		const p = privCount(g);
		const later = !!g.lib?.newPrivate;
		if (n === 0) return later ? 'all' : 'none';
		if (g.single) return p === n ? 'all' : 'none';
		if (p === n && later) return 'all';
		if (p === 0 && !later) return 'none';
		return 'some';
	}
	const userCount = (g: Group, uid: number) =>
		g.channels.filter((c) => (grantsById[c.id] ?? []).includes(uid)).length;
	/** A user: the whole library (now and later), or some channels ticked one by one. In a
	 *  one-channel library the channel's tick is the whole of it. */
	function userState(g: Group, uid: number): Tri {
		if (g.lib?.grantedUserIds.includes(uid)) return 'all';
		const k = userCount(g, uid);
		if (k === 0) return 'none';
		return g.single ? 'all' : 'some';
	}
	const linkCount = (g: Group, link: Link) =>
		g.channels.filter((c) => (fedById[c.id] ?? []).includes(link.id)).length;
	function linkState(g: Group, link: Link): Tri {
		if (g.id != null && link.grantedLibraryIds.includes(g.id)) return 'all';
		const k = linkCount(g, link);
		if (k === 0) return 'none';
		return g.single ? 'all' : 'some';
	}
	const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
	/** What is counted beside a library's name. */
	function countLabel(g: Group): string {
		if (g.single) {
			const films = g.channels[0]?.videoCount ?? 0;
			return films ? plural(films, 'movie', 'movies') : 'empty';
		}
		if (g.channels.length === 0) return 'empty';
		return String(g.channels.length);
	}
</script>

<svelte:head><title>Sharing · MytView</title></svelte:head>

<a
	href="/channels"
	class="mb-4 inline-flex gap-1.5 font-mono text-xs text-muted hover:text-base-content">← channels</a
>

<h1 class="mb-1 text-xl font-bold">Sharing</h1>
<p class="mb-5 max-w-[70ch] text-[13px] leading-relaxed text-muted">
	Who sees what: your <span class="text-base-content">users</span> and any
	<span class="text-info">⇄ federated servers</span>. What is public is visible to every user; mark
	it <span class="text-base-content">private</span> and tick who it is shared with. The boxes on a
	<span class="text-base-content">library's own row</span> are for the whole library: private there
	covers everything in it and what arrives later, and a user or a server ticked there gets all of
	it, now and later. Open a library to share one channel at a time. A federated server gets nothing
	until ticked.
	<span class="text-faint">Changes save automatically.</span>
</p>

{#if data.channels.length === 0 && data.libraries.length === 0}
	<div class="rounded-xl border border-line bg-base-200 px-4">
		<p class="py-6 font-mono text-sm text-muted">No channels indexed yet.</p>
	</div>
{:else}
	<div class="mb-3 flex flex-wrap items-center gap-2">
		<input
			bind:value={query}
			type="search"
			placeholder="filter channels"
			autocomplete="off"
			spellcheck="false"
			class="min-w-0 flex-1 rounded-lg border border-line bg-base-200 px-3 py-2 font-mono text-[12.5px] outline-none placeholder:text-faint focus:border-primary/50 sm:max-w-xs"
		/>
		<div class="flex rounded-lg border border-line bg-base-200 p-0.5 font-mono text-[11px]">
			{#each filters as f (f)}
				<button
					onclick={() => (filter = f)}
					class="rounded-md px-2.5 py-1 capitalize transition-colors {filter === f
						? 'bg-base-300 text-base-content'
						: 'text-muted hover:text-base-content'}">{f}</button
				>
			{/each}
		</div>
		{#if data.users.length > 1}
			<select
				bind:value={focusUser}
				class="rounded-lg border border-line bg-base-200 px-2.5 py-1.5 font-mono text-[11px] text-muted outline-none focus:border-primary/50"
			>
				<option value={null}>all users</option>
				{#each data.users as u (u.id)}<option value={u.id}>{u.username}</option>{/each}
			</select>
		{/if}
		<span class="font-mono text-[11px] text-faint">
			{privateCount} private · {data.channels.length} total
		</span>
		{#if bulkMsg}<span class="font-mono text-[11px] text-primary">{bulkMsg}</span>{/if}
	</div>

	<div class="rounded-xl border border-line bg-base-200">
		<div class="overflow-x-auto px-4">
			<!-- Matrix header: column labels + per-column all/none bulk actions -->
			<div class="flex items-end gap-2 border-b border-line py-2.5">
				<div
					class="min-w-[9rem] flex-1 font-mono text-[10px] font-semibold tracking-widest text-faint uppercase"
				>
					Library
				</div>
				<div class="w-4 shrink-0"></div>
				<div class="flex w-16 shrink-0 flex-col items-center gap-1">
					<span class="font-mono text-[10px] font-semibold tracking-wider text-faint uppercase"
						>Priv</span
					>
					<div class="flex gap-0.5">
						<form
							method="POST"
							action="?/setAllVisibility"
							use:enhance={afterBulk('Everything is private, new arrivals included.')}
						>
							<input type="hidden" name="mode" value="private" />
							<button
								title="Make everything private, in every library, including what arrives later"
								class={miniBtn}>all</button
							>
						</form>
						<form
							method="POST"
							action="?/setAllVisibility"
							use:enhance={afterBulk('Everything is public.')}
						>
							<input type="hidden" name="mode" value="public" />
							<button
								title="Make everything public, in every library, including what arrives later"
								class={miniBtn}
								onclick={(e) => {
									if (
										!confirm(
											'Make everything public? Every user will see every library, and all the ticks are cleared.'
										)
									)
										e.preventDefault();
								}}>none</button
							>
						</form>
					</div>
				</div>
				{#each data.users as u (u.id)}
					<div
						class="flex w-20 shrink-0 flex-col items-center gap-1"
						class:hidden={focusUser !== null && focusUser !== u.id}
					>
						<span class="max-w-full truncate font-mono text-[11px] text-muted" title={u.username}
							>{u.username}</span
						>
						<div class="flex gap-0.5">
							<form
								method="POST"
								action="?/setUserGrants"
								use:enhance={afterBulk(`${u.username} has every library, now and later.`)}
							>
								<input type="hidden" name="userId" value={u.id} />
								<input type="hidden" name="mode" value="all" />
								<button
									title="Share every library with {u.username}: everything in them now and later"
									class={miniBtn}>all</button
								>
							</form>
							<form
								method="POST"
								action="?/setUserGrants"
								use:enhance={afterBulk(`Removed ${u.username} from everything.`)}
							>
								<input type="hidden" name="userId" value={u.id} />
								<input type="hidden" name="mode" value="none" />
								<button
									title="Remove {u.username} from everything: every library and every channel"
									class={miniBtn}>none</button
								>
							</form>
						</div>
					</div>
				{/each}
				{#each data.links as link (link.id)}
					<!-- Federated servers: one more principal you share with. Per-channel checkboxes in
					     the rows; the whole-library box is on each library's own row. -->
					<div class="flex w-20 shrink-0 flex-col items-center gap-1">
						<span
							class="max-w-full truncate font-mono text-[11px] text-info"
							title="Federated server “{link.name}”: nothing is shared with it until ticked"
							>⇄ {link.name}</span
						>
						<span class="font-mono text-[9px] tracking-wider text-faint uppercase">server</span>
					</div>
				{/each}
			</div>

			{#each groups as g (g.id ?? 'none')}
				{@const ps = privState(g)}
				<!-- A library's row is the parent of the rows under it and has to look it: larger name, a
				     brighter band than a striped channel row. The line under it is the PAGE's colour, because
				     the theme's line colour is about the shade of the row itself (closed libraries read as
				     one block with it). -->
				<div class="flex items-center gap-2 border-b border-base-100 bg-base-content/8 py-2.5">
					{#if g.single || g.channels.length === 0}
						<!-- Nothing to open: a movies library is one collection, an empty library has
						     nothing in it yet. The row itself is the control. -->
						<div class="flex min-w-[9rem] flex-1 items-baseline gap-2 pl-1 text-[15px] font-semibold">
							<span class="w-3 shrink-0"></span>
							<span class="truncate">{g.name}</span>
							<span class="shrink-0 font-mono text-[11px] font-normal text-faint">{countLabel(g)}</span>
						</div>
					{:else}
						<button
							onclick={() => (open[String(g.id)] = !isOpen(g.id))}
							class="group flex min-w-[9rem] flex-1 items-baseline gap-2 pl-1 text-left text-[15px] font-semibold"
							title={isOpen(g.id) ? 'Close this library' : 'Open to share one channel at a time'}
						>
							<span
								class="w-3 shrink-0 text-center text-sm text-muted transition-colors group-hover:text-primary"
								>{isOpen(g.id) ? '▾' : '▸'}</span
							>
							<span class="truncate">{g.name}</span>
							<span class="shrink-0 font-mono text-[11px] font-normal text-faint">{countLabel(g)}</span>
						</button>
					{/if}
					<div class="w-4 shrink-0"></div>
					{#key boxes}
						<div class="flex w-16 shrink-0 justify-center">
							{#if g.lib}
								<form
									method="POST"
									action="?/setLibraryVisibility"
									class="flex"
									use:enhance={afterBulk(
										ps === 'all'
											? `${g.name} is public.`
											: g.single
												? `${g.name} is private.`
												: `Everything in ${g.name} is private, new arrivals included.`
									)}
								>
									<input type="hidden" name="libraryId" value={g.lib.id} />
									<input type="hidden" name="private" value={ps === 'all' ? '0' : '1'} />
									<input
										type="checkbox"
										checked={ps === 'all'}
										indeterminate={ps === 'some'}
										onchange={(e) =>
											sendBox(
												e,
												ps,
												ps === 'all'
													? `Make ${g.single ? g.name : `everything in ${g.name}`} public? Every user will see it, and the ticks in this library are cleared.`
													: undefined
											)}
										class="accent-primary"
										aria-label="{g.name}: private"
										title={ps === 'all'
											? g.single
												? `${g.name} is private. Untick to make it public.`
												: `Everything in ${g.name} is private, and what arrives later will be. Untick to make it all public.`
											: ps === 'some'
												? `${privCount(g)} of ${g.channels.length} private here; new arrivals will be ${g.lib.newPrivate ? 'private' : 'public'}. Tick to make all of it private.`
												: g.single
													? `Make ${g.name} private`
													: `Make everything in ${g.name} private, including what arrives later`}
									/>
								</form>
							{/if}
						</div>
						{#each data.users as u (u.id)}
							{@const us = userState(g, u.id)}
							<div
								class="flex w-20 shrink-0 justify-center"
								class:hidden={focusUser !== null && focusUser !== u.id}
							>
								{#if g.lib}
									<form
										method="POST"
										action="?/setLibraryGrant"
										class="flex"
										use:enhance={afterBulk(
											us === 'all'
												? `Nothing in ${g.name} is shared with ${u.username} any more.`
												: `${u.username} has the whole of ${g.name}, now and later.`
										)}
									>
										<input type="hidden" name="libraryId" value={g.lib.id} />
										<input type="hidden" name="userId" value={u.id} />
										<input type="hidden" name="on" value={us === 'all' ? '0' : '1'} />
										<!-- Like a channel's row: a tick only means something where something is
										     private. A tick that is already there can always be taken away. -->
										<input
											type="checkbox"
											checked={us === 'all'}
											indeterminate={us === 'some'}
											disabled={ps === 'none' && us === 'none'}
											onchange={(e) =>
												sendBox(
													e,
													us,
													us === 'all' && !g.single && userCount(g, u.id) > 0
														? `${u.username} also has ${userCount(g, u.id)} of ${g.channels.length} in ${g.name} ticked one by one. Unticking the library unticks those too.`
														: undefined
												)}
											class="accent-primary disabled:opacity-25"
											aria-label="{g.name}: {u.username}"
											title={ps === 'none' && us === 'none'
												? `${u.username} sees ${g.name} already: nothing in it is private`
												: us === 'all'
													? `${u.username} sees everything in ${g.name}, now and later. Untick to share nothing in it with ${u.username}.`
													: us === 'some'
														? `${u.username} has ${userCount(g, u.id)} of ${g.channels.length} here, ticked one by one. Tick to share all of ${g.name}, now and later.`
														: `Share all of ${g.name} with ${u.username}: everything in it now and later`}
										/>
									</form>
								{/if}
							</div>
						{/each}
						{#each data.links as link (link.id)}
							{@const ls = linkState(g, link)}
							<div class="flex w-20 shrink-0 justify-center">
								{#if g.lib}
									<form
										method="POST"
										action="?/setFedLibraryGrant"
										class="flex"
										use:enhance={afterBulk(
											ls === 'all'
												? `Nothing in ${g.name} is shared with ${link.name} any more.`
												: `Sharing the whole of ${g.name} with ${link.name}, now and later.`
										)}
									>
										<input type="hidden" name="linkId" value={link.id} />
										<input type="hidden" name="libraryId" value={g.lib.id} />
										<input type="hidden" name="on" value={ls === 'all' ? '0' : '1'} />
										<input
											type="checkbox"
											checked={ls === 'all'}
											indeterminate={ls === 'some'}
											onchange={(e) =>
												sendBox(
													e,
													ls,
													ls === 'all' && !g.single && linkCount(g, link) > 0
														? `${link.name}'s server also has ${linkCount(g, link)} of ${g.channels.length} in ${g.name} ticked one by one. Unticking the library unticks those too.`
														: undefined
												)}
											class="accent-info"
											aria-label="{g.name}: {link.name}"
											title={ls === 'all'
												? `${link.name}'s server gets everything in ${g.name}, now and later. Untick to share nothing in it with that server.`
												: ls === 'some'
													? `${link.name}'s server has ${linkCount(g, link)} of ${g.channels.length} here, ticked one by one. Tick to share all of ${g.name}, now and later.`
													: `Share all of ${g.name} with ${link.name}'s server: everything in it now and later`}
										/>
									</form>
								{/if}
							</div>
						{/each}
					{/key}
				</div>
				{#if !g.single}
					{#each g.channels as ch (ch.id)}
						{#key version}
							<ChannelVisibilityRow
								channel={ch}
								users={data.users}
								links={data.links}
								libraryUserIds={g.lib?.grantedUserIds ?? []}
								hidden={!passes(ch) || !isOpen(g.id)}
								banded={banded.has(ch.id)}
								focusUserId={focusUser}
								onPrivateChange={(p) => (privateById[ch.id] = p)}
								onGrantsChange={(users, links) => {
									grantsById[ch.id] = users;
									fedById[ch.id] = links;
								}}
							/>
						{/key}
					{/each}
				{/if}
			{/each}
			{#if !anyShown && forceOpen}
				<p class="py-6 font-mono text-sm text-muted">No channels match.</p>
			{/if}
		</div>
	</div>
{/if}
