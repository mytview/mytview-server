<script lang="ts">
	/**
	 * The layout options (lib/layoutOptions.ts): one row of samples per option, the chosen one ringed.
	 * Sits under the theme picker on /account and /admin.
	 *
	 * A corners sample is real, like a theme sample: it carries `data-corners`, so it is drawn with
	 * that value's own sizes whatever the page around it uses. A menu sample is a small drawing of
	 * where the menu goes.
	 *
	 * Picking one posts the form with that one option; the others keep what they had. The page then
	 * changes through the layout, which reads the answer back from the server.
	 */
	import { enhance } from '$app/forms';
	import { LAYOUT_OPTIONS, type Layout, type LayoutOptionId } from '$lib/layoutOptions';

	let {
		action,
		value,
		error = ''
	}: {
		/** The form action to post to, e.g. "?/layout". Each option is a field named by its id. */
		action: string;
		/** The layout in effect: the value ringed in each row. On the account page an option the
		 *  account has not picked shows the server's. */
		value: Layout;
		error?: string;
	} = $props();

	const rows = $derived(
		LAYOUT_OPTIONS.map((o) => ({
			...o,
			choices: o.values.map((v) => ({ post: v.id, as: v.id, name: v.name, on: value[o.id] === v.id }))
		}))
	);
</script>

{#snippet sample(option: LayoutOptionId, as: string)}
	{#if option === 'nav'}
		<!-- Where the menu goes: the header, the menu (in the accent), and the page beside or under it. -->
		<span class="flex h-12 flex-col overflow-hidden rounded-md border border-line bg-base-100" aria-hidden="true">
			<span class="flex h-2.5 flex-none items-center gap-0.5 border-b border-line px-1">
				{#if as === 'top'}
					<span class="h-1 w-3 rounded-full bg-primary"></span>
					<span class="h-1 w-3 rounded-full bg-primary/60"></span>
					<span class="h-1 w-3 rounded-full bg-primary/60"></span>
				{/if}
			</span>
			<span class="flex min-h-0 flex-1">
				{#if as !== 'top'}
					<span
						class="flex flex-none flex-col gap-0.5 border-r border-line p-1 {as === 'rail' ? 'w-3 items-center' : 'w-8'}"
					>
						<span class="h-1 rounded-full bg-primary {as === 'rail' ? 'w-1' : 'w-full'}"></span>
						<span class="h-1 rounded-full bg-primary/60 {as === 'rail' ? 'w-1' : 'w-full'}"></span>
						<span class="h-1 rounded-full bg-primary/60 {as === 'rail' ? 'w-1' : 'w-full'}"></span>
					</span>
				{/if}
				<span class="grid flex-1 grid-cols-3 gap-1 p-1">
					<span class="bg-base-300"></span><span class="bg-base-300"></span><span class="bg-base-300"></span>
				</span>
			</span>
		</span>
	{:else if option === 'corners'}
		<!-- A picture and a button, each with the corner the pages give it. -->
		<span class="flex h-12 items-end gap-1.5" data-corners={as} aria-hidden="true">
			<span class="h-full flex-1 rounded-lg border border-line bg-base-300"></span>
			<span class="h-4 w-8 rounded-sm bg-primary"></span>
		</span>
	{/if}
{/snippet}

<form method="POST" {action} use:enhance={() => ({ update }) => update({ reset: false })} class="space-y-5">
	{#each rows as row (row.id)}
		<fieldset>
			<legend class="text-[13px] font-semibold">{row.name}</legend>
			<p class="mt-0.5 mb-2.5 text-[12px] text-muted">{row.hint}</p>
			<div class="grid grid-cols-3 gap-3">
				{#each row.choices as c (c.post)}
					<button
						type="submit"
						name={row.id}
						value={c.post}
						aria-pressed={c.on}
						class="flex h-full w-full cursor-pointer flex-col rounded-xl border bg-base-100 p-2.5 text-left transition-transform hover:-translate-y-0.5 {c.on
							? 'border-primary ring-1 ring-primary'
							: 'border-line'}"
					>
						{@render sample(row.id, c.as)}
						<span class="mt-2 block truncate text-[12px] font-semibold">{c.name}</span>
					</button>
				{/each}
			</div>
		</fieldset>
	{/each}
	{#if error}<p class="font-mono text-xs text-error">{error}</p>{/if}
</form>
