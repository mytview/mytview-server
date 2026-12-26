/**
 * How a page looks for the person looking at it (web only: the apps follow their platforms): the
 * THEME it is coloured with (lib/themes.ts) and the LAYOUT options it is arranged by
 * (lib/layoutOptions.ts: the menu across the top or at the side, the corners).
 *
 * Two settings and one rule, the same for both. The OWNER sets the server's: what the sign-in and
 * share pages show, and what every account sees until it chooses. Each ACCOUNT may choose its own on
 * /account, which follows it to every browser it signs in on. The rule: the account's choice, else
 * the server's, else MytView's own. For the layout the rule is applied option by option, so an
 * account that moved its menu to the side still follows the server's corners.
 *
 * Everything is stored as ids and checked against the lists on the way in AND on the way out, so a
 * theme or a value that later leaves its list quietly falls back instead of leaving somebody with
 * an unstyled page.
 *
 * The account's choices live in their own columns of user_prefs and are deliberately NOT part of
 * UserPrefs (prefs.ts): those are what the apps read and write, and none of this means anything there.
 */
import { DEFAULT_THEME, isTheme } from '$lib/themes';
import {
	DEFAULT_LAYOUT,
	LAYOUT_OPTIONS,
	isLayoutValue,
	layoutChoice,
	layoutOf,
	type Layout,
	type LayoutChoice
} from '$lib/layoutOptions';
import { appMetaGet, appMetaSet, stateDb } from './state';

const SERVER_KEY = 'theme';

/** The owner's choice for this server. */
export function serverTheme(): string {
	const v = appMetaGet(SERVER_KEY);
	return isTheme(v) ? v : DEFAULT_THEME;
}

/** False (and nothing stored) for an id that is not on the list. The default is stored as "not set",
 *  so a server that never changed it follows the default should that ever move. */
export function setServerTheme(id: string): boolean {
	if (!isTheme(id)) return false;
	appMetaSet(SERVER_KEY, id === DEFAULT_THEME ? null : id);
	return true;
}

/** The account's own choice, or null when it follows the server. */
export function userTheme(userId: number): string | null {
	const row = stateDb().prepare('SELECT theme FROM user_prefs WHERE user_id = ?').get(userId) as
		| { theme: string | null }
		| undefined;
	return isTheme(row?.theme) ? row.theme : null;
}

/** null goes back to following the server. False (and nothing stored) for an unknown id. */
export function setUserTheme(userId: number, id: string | null): boolean {
	if (id != null && !isTheme(id)) return false;
	// The other columns keep their values (or take their defaults on a first row): this touches one.
	stateDb()
		.prepare(
			`INSERT INTO user_prefs (user_id, theme) VALUES (?, ?)
			 ON CONFLICT(user_id) DO UPDATE SET theme = excluded.theme`
		)
		.run(userId, id);
	return true;
}

/** The theme to draw a page in for this viewer (null = nobody signed in). */
export function themeFor(user: { id: number } | null | undefined): string {
	return (user ? userTheme(user.id) : null) ?? serverTheme();
}

// ── Layout options ───────────────────────────────────────────────────────────────────────────────

const LAYOUT_KEY = 'layout';

/** A change to the layout: a value per option it names, null for "follow whoever is next". */
export type LayoutPatch = Record<string, string | null>;

/** The patch laid over what was stored, or null when it names nothing or names something that is
 *  not on the lists (then nothing is stored at all). */
function patched(stored: LayoutChoice, patch: LayoutPatch): Record<string, string> | null {
	const next: Record<string, string> = { ...stored };
	let named = 0;
	for (const opt of LAYOUT_OPTIONS) {
		if (!(opt.id in patch)) continue;
		const v = patch[opt.id];
		named++;
		if (v == null) delete next[opt.id];
		else if (isLayoutValue(opt.id, v)) next[opt.id] = v;
		else return null;
	}
	return named > 0 ? next : null;
}
const stored = (o: Record<string, string>) => (Object.keys(o).length ? JSON.stringify(o) : null);

/** The owner's choices for this server, every option filled in. */
export function serverLayout(): Layout {
	return layoutOf(layoutChoice(appMetaGet(LAYOUT_KEY)));
}

/** False (and nothing stored) for a value that is not on the lists. A default is stored as "not
 *  set", like the default theme. */
export function setServerLayout(patch: LayoutPatch): boolean {
	const next = patched(layoutChoice(appMetaGet(LAYOUT_KEY)), patch);
	if (!next) return false;
	for (const opt of LAYOUT_OPTIONS) if (next[opt.id] === DEFAULT_LAYOUT[opt.id]) delete next[opt.id];
	appMetaSet(LAYOUT_KEY, stored(next));
	return true;
}

/** Only what the account chose itself: an option it left alone is absent and follows the server. */
export function userLayout(userId: number): LayoutChoice {
	const row = stateDb().prepare('SELECT layout FROM user_prefs WHERE user_id = ?').get(userId) as
		| { layout: string | null }
		| undefined;
	return layoutChoice(row?.layout);
}

/** A null value goes back to following the server for that option. False (and nothing stored) for
 *  a value that is not on the lists. */
export function setUserLayout(userId: number, patch: LayoutPatch): boolean {
	const next = patched(userLayout(userId), patch);
	if (!next) return false;
	stateDb()
		.prepare(
			`INSERT INTO user_prefs (user_id, layout) VALUES (?, ?)
			 ON CONFLICT(user_id) DO UPDATE SET layout = excluded.layout`
		)
		.run(userId, stored(next));
	return true;
}

/** The layout to draw a page with for this viewer (null = nobody signed in). */
export function layoutFor(user: { id: number } | null | undefined): Layout {
	return layoutOf(user ? userLayout(user.id) : {}, layoutChoice(appMetaGet(LAYOUT_KEY)));
}

/** What a form posted for the layout: the options it named, as sent. (A form cannot ask to go back
 *  to following: no page offers that, so an empty value is refused like any other that is not on
 *  the lists.) */
export function layoutPatchFrom(form: FormData): LayoutPatch {
	const patch: LayoutPatch = {};
	for (const opt of LAYOUT_OPTIONS) {
		const v = form.get(opt.id);
		if (typeof v === 'string') patch[opt.id] = v;
	}
	return patch;
}
