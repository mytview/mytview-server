<script lang="ts">
	/**
	 * The theme choice: one sample per theme, each drawn in its own colours.
	 *
	 * A sample is not a picture and there is no list of swatches to keep up to date: the sample carries
	 * `data-theme`, so the few shapes inside it are drawn with that theme's real values (src/app.css
	 * states the themes on `[data-theme]`, our own four names included). Add a theme to lib/themes.ts
	 * and it appears here looking like itself.
	 *
	 * Picking one posts the form. The page's own colours then change through the layout, which reads
	 * the answer back from the server, so what you see is what was saved.
	 */
	import { enhance } from '$app/forms';
	import { THEMES } from '$lib/themes';

	let {
		action,
		value,
		error = ''
	}: {
		/** The form action to post to, e.g. "?/theme". The field is `theme`. */
		action: string;
		/** The id of the theme in effect, which is the one ringed. On the account page that is the
		 *  server's until the account picks: there is no separate "the server's" sample, since it
		 *  would be a second copy of one of the others. */
		value: string;
		error?: string;
	} = $props();

	const choices = $derived(
		THEMES.map((t) => ({
			post: t.id,
			theme: t.id,
			name: t.name,
			note: t.by ? `by ${t.by}` : 'MytView',
			on: value === t.id
		}))
	);
</script>

<form method="POST" {action} use:enhance={() => ({ update }) => update({ reset: false })}>
	<div class="grid grid-cols-2 gap-3 sm:grid-cols-3">
		{#each choices as c (c.post)}
			<!-- The ring is the PAGE's accent (it says "chosen" in the look you are in), so it sits
			     outside the element that carries the sample's own theme. -->
			<div class="rounded-xl {c.on ? 'ring-2 ring-primary' : ''}">
				<button
					type="submit"
					name="theme"
					value={c.post}
					data-theme={c.theme}
					aria-pressed={c.on}
					class="block w-full cursor-pointer rounded-xl border border-line bg-base-100 p-3 text-left text-base-content transition-transform hover:-translate-y-0.5"
				>
					<span class="flex items-center gap-1.5" aria-hidden="true">
						<span class="h-1.5 w-7 rounded-full bg-primary"></span>
						<span class="h-1.5 w-4 rounded-full bg-muted"></span>
						<span class="h-1.5 w-4 rounded-full bg-faint"></span>
					</span>
					<span class="mt-2.5 flex gap-1.5" aria-hidden="true">
						<span class="h-7 flex-1 rounded-md border border-line bg-base-200"></span>
						<span class="h-7 flex-1 rounded-md border border-line bg-base-300"></span>
					</span>
					<span class="mt-2.5 block truncate text-[13px] font-semibold">{c.name}</span>
					<span class="block truncate font-mono text-[10px] text-muted">{c.note}</span>
				</button>
			</div>
		{/each}
	</div>
	{#if error}<p class="mt-3 font-mono text-xs text-error">{error}</p>{/if}
</form>
