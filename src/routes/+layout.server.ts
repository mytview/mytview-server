import type { LayoutServerLoad } from './$types';
import { isOwner, canInvite } from '$lib/server/visibility';
import { listLibraries } from '$lib/server/libraries';
import { visibleLibraryIds } from '$lib/server/queries';
import { layoutFor, themeFor } from '$lib/server/appearance';

export const load: LayoutServerLoad = ({ locals }) => {
	const user = locals.user;
	// Per-library nav tabs, but only libraries this user can actually see media in (≥1 visible channel
	// with videos, regardless of watched state) — an all-private or empty library is hidden entirely.
	// Empty → the header falls back to a single generic "Channels" link. Nav needs only id/name/format.
	const vis = visibleLibraryIds(user);
	const libraries = user
		? listLibraries()
				.filter((l) => vis.has(l.id))
				.map((l) => ({ id: l.id, name: l.name, format: l.format }))
		: [];
	return {
		user,
		isOwner: isOwner(user),
		canInvite: canInvite(user),
		libraries,
		// The theme and the layout options this viewer's pages are drawn with. The server already put
		// them in the page shell; the layout keeps the shell in step when an answer changes without a
		// page load (signing in or out, picking another theme, moving the menu).
		theme: themeFor(user),
		layout: layoutFor(user)
	};
};
