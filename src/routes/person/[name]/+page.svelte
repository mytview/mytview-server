<script lang="ts">
	import MovieCard from '$lib/components/MovieCard.svelte';
	import ChannelCard from '$lib/components/ChannelCard.svelte';
	import { fmtCredit } from '$lib/format';
	import type { PageData } from './$types';

	// One person: the movies and shows in this library they are credited on, as the server lists
	// them (contract §Credits "People"): movies newest first, shows by name, watched ones included.
	let { data }: { data: PageData } = $props();
	const person = $derived(data.person);
	let photoFailed = $state(false);

	const initials = $derived.by(() => {
		const parts = person.name.trim().split(/\s+/).filter(Boolean);
		const first = parts[0]?.[0] ?? '';
		const last = parts.length > 1 ? (parts[parts.length - 1][0] ?? '') : '';
		return (first + last).toUpperCase();
	});
	const count = (n: number, one: string) => `${n} ${n === 1 ? one : `${one}s`}`;
	const summary = $derived(
		[
			person.movies.length ? count(person.movies.length, 'movie') : '',
			person.shows.length ? count(person.shows.length, 'show') : ''
		]
			.filter(Boolean)
			.join(' · ')
	);
</script>

<svelte:head><title>{person.name} · MytView</title></svelte:head>

<button
	type="button"
	onclick={() => history.back()}
	class="mb-4 inline-flex gap-1.5 font-mono text-xs text-muted hover:text-base-content">← back</button
>

<div class="mb-7 flex items-center gap-4">
	{#if person.imageUrl && !photoFailed}
		<img
			src={person.imageUrl}
			alt=""
			class="h-24 w-24 flex-none rounded-full border border-line object-cover"
			onerror={() => (photoFailed = true)}
		/>
	{:else}
		<div
			class="flex h-24 w-24 flex-none items-center justify-center rounded-full border border-line bg-base-200 font-mono text-xl text-muted"
			aria-hidden="true"
		>
			{initials}
		</div>
	{/if}
	<div>
		<h1 class="text-2xl font-bold tracking-tight">{person.name}</h1>
		<div class="mt-1 font-mono text-xs text-muted">{summary} on this server</div>
	</div>
</div>

{#if person.movies.length}
	<h2 class="mb-3 font-mono text-[11px] font-semibold tracking-widest text-faint uppercase">Movies</h2>
	<div class="movie-grid mb-9">
		{#each person.movies as v (v.id)}
			<MovieCard video={v} note={fmtCredit(v.credit)} />
		{/each}
	</div>
{/if}

{#if person.shows.length}
	<h2 class="mb-3 font-mono text-[11px] font-semibold tracking-widest text-faint uppercase">Shows</h2>
	<div class="channel-grid">
		{#each person.shows as c (c.id)}
			<ChannelCard channel={c} note={fmtCredit(c.credit)} />
		{/each}
	</div>
{/if}
