// Where a library lives in the web app, and where an owner is taken once their first libraries are
// indexed. Shared by the header tabs, the Recent page's empty state and the Libraries page.

type LibraryRef = { id: number; name: string; format: 'channels' | 'series' | 'movies' };

/** A library's own page. A movies library goes straight to its poster wall (its one synthetic
 *  `movies:<id>` channel): a channels page listing a single tile would be a pointless hop. */
export const libraryHref = (lib: Pick<LibraryRef, 'id' | 'format'>): string =>
	lib.format === 'movies' ? `/channel/${encodeURIComponent('movies:' + lib.id)}` : `/channels?library=${lib.id}`;

/**
 * Where to go when the first index is done: Recent, if anything will be in it; otherwise the first
 * library's own page. Movies stay out of Recent by default (libraryDefaults.ts), so a server that
 * holds only films would otherwise be sent to an empty feed.
 */
export function afterFirstIndex(libraries: (LibraryRef & { showInRecent: boolean })[]): { href: string; label: string } {
	if (libraries.length === 0 || libraries.some((l) => l.showInRecent)) return { href: '/', label: 'Recent' };
	return { href: libraryHref(libraries[0]), label: libraries[0].name };
}
