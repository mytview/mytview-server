/**
 * Web themes: the list a viewer picks from and the stylesheet stay in step, text can be READ in every
 * theme on the list (worked out from the theme's own values, no browser), the page shell is put in the
 * viewer's theme without touching anything else, and the two settings behind it (the owner's for the
 * server, each account's own) store only ids that are on the list, starting from a PRE-EXISTING
 * state.db whose user_prefs has no theme column (the house migration rule).
 */
import { describe, it, expect, afterAll } from 'vitest';
import Database from 'better-sqlite3';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { tempEnv } from './helpers';
import { readThemes, colourOf, contrast, parseColour, mix } from './theme-colours';

const env = tempEnv();

// An OLD-shape user_prefs (before themes) with one row, written before any server module opens the
// file: boot must add the column in place and leave the row's other settings alone.
{
	const d = new Database(path.join(env.dataDir, 'state.db'));
	d.exec(`CREATE TABLE user_prefs (
		user_id              INTEGER PRIMARY KEY,
		autoplay_next        INTEGER NOT NULL DEFAULT 1,
		still_watching_after INTEGER NOT NULL DEFAULT 3,
		subtitle_size        TEXT NOT NULL DEFAULT 'medium',
		subtitle_color       TEXT NOT NULL DEFAULT 'white',
		browse_prefs         TEXT
	);`);
	d.prepare("INSERT INTO user_prefs (user_id, autoplay_next, subtitle_size) VALUES (1, 0, 'large')").run();
	d.close();
}

const { THEMES, DEFAULT_THEME, isTheme, themedShell, hasShell } = await import('../src/lib/themes');
const { createUser } = await import('../src/lib/server/auth');
const { getUserPrefs, setUserPrefs } = await import('../src/lib/server/prefs');
const { appMetaSet, stateDb } = await import('../src/lib/server/state');
const { serverTheme, setServerTheme, userTheme, setUserTheme, themeFor } = await import(
	'../src/lib/server/appearance'
);

afterAll(() => env.cleanup());

const root = (p: string) => fileURLToPath(new URL('../' + p, import.meta.url));

describe('the list and the stylesheet', () => {
	const read = readThemes();

	it('name the same themes', () => {
		const inCss = [...read.written, ...read.shipped].sort();
		expect(THEMES.map((t) => t.id).sort()).toEqual(inCss);
		expect(new Set(inCss).size).toBe(inCss.length);
	});

	it('the default is first, is ours, and is the one the page shell is written with', () => {
		expect(THEMES[0].id).toBe(DEFAULT_THEME);
		expect(read.written).toContain(DEFAULT_THEME);
		expect(readFileSync(root('src/app.html'), 'utf-8')).toContain(`data-theme="${DEFAULT_THEME}"`);
	});

	it('every theme taken from the component library is one it ships', () => {
		for (const id of read.shipped) {
			expect(existsSync(root(`node_modules/daisyui/theme/${id}.css`)), id).toBe(true);
		}
	});

	it('only dark themes are on the list (a light one needs a dark wordmark first)', () => {
		const lum = (id: string) => {
			const [r, g, b] = colourOf(read.values[id], '--color-base-100');
			return 0.2126 * r + 0.7152 * g + 0.0722 * b;
		};
		for (const t of THEMES) expect(lum(t.id), t.id).toBeLessThan(0.2);
	});
});

describe('the colour sums', () => {
	it('read the two notations the themes use, and agree where they meet', () => {
		expect(contrast(parseColour('#000'), parseColour('#ffffff'))).toBeCloseTo(21, 1);
		expect(contrast(parseColour('oklch(0% 0 0)'), parseColour('oklch(100% 0 0)'))).toBeCloseTo(21, 1);
		// The same grey written both ways.
		expect(contrast(parseColour('oklch(59.99% 0 0)'), parseColour('#808080'))).toBeCloseTo(1, 1);
		expect(() => parseColour('rebeccapurple')).toThrow();
	});

	it('mix like the stylesheet does: all of one, all of the other, and halfway between', () => {
		const a = parseColour('#e7e9ee');
		const b = parseColour('#14161a');
		expect(contrast(mix(a, 100, b), a)).toBeCloseTo(1, 2);
		expect(contrast(mix(a, 0, b), b)).toBeCloseTo(1, 2);
		const half = mix(a, 50, b);
		expect(contrast(half, b)).toBeGreaterThan(2);
		expect(contrast(a, half)).toBeGreaterThan(2);
	});
});

// What a theme must manage to be on the list. The numbers are contrast ratios (1 = the same colour,
// 21 = black on white); 4.5 is the accessibility guidelines' figure for ordinary text and 3 their
// figure for large text and for shapes. "Faint" is our quietest text, small labels that are meant to
// recede, and the default theme has always had it near 3.
describe('text can be read in every theme', () => {
	const { values } = readThemes();
	for (const t of THEMES) {
		it(t.name, () => {
			const v = values[t.id];
			const c = (name: string) => colourOf(v, `--color-${name}`);
			const page = c('base-100');
			const surfaces = [page, c('base-200'), c('base-300')];
			// Text, on the page and on both raised surfaces.
			for (const s of surfaces) expect(contrast(c('base-content'), s)).toBeGreaterThanOrEqual(6);
			expect(contrast(c('base-content'), page)).toBeGreaterThanOrEqual(7);
			// Quiet text: metadata lines, then the small labels.
			expect(contrast(c('muted'), page)).toBeGreaterThanOrEqual(4.5);
			for (const s of surfaces) expect(contrast(c('muted'), s)).toBeGreaterThanOrEqual(3);
			expect(contrast(c('faint'), page)).toBeGreaterThanOrEqual(3);
			// The accent is used for links and counts on the page, and as a filled button.
			expect(contrast(c('primary'), page)).toBeGreaterThanOrEqual(4.5);
			expect(contrast(c('primary-content'), c('primary'))).toBeGreaterThanOrEqual(4.5);
			// Messages.
			for (const n of ['error', 'warning', 'success', 'info']) {
				expect(contrast(c(n), page), n).toBeGreaterThanOrEqual(3);
			}
			// A hairline has to be visible against the page it rules.
			expect(contrast(c('line'), page)).toBeGreaterThanOrEqual(1.3);
		});
	}
});

describe('the page shell', () => {
	const shell = '<!doctype html>\n<html lang="en" data-theme="myt-view">\n<head>';

	it('is put in the viewer\'s theme', () => {
		expect(themedShell(shell, 'dracula')).toContain('<html lang="en" data-theme="dracula">');
	});

	it('is left alone for the default, and for an id that is not on the list', () => {
		expect(themedShell(shell, DEFAULT_THEME)).toBe(shell);
		expect(themedShell(shell, 'no-such-theme')).toBe(shell);
		expect(themedShell(shell, '"><script>')).toBe(shell);
	});

	it('touches the opening tag only: a theme shown inside the page stays as written', () => {
		const page = shell + '<body><button data-theme="myt-view">MytView</button>';
		const out = themedShell(page, 'gruvbox');
		expect(out).toContain('<html lang="en" data-theme="gruvbox">');
		expect(out).toContain('<button data-theme="myt-view">');
		// A later piece of a streamed page has no shell: nothing to do, and the lookup is skipped.
		const later = '<div><button data-theme="myt-view">MytView</button></div>';
		expect(hasShell(later)).toBe(false);
		expect(hasShell(page)).toBe(true);
		expect(themedShell(later, 'gruvbox')).toBe(later);
	});
});

describe('who sees which theme', () => {
	it('an existing server gains the setting without losing anything', async () => {
		const u = await createUser('owner', 'a-long-password');
		expect(u.id).toBe(1);
		// The row written before themes existed: still there, now with nothing chosen.
		expect(getUserPrefs(1).autoplayNext).toBe(false);
		expect(getUserPrefs(1).subtitleSize).toBe('large');
		expect(userTheme(1)).toBeNull();
		expect(themeFor(u)).toBe(DEFAULT_THEME);
	});

	it('with nothing set, everybody gets the default', () => {
		expect(serverTheme()).toBe(DEFAULT_THEME);
		expect(themeFor(null)).toBe(DEFAULT_THEME);
	});

	it('the owner sets the server\'s: signed-out pages and accounts that have not chosen follow it', async () => {
		const guest = await createUser('guest', 'a-long-password');
		expect(setServerTheme('nord-dark')).toBe(true);
		expect(serverTheme()).toBe('nord-dark');
		expect(themeFor(null)).toBe('nord-dark');
		expect(themeFor(guest)).toBe('nord-dark');
		expect(themeFor({ id: 1 })).toBe('nord-dark');
	});

	it('an account\'s own choice wins for that account alone, and can be given up', () => {
		expect(setUserTheme(1, 'dracula')).toBe(true);
		expect(userTheme(1)).toBe('dracula');
		expect(themeFor({ id: 1 })).toBe('dracula');
		expect(themeFor({ id: 2 })).toBe('nord-dark');
		expect(themeFor(null)).toBe('nord-dark');
		// Choosing the default by name is a choice too: it holds when the server's is something else.
		expect(setUserTheme(1, DEFAULT_THEME)).toBe(true);
		expect(themeFor({ id: 1 })).toBe(DEFAULT_THEME);
		expect(setUserTheme(1, null)).toBe(true);
		expect(userTheme(1)).toBeNull();
		expect(themeFor({ id: 1 })).toBe('nord-dark');
	});

	it('an id that is not on the list is refused, and nothing changes', () => {
		setUserTheme(1, 'gruvbox');
		for (const bad of ['', 'light', 'Gruvbox', 'gruvbox ', '<script>']) {
			expect(setUserTheme(1, bad), bad).toBe(false);
			expect(setServerTheme(bad), bad).toBe(false);
		}
		expect(userTheme(1)).toBe('gruvbox');
		expect(serverTheme()).toBe('nord-dark');
		expect(isTheme(null)).toBe(false);
		expect(isTheme(7)).toBe(false);
	});

	it('a stored id that later leaves the list falls back instead of unstyling the page', () => {
		stateDb().prepare("UPDATE user_prefs SET theme = 'retired-theme' WHERE user_id = 1").run();
		appMetaSet('theme', 'another-retired-theme');
		expect(userTheme(1)).toBeNull();
		expect(serverTheme()).toBe(DEFAULT_THEME);
		expect(themeFor({ id: 1 })).toBe(DEFAULT_THEME);
	});

	it('the theme and the settings the apps keep do not overwrite each other', () => {
		setUserTheme(1, 'tokyo-night');
		setUserPrefs(1, { subtitleColor: 'yellow', autoplayNext: true });
		expect(userTheme(1)).toBe('tokyo-night');
		setUserTheme(1, null);
		expect(getUserPrefs(1).subtitleColor).toBe('yellow');
		expect(getUserPrefs(1).subtitleSize).toBe('large');
		// A first row made by choosing a theme takes the defaults for everything else.
		setUserTheme(2, 'abyss');
		expect(getUserPrefs(2).autoplayNext).toBe(true);
		expect(getUserPrefs(2).stillWatchingAfter).toBe(3);
		// The web theme is not one of the settings the apps read.
		expect(Object.keys(getUserPrefs(2))).not.toContain('theme');
	});

	it('going back to the default is stored as "not set"', () => {
		setServerTheme('forest');
		expect(setServerTheme(DEFAULT_THEME)).toBe(true);
		expect(serverTheme()).toBe(DEFAULT_THEME);
		const row = stateDb().prepare("SELECT value FROM app_meta WHERE key = 'theme'").get();
		expect(row).toBeUndefined();
	});
});
