/**
 * Layout options: the web app's named switches for how a page is ARRANGED, next to the themes, which
 * are what it is coloured with (lib/themes.ts). Web only: the apps follow their platforms.
 *
 * An option is one attribute on the page's root (`data-nav="side"`) plus what src/app.css and the
 * layout do for each of its values. Like a theme it is a value we name, build and test, never a rule
 * somebody writes against a page, so it cannot break when a page changes.
 *
 * Adding one: an entry here (the FIRST value is the default, and is what a page with no attribute
 * is), its type in `Layout`, its styles in app.css under `[data-<id>="<value>"]`, and a sample in
 * LayoutPicker.svelte. tests/layout-options.test.ts fails when a value has no styles.
 *
 * Plain data with no server imports, so the pages and the server share it.
 */

/** Where Recent and the libraries sit on a wide screen. */
export type Nav = 'top' | 'side' | 'rail';
/** How round the corners of pictures, cards, buttons and fields are. */
export type Corners = 'soft' | 'square' | 'round';

/** Every option with a value: what a page is drawn with. */
export interface Layout {
	nav: Nav;
	corners: Corners;
}
/** Only what somebody chose. The rest follows whoever is next in line (appearance.ts). */
export type LayoutChoice = Partial<Layout>;
export type LayoutOptionId = keyof Layout;

export interface LayoutOption {
	/** The attribute on the page's root, `data-<id>`, and the form field. Never rename one: accounts
	 *  store it. */
	id: LayoutOptionId;
	/** What a viewer sees. */
	name: string;
	hint: string;
	/** The first is the default. Never rename an id: accounts store it. */
	values: readonly { id: string; name: string }[];
}

export const LAYOUT_OPTIONS: readonly LayoutOption[] = [
	{
		id: 'nav',
		name: 'Menu',
		hint: 'Where Recent and your libraries sit on a wide screen. On a narrow one they stay across the top.',
		values: [
			{ id: 'top', name: 'Top' },
			{ id: 'side', name: 'Side' },
			{ id: 'rail', name: 'Side, collapsed' }
		]
	},
	{
		id: 'corners',
		name: 'Corners',
		hint: 'Of pictures, cards, buttons and fields.',
		values: [
			{ id: 'soft', name: 'Soft' },
			{ id: 'square', name: 'Square' },
			{ id: 'round', name: 'Round' }
		]
	}
];

export const DEFAULT_LAYOUT = Object.fromEntries(
	LAYOUT_OPTIONS.map((o) => [o.id, o.values[0].id])
) as unknown as Layout;

/** True for a value on the list of an option on the list. Anything stored or sent is checked with
 *  this, so a value that was removed, or one somebody made up, falls back instead of reaching a page. */
export function isLayoutValue(option: string, value: unknown): boolean {
	const o = LAYOUT_OPTIONS.find((x) => x.id === option);
	return typeof value === 'string' && !!o && o.values.some((v) => v.id === value);
}

/** What is left of something stored or sent once everything that is not on the lists is dropped.
 *  Takes the stored text (JSON) or an object; anything else is "nothing chosen". */
export function layoutChoice(raw: unknown): LayoutChoice {
	let o: unknown = raw;
	if (typeof raw === 'string') {
		try {
			o = JSON.parse(raw);
		} catch {
			return {};
		}
	}
	if (!o || typeof o !== 'object') return {};
	const out: Record<string, string> = {};
	for (const opt of LAYOUT_OPTIONS) {
		const v = (o as Record<string, unknown>)[opt.id];
		if (isLayoutValue(opt.id, v)) out[opt.id] = v as string;
	}
	return out as LayoutChoice;
}

/** For each option, the first of these choices that names a value; the default when none does. */
export function layoutOf(...choices: LayoutChoice[]): Layout {
	const out: Record<string, string> = { ...DEFAULT_LAYOUT };
	for (const opt of LAYOUT_OPTIONS) {
		const from = choices.find((c) => c[opt.id] != null);
		if (from) out[opt.id] = from[opt.id] as string;
	}
	return out as unknown as Layout;
}

/** The page shell (src/app.html) carries no layout attribute, which is the default arrangement. This
 *  writes the ones that differ onto its opening tag while the page is rendered on the server, so the
 *  first paint is already arranged: no jump from the top menu to the side one, no script in the
 *  head. Used on the piece that `hasShell` (lib/themes.ts) finds. */
export function layoutShell(html: string, layout: Layout): string {
	let attrs = '';
	for (const opt of LAYOUT_OPTIONS) {
		const v = layout[opt.id];
		if (v !== DEFAULT_LAYOUT[opt.id] && isLayoutValue(opt.id, v)) attrs += ` data-${opt.id}="${v}"`;
	}
	return attrs ? html.replace(/<html\b[^>]*/, (tag) => tag + attrs) : html;
}
