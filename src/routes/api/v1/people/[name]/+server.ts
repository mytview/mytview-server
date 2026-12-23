import { error, json } from '@sveltejs/kit';
import { personTitles, directPlayMap, verticalMap } from '$lib/server/queries';
import { signChannelArt, signedPath } from '$lib/server/mediaToken';
import { hiddenChannelIds } from '$lib/server/visibility';
import type { RequestHandler } from './$types';

// Everything in the library one person is credited on (contract §Credits "People"): `movies`
// newest first and `shows` by name, in the same item shapes as the movies wall and the shows grid,
// each with a `credit` saying what the person did there. Matched by name, and only over titles
// this user may see, so a name that appears only in a private channel answers 404 like a name
// nobody has. Auth: bearer token or cookie.
export const GET: RequestHandler = ({ params, locals }) => {
	if (!locals.user) throw error(401);
	const person = personTitles(locals.user, params.name);
	if (!person) throw error(404, 'person not found');
	const ids = person.movies.map((v) => v.id);
	const dp = directPlayMap(ids);
	const vert = verticalMap(ids);
	const hidden = hiddenChannelIds(locals.user.id);
	return json({
		name: person.name,
		imageUrl: person.imageUrl,
		movies: person.movies.map((v) => ({
			...v,
			directPlay: dp.get(v.id) ?? false,
			isVertical: vert.get(v.id) ?? false,
			thumb: v.thumb_path ? signedPath('thumb', v.id) : null,
			poster: v.poster_path ? signedPath('poster', v.id) : null
		})),
		shows: person.shows.map((c) => ({ ...signChannelArt(c), isHidden: hidden.has(c.id) }))
	});
};
