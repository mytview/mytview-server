<script lang="ts">
	import type { Credits, CastMember } from '$lib/types';
	import { fmtRating } from '$lib/format';

	// Cast and crew of a movie or a show, exactly as the server lists them (contract §Credits): the
	// order, who is included and whether a photo exists are the server's decisions. A photo is a
	// picture this server keeps and serves; when there is none (or it fails to load) the person is
	// drawn as initials. Every name links to that person's page (/person/<name>: what else in the
	// library they are credited on). `details` adds the crew and rating lines for pages that have
	// no Metadata panel to put them in (the show page).
	let { credits, details = false }: { credits: Credits; details?: boolean } = $props();

	// Photos that failed to load in this browser (a 404 = the server has none): fall back to initials.
	let failed = $state<Record<number, boolean>>({});

	function initials(name: string): string {
		const parts = name.trim().split(/\s+/).filter(Boolean);
		const first = parts[0]?.[0] ?? '';
		const last = parts.length > 1 ? (parts[parts.length - 1][0] ?? '') : '';
		return (first + last).toUpperCase();
	}
	const hasPhoto = (p: CastMember, i: number): boolean => !!p.imageUrl && !failed[i];
	const personHref = (name: string): string => `/person/${encodeURIComponent(name)}`;

	// ONE ROW, then "Show all" (owner 2026-12-23: a row that scrolls sideways is a touch pattern;
	// with a mouse it is a scrollbar to drag). Every person is in the markup from the start and the
	// collapsed grid simply has no height for rows after the first, so nothing moves when the page
	// wakes up. Once the browser has laid the grid out we know how many fit in a row, which decides
	// whether the control is needed and keeps the people who are out of sight out of the tab order.
	let grid = $state<HTMLUListElement>();
	let cols = $state(0); // 0 = not measured (the server's render, and the first paint)
	let expanded = $state(false);
	$effect(() => {
		const el = grid;
		if (!el) return;
		const measure = () => {
			cols = getComputedStyle(el).gridTemplateColumns.split(' ').filter(Boolean).length;
		};
		measure();
		const ro = new ResizeObserver(measure);
		ro.observe(el);
		return () => ro.disconnect();
	});
	const total = $derived(credits.cast.length);
	// Until measured, guess eight to a row: on the server that decides whether the control is drawn.
	const more = $derived(total > (cols || 8));

	const people = (label: string, names: string[]) => ({
		label: names.length === 1 ? label : `${label}s`,
		names
	});
	const crew = $derived(
		[people('Director', credits.directors), people('Writer', credits.writers)].filter((r) => r.names.length)
	);
	const facts = $derived(
		[
			[credits.studios.length === 1 ? 'Studio' : 'Studios', credits.studios.join(', ')],
			['Rated', credits.certification ?? ''],
			['Rating', fmtRating(credits.rating)],
			['Status', credits.status ?? '']
		].filter(([, val]) => val)
	);
</script>

{#if total}
	<section aria-label="Cast">
		<h2 class="mb-2.5 font-mono text-[11px] font-semibold tracking-widest text-faint uppercase">Cast</h2>
		<ul bind:this={grid} id="cast-list" class="cast-grid" class:collapsed={!expanded}>
			{#each credits.cast as p, i (i)}
				<li inert={!expanded && cols > 0 && i >= cols}>
					<a href={personHref(p.name)} class="group block rounded-lg px-1 py-1 text-center outline-offset-2 focus-visible:outline-2 focus-visible:outline-primary/70">
						{#if hasPhoto(p, i)}
							<img
								src={p.imageUrl}
								alt=""
								loading="lazy"
								class="mx-auto h-[68px] w-[68px] rounded-full border border-line object-cover transition-[filter] group-hover:brightness-110"
								onerror={() => (failed[i] = true)}
							/>
						{:else}
							<div
								class="mx-auto flex h-[68px] w-[68px] items-center justify-center rounded-full border border-line bg-base-200 font-mono text-sm text-muted"
								aria-hidden="true"
							>
								{initials(p.name)}
							</div>
						{/if}
						<div class="mt-1.5 line-clamp-2 text-[12px] leading-tight text-base-content group-hover:text-primary">
							{p.name}
						</div>
						{#if p.role}
							<div class="mt-0.5 line-clamp-2 text-[11px] leading-tight text-muted">{p.role}</div>
						{/if}
					</a>
				</li>
			{/each}
		</ul>
		{#if more}
			<button
				type="button"
				class="mt-2 font-mono text-xs text-muted hover:text-base-content"
				aria-expanded={expanded}
				aria-controls="cast-list"
				onclick={() => (expanded = !expanded)}
			>
				{expanded ? 'Show fewer' : `Show all ${total}`}
			</button>
		{/if}
	</section>
{/if}

{#if details && (crew.length || facts.length)}
	<dl class="mt-3 grid max-w-[78ch] grid-cols-[84px_1fr] gap-x-3 gap-y-1.5 font-mono text-xs">
		{#each crew as row (row.label)}
			<dt class="text-faint">{row.label}</dt>
			<dd class="break-words text-base-content">
				{#each row.names as name, n (n)}{n ? ', ' : ''}<a href={personHref(name)} class="hover:text-primary hover:underline">{name}</a>{/each}
			</dd>
		{/each}
		{#each facts as [k, val] (k)}
			<dt class="text-faint">{k}</dt>
			<dd class="break-words text-base-content">{val}</dd>
		{/each}
	</dl>
{/if}

<style>
	.cast-grid {
		display: grid;
		grid-template-columns: repeat(auto-fill, minmax(96px, 1fr));
		column-gap: 6px;
		row-gap: 14px;
	}
	/* One row: the rows after the first are given no height and are cut off. */
	.cast-grid.collapsed {
		grid-template-rows: auto;
		grid-auto-rows: 0;
		row-gap: 0;
		overflow: hidden;
	}
</style>
