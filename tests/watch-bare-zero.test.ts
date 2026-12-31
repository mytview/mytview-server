/**
 * A bare `{position: 0}` is what a player's clock reads before the video has started. The Apple apps
 * up to 1.4 send it when a film is closed before its first picture, and storing it wiped the place
 * the viewer had. Both watch routes ignore it; everything that states something is stored as before.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { tempEnv, writeChannelVideo } from './helpers';

const env = tempEnv();
const { scan } = await import('../src/lib/server/indexer');
const { addLibrary } = await import('../src/lib/server/libraries');
const { createUser } = await import('../src/lib/server/auth');
const { stateDb } = await import('../src/lib/server/state');
const { saveWatch, getWatch } = await import('../src/lib/server/watch');
const v1 = await import('../src/routes/api/v1/watch/[id]/+server');
const web = await import('../src/routes/api/watch/[id]/+server');

let user: { id: number; username: string };
const post = async (route: typeof v1 | typeof web, id: string, body: string) => {
	const res = await route.POST({
		params: { id },
		locals: { user },
		request: new Request('http://x/', { method: 'POST', body })
	} as never);
	expect(res.status).toBe(200);
	return res.json();
};
const row = (id: string) =>
	stateDb().prepare('SELECT position, watched, updated_at FROM watch_state WHERE user_id = ? AND video_id = ?').get(user.id, id);

describe('a bare position of 0 says nothing', () => {
	beforeAll(async () => {
		writeChannelVideo(env.mediaRoot, 'Chan', 'film', { duration: 3000 });
		writeChannelVideo(env.mediaRoot, 'Chan', 'never', { duration: 3000 });
		addLibrary('Chans', '', 'channels', false);
		await scan();
		const u = await createUser('owner', 'pw123456');
		user = { id: u.id, username: 'owner' };
	});
	afterAll(() => env.cleanup());
	beforeEach(() => saveWatch(user.id, 'film', { watched: false, position: 1500 }));

	for (const [name, route] of [['the apps', v1], ['the web pages', web]] as const) {
		it(`${name}: closing a film before it has started keeps the viewer's place`, async () => {
			const before = row('film');
			const answer = await post(route, 'film', '{"position":0}');
			if (route === v1) expect(answer).toEqual({ position: 1500, watched: false });
			// Not even the time of the last change moves: the Plex sync reads it as "something changed here".
			expect(row('film')).toEqual(before);
			await post(route, 'film', '{"position":-0.2}'); // a clock just before its start
			expect(row('film')).toEqual(before);
		});

		it(`${name}: a video never watched does not become one that was opened`, async () => {
			await post(route, 'never', '{"position":0}');
			expect(row('never')).toBeUndefined();
		});

		it(`${name}: a watched video stays watched`, async () => {
			saveWatch(user.id, 'film', { watched: true });
			await post(route, 'film', '{"position":0}');
			expect(getWatch(user.id, 'film')).toEqual({ position: 0, watched: true });
		});

		it(`${name}: whoever really goes back to the start is believed`, async () => {
			await post(route, 'film', '{"position":1.2}'); // a second of playback after "start over"
			expect(getWatch(user.id, 'film')).toEqual({ position: 1.2, watched: false });
			saveWatch(user.id, 'film', { position: 1500 });
			await post(route, 'film', '{"watched":false,"position":0}'); // clearing it on purpose
			expect(getWatch(user.id, 'film')).toEqual({ position: 0, watched: false });
		});

		it(`${name}: a body that cannot be read changes nothing`, async () => {
			const before = row('film');
			for (const body of ['', 'null', '7', '{}', '{"position":"12"}', '{"position":null,"watched":"yes"}']) await post(route, 'film', body);
			expect(row('film')).toEqual(before);
		});
	}

	it('the rule is about what a CLIENT sends: a 0 saved by the server itself is stored', () => {
		saveWatch(user.id, 'film', { position: 0 });
		expect(getWatch(user.id, 'film')).toEqual({ position: 0, watched: false });
	});
});
