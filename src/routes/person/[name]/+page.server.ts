import { error } from '@sveltejs/kit';
import { personTitles } from '$lib/server/queries';
import type { PageServerLoad } from './$types';

// A person's page: the movies and shows in this library they are credited on (queries.ts
// `personTitles`). 404 when there is none this user may see.
export const load: PageServerLoad = ({ params, locals }) => {
	if (!locals.user) throw error(401);
	const person = personTitles(locals.user, params.name); // already URL-decoded by SvelteKit
	if (!person) throw error(404, 'Nobody by that name is credited in this library.');
	return { person };
};
