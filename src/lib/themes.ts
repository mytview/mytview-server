/**
 * The web app's themes. Web only: the apps follow their platforms.
 *
 * A theme is a set of VALUES for the names the pages are drawn with, defined in src/app.css. This is
 * the list a viewer picks from on their Account page and the owner picks the server's default from.
 * Adding one is two steps and no page changes: its values in app.css (or its name in the component
 * library's `themes:` line there, for one the library ships) and a line here. tests/themes.test.ts
 * fails when the two lists differ or when text cannot be read in a theme.
 *
 * Plain data with no server imports, so the pages and the server share it.
 */
export interface Theme {
	/** The value of `data-theme`. Never rename one: accounts store it. */
	id: string;
	/** The name a viewer sees. */
	name: string;
	/** Whose colours these are, when they are not ours. Shown under the picker. */
	by?: string;
}

/** MytView's own look, and the brand (docs/brand-assets.md). What a server shows until its owner
 *  picks another. The id is also in src/app.html and must stay as it is. */
export const DEFAULT_THEME = 'myt-view';

export const THEMES: readonly Theme[] = [
	{ id: 'myt-view', name: 'MytView' },
	{ id: 'mv-black', name: 'Black' },
	{ id: 'catppuccin-mocha', name: 'Catppuccin Mocha', by: 'Catppuccin' },
	{ id: 'dracula', name: 'Dracula', by: 'Dracula Theme' },
	{ id: 'gruvbox', name: 'Gruvbox', by: 'morhetz' },
	{ id: 'nord-dark', name: 'Nord', by: 'Sven Greb' },
	{ id: 'tokyo-night', name: 'Tokyo Night', by: 'Enkia' },
	{ id: 'night', name: 'Night', by: 'daisyUI' },
	{ id: 'abyss', name: 'Abyss', by: 'daisyUI' },
	{ id: 'forest', name: 'Forest', by: 'daisyUI' }
];

const IDS: ReadonlySet<string> = new Set(THEMES.map((t) => t.id));

/** True for the id of a theme on the list. Anything stored or sent is checked with this, so an id
 *  that was removed, or one somebody made up, falls back instead of leaving a page unstyled. */
export function isTheme(id: unknown): id is string {
	return typeof id === 'string' && IDS.has(id);
}

/** The page shell (src/app.html) is written with the default theme. This puts another one in its
 *  place while the page is rendered on the server, so the first paint is already in the right
 *  colours: no flash of the default and no script in the head. Only the `<html>` tag is touched: a
 *  page may show other themes inside itself (the picker's samples) and those must stay as written. */
export function themedShell(html: string, theme: string): string {
	if (theme === DEFAULT_THEME || !isTheme(theme)) return html;
	return html.replace(SHELL, `$1${theme}$2`);
}
const SHELL = new RegExp(`(<html\\b[^>]*\\sdata-theme=")${DEFAULT_THEME}(")`);

/** True for the piece of a page that carries the shell's opening tag. */
export function hasShell(html: string): boolean {
	return html.includes('<html');
}
