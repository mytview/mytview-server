/**
 * Layout options (the menu across the top or at the side, the corners): every value on the list has
 * styles, the pages only write corners the option can change, the page shell is given the viewer's
 * values without touching anything else, and the two settings behind it (the owner's for the server,
 * each account's own, option by option) store only what is on the lists, starting from a
 * PRE-EXISTING state.db whose user_prefs has neither a theme nor a layout column (the house
 * migration rule).
 */
import { describe, it, expect, afterAll } from 'vitest';
import Database from 'better-sqlite3';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { tempEnv } from './helpers';

const env = tempEnv();

// An OLD-shape user_prefs with one row, written before any server module opens the file: boot must
// add the columns in place and leave the row's other settings alone.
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

const { LAYOUT_OPTIONS, DEFAULT_LAYOUT, isLayoutValue, layoutChoice, layoutOf, layoutShell } = await import(
	'../src/lib/layoutOptions'
);
const { themedShell } = await import('../src/lib/themes');
const { createUser } = await import('../src/lib/server/auth');
const { getUserPrefs, setUserPrefs } = await import('../src/lib/server/prefs');
const { appMetaSet, stateDb } = await import('../src/lib/server/state');
const {
	serverLayout,
	setServerLayout,
	userLayout,
	setUserLayout,
	layoutFor,
	layoutPatchFrom,
	setUserTheme,
	userTheme
} = await import('../src/lib/server/appearance');

afterAll(() => env.cleanup());

const root = (p: string) => fileURLToPath(new URL('../' + p, import.meta.url));
const css = readFileSync(root('src/app.css'), 'utf-8').replace(/\/\*[\s\S]*?\*\//g, '');

/** Every .svelte file under src, with its text. */
function pages(dir = root('src')): { file: string; text: string }[] {
	return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
		const p = path.join(dir, e.name);
		if (e.isDirectory()) return pages(p);
		return e.name.endsWith('.svelte') ? [{ file: path.relative(root('src'), p), text: readFileSync(p, 'utf-8') }] : [];
	});
}

/** The corner sizes one `[data-corners="…"]` rule states, in rem. */
function cornerSizes(value: string): Record<string, number> {
	const body = css.match(new RegExp(`\\[data-corners="${value}"\\]\\s*\\{([^}]*)\\}`))?.[1] ?? '';
	return Object.fromEntries(
		[...body.matchAll(/--radius-([a-z0-9]+):\s*([\d.]+)(rem)?\s*;/g)].map((m) => [m[1], Number(m[2])])
	);
}

describe('the list', () => {
	it('names each option and value once, in a form that is safe to write into a page', () => {
		const ids = LAYOUT_OPTIONS.map((o) => o.id);
		expect(new Set(ids).size).toBe(ids.length);
		for (const o of LAYOUT_OPTIONS) {
			expect(o.id).toMatch(/^[a-z][a-z0-9]*$/);
			expect(o.values.length).toBeGreaterThan(1);
			const vs = o.values.map((v) => v.id);
			expect(new Set(vs).size).toBe(vs.length);
			for (const v of vs) expect(v).toMatch(/^[a-z][a-z0-9-]*$/);
		}
	});

	it('the first value of each option is its default', () => {
		expect(DEFAULT_LAYOUT).toEqual({ nav: 'top', corners: 'soft' });
		for (const o of LAYOUT_OPTIONS) expect(DEFAULT_LAYOUT[o.id]).toBe(o.values[0].id);
	});
});

describe('the stylesheet', () => {
	it('has styles for every value that is not a default', () => {
		for (const o of LAYOUT_OPTIONS) {
			for (const v of o.values.slice(1)) {
				expect(css, `${o.id}=${v.id}`).toContain(`[data-${o.id}="${v.id}"]`);
			}
		}
	});

	it('the three corner settings state the same sizes: stock, none, and rounder than stock', () => {
		const stock = Object.fromEntries(
			[...readFileSync(root('node_modules/tailwindcss/theme.css'), 'utf-8').matchAll(/--radius-([a-z0-9]+):\s*([\d.]+)rem;/g)].map(
				(m) => [m[1], Number(m[2])]
			)
		);
		const soft = cornerSizes('soft');
		const square = cornerSizes('square');
		const round = cornerSizes('round');
		expect(Object.keys(soft).length).toBeGreaterThan(4);
		// "soft" is what a page has with no setting at all, restated for a sample shown inside another.
		expect(soft).toEqual(stock);
		expect(Object.keys(square)).toEqual(Object.keys(soft));
		expect(Object.keys(round)).toEqual(Object.keys(soft));
		for (const k of Object.keys(soft)) {
			expect(square[k], k).toBe(0);
			expect(round[k], k).toBeGreaterThan(soft[k]);
		}
		// Rounder, in the same order: a bigger name is never a smaller corner.
		const order = Object.keys(soft).sort((a, b) => soft[a] - soft[b]);
		for (let i = 1; i < order.length; i++) expect(round[order[i]]).toBeGreaterThan(round[order[i - 1]]);
	});

	it('every corner a page writes is one of those sizes, so the setting reaches it', () => {
		const sizes = Object.keys(cornerSizes('soft')).join('|');
		// rounded-lg, rounded-t-xl and the like; a circle and "no corner" are not sizes to change.
		const known = new RegExp(`^rounded(-(t|r|b|l|s|e|tl|tr|bl|br|ss|se|es|ee))?-(${sizes}|full|none)$`);
		const strays: string[] = [];
		for (const { file, text } of pages()) {
			for (const m of text.matchAll(/(?<![\w-])rounded(?:-\[[^\]]*\]|-[a-z0-9-]+)?(?![\w-])/g)) {
				if (!known.test(m[0])) strays.push(`${file}: ${m[0]}`);
			}
			// A corner written out in a page's own styles: only as one of the sizes (or a circle).
			for (const m of text.matchAll(/border-radius:\s*([^;}]+)/g)) {
				if (!/^(var\(--radius-|50%|inherit)/.test(m[1].trim())) strays.push(`${file}: border-radius: ${m[1].trim()}`);
			}
		}
		expect(strays).toEqual([]);
		for (const m of css.matchAll(/border-radius:\s*([^;}]+)/g)) {
			expect(m[1].trim()).toMatch(/^(var\(--radius-|50%|inherit)/);
		}
	});

	it('the side menu is drawn by the layout and shown by the stylesheet', () => {
		const layout = readFileSync(root('src/routes/+layout.svelte'), 'utf-8');
		for (const cls of ['side-nav', 'side-toggle', 'top-nav']) {
			expect(layout, cls).toMatch(new RegExp(`class="[^"]*\\b${cls}\\b`));
			expect(css, cls).toContain(`.${cls}`);
		}
	});
});

describe('the page shell', () => {
	const shell = '<!doctype html>\n<html lang="en" data-theme="myt-view">\n<head>';

	it('is given the values that differ from the defaults', () => {
		expect(layoutShell(shell, { nav: 'side', corners: 'round' })).toContain(
			'<html lang="en" data-theme="myt-view" data-nav="side" data-corners="round">'
		);
		expect(layoutShell(shell, { nav: 'top', corners: 'square' })).toContain(
			'<html lang="en" data-theme="myt-view" data-corners="square">'
		);
	});

	it('is left alone for the defaults, and for a value that is not on the list', () => {
		expect(layoutShell(shell, DEFAULT_LAYOUT)).toBe(shell);
		expect(layoutShell(shell, { nav: 'bottom', corners: '"><script>' } as never)).toBe(shell);
	});

	it('touches the opening tag only, and works with the theme', () => {
		const page = shell + '<body><span data-corners="square"></span>';
		const out = layoutShell(themedShell(page, 'gruvbox'), { nav: 'rail', corners: 'soft' });
		expect(out).toContain('<html lang="en" data-theme="gruvbox" data-nav="rail">');
		expect(out).toContain('<span data-corners="square"></span>');
		expect(out.match(/data-nav=/g)).toHaveLength(1);
	});
});

describe('reading what was stored or sent', () => {
	it('keeps what is on the lists and drops the rest', () => {
		expect(layoutChoice('{"nav":"side","corners":"round"}')).toEqual({ nav: 'side', corners: 'round' });
		expect(layoutChoice({ nav: 'rail', corners: 'pointy', extra: 1 })).toEqual({ nav: 'rail' });
		for (const junk of [null, undefined, '', 'not json', '[]', '"side"', 7, '{"nav":3}']) {
			expect(layoutChoice(junk), String(junk)).toEqual({});
		}
		expect(isLayoutValue('nav', 'side')).toBe(true);
		expect(isLayoutValue('nav', 'round')).toBe(false);
		expect(isLayoutValue('theme', 'side')).toBe(false);
	});

	it('takes each option from the first choice that names it', () => {
		expect(layoutOf()).toEqual(DEFAULT_LAYOUT);
		expect(layoutOf({ nav: 'side' }, { nav: 'rail', corners: 'square' })).toEqual({ nav: 'side', corners: 'square' });
	});

	it('a form names only the options it changes, and cannot name an empty value', () => {
		const f = new FormData();
		f.set('nav', 'rail');
		f.set('theme', 'dracula');
		expect(layoutPatchFrom(f)).toEqual({ nav: 'rail' });
		expect(layoutPatchFrom(new FormData())).toEqual({});
		// No page offers "go back to the server's", so an empty value is one more value off the lists.
		f.set('corners', '');
		expect(layoutPatchFrom(f)).toEqual({ nav: 'rail', corners: '' });
		expect(setUserLayout(99, layoutPatchFrom(f))).toBe(false);
	});
});

describe('who sees which layout', () => {
	it('an existing server gains the setting without losing anything', async () => {
		const u = await createUser('owner', 'a-long-password');
		expect(u.id).toBe(1);
		expect(getUserPrefs(1).autoplayNext).toBe(false);
		expect(getUserPrefs(1).subtitleSize).toBe('large');
		expect(userLayout(1)).toEqual({});
		expect(layoutFor(u)).toEqual(DEFAULT_LAYOUT);
		expect(serverLayout()).toEqual(DEFAULT_LAYOUT);
		expect(layoutFor(null)).toEqual(DEFAULT_LAYOUT);
	});

	it('the owner sets the server\'s: signed-out pages and accounts that have not chosen follow it', async () => {
		const guest = await createUser('guest', 'a-long-password');
		expect(setServerLayout({ corners: 'square' })).toBe(true);
		expect(serverLayout()).toEqual({ nav: 'top', corners: 'square' });
		expect(layoutFor(null)).toEqual({ nav: 'top', corners: 'square' });
		expect(layoutFor(guest)).toEqual({ nav: 'top', corners: 'square' });
		// One option at a time: the other keeps what it had.
		expect(setServerLayout({ nav: 'side' })).toBe(true);
		expect(serverLayout()).toEqual({ nav: 'side', corners: 'square' });
	});

	it('an account chooses option by option, for itself alone, and can give each one up', () => {
		expect(setUserLayout(1, { nav: 'rail' })).toBe(true);
		expect(userLayout(1)).toEqual({ nav: 'rail' });
		// Its own menu, the server's corners.
		expect(layoutFor({ id: 1 })).toEqual({ nav: 'rail', corners: 'square' });
		expect(layoutFor({ id: 2 })).toEqual({ nav: 'side', corners: 'square' });
		// Choosing a default by name is a choice too: it holds when the server's is something else.
		expect(setUserLayout(1, { corners: 'soft' })).toBe(true);
		expect(layoutFor({ id: 1 })).toEqual({ nav: 'rail', corners: 'soft' });
		expect(setUserLayout(1, { nav: null })).toBe(true);
		expect(userLayout(1)).toEqual({ corners: 'soft' });
		expect(layoutFor({ id: 1 })).toEqual({ nav: 'side', corners: 'soft' });
		expect(setUserLayout(1, { corners: null })).toBe(true);
		expect(userLayout(1)).toEqual({});
		expect(stateDb().prepare('SELECT layout FROM user_prefs WHERE user_id = 1').get()).toEqual({ layout: null });
	});

	it('a value that is not on the lists is refused, and nothing changes', () => {
		setUserLayout(1, { nav: 'rail', corners: 'round' });
		const bad: Record<string, string | null>[] = [
			{ nav: 'bottom' },
			{ corners: 'side' },
			{ nav: 'side', corners: 'Round' },
			{ nav: '' },
			{},
			{ theme: 'dracula' }
		];
		for (const patch of bad) {
			expect(setUserLayout(1, patch), JSON.stringify(patch)).toBe(false);
			expect(setServerLayout(patch), JSON.stringify(patch)).toBe(false);
		}
		expect(userLayout(1)).toEqual({ nav: 'rail', corners: 'round' });
		expect(serverLayout()).toEqual({ nav: 'side', corners: 'square' });
	});

	it('something stored that later leaves the lists falls back for that option only', () => {
		stateDb().prepare(`UPDATE user_prefs SET layout = '{"nav":"drawer","corners":"round"}' WHERE user_id = 1`).run();
		expect(userLayout(1)).toEqual({ corners: 'round' });
		expect(layoutFor({ id: 1 })).toEqual({ nav: 'side', corners: 'round' });
		appMetaSet('layout', 'not json at all');
		expect(serverLayout()).toEqual(DEFAULT_LAYOUT);
		expect(layoutFor({ id: 1 })).toEqual({ nav: 'top', corners: 'round' });
	});

	it('the layout, the theme and the settings the apps keep do not overwrite each other', () => {
		setUserTheme(1, 'tokyo-night');
		setUserLayout(1, { nav: 'side', corners: 'square' });
		setUserPrefs(1, { subtitleColor: 'yellow' });
		expect(userTheme(1)).toBe('tokyo-night');
		expect(userLayout(1)).toEqual({ nav: 'side', corners: 'square' });
		setUserTheme(1, null);
		expect(userLayout(1)).toEqual({ nav: 'side', corners: 'square' });
		expect(getUserPrefs(1).subtitleColor).toBe('yellow');
		expect(getUserPrefs(1).subtitleSize).toBe('large');
		// A first row made by choosing a layout takes the defaults for everything else.
		setUserLayout(2, { corners: 'round' });
		expect(getUserPrefs(2).autoplayNext).toBe(true);
		expect(userTheme(2)).toBeNull();
		// Not one of the settings the apps read.
		expect(Object.keys(getUserPrefs(2))).not.toContain('layout');
	});

	it('going back to the defaults is stored as "not set"', () => {
		setServerLayout({ nav: 'rail', corners: 'round' });
		expect(setServerLayout({ nav: 'top' })).toBe(true);
		expect(stateDb().prepare("SELECT value FROM app_meta WHERE key = 'layout'").get()).toEqual({
			value: '{"corners":"round"}'
		});
		expect(setServerLayout({ corners: 'soft' })).toBe(true);
		expect(serverLayout()).toEqual(DEFAULT_LAYOUT);
		expect(stateDb().prepare("SELECT value FROM app_meta WHERE key = 'layout'").get()).toBeUndefined();
	});
});
