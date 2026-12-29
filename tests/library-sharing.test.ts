/**
 * Sharing a WHOLE LIBRARY with an account, and making a whole library private (the boxes on a
 * library's own row at /admin/visibility).
 *
 * This is access control, so what must never happen is stated first: a whole-library tick showing
 * anything outside that library, or to anybody but that account; a private channel that arrives
 * LATER being hidden from somebody who has the whole library, or shown to somebody who has not;
 * taking the tick away leaving access behind; a library made public keeping ticks that come back to
 * life when it is made private again; anybody but the owner changing any of it.
 *
 * Both decisions are checked every time: the guard for one id (`canSeeChannel`, `canSeeVideo`) and
 * the SQL the lists embed (`visibilityClause`, through `listChannels` and `listVideos`).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { tempEnv, writeChannelVideo, writeShow, writeMovie } from './helpers';

const env = tempEnv();
const { scan } = await import('../src/lib/server/indexer');
const { db } = await import('../src/lib/server/db');
const { stateDb } = await import('../src/lib/server/state');
const { addLibrary, deleteLibrary, getLibrary, listLibraries } = await import('../src/lib/server/libraries');
const { createUser, deleteUser } = await import('../src/lib/server/auth');
const { listChannels, listVideos } = await import('../src/lib/server/queries');
const { createSharerLink, setLinkChannelGrant, grantedChannelIds, grantedLibraryIds } = await import(
	'../src/lib/server/federation'
);
const vis = await import('../src/lib/server/visibility');
const page = await import('../src/routes/admin/visibility/+page.server');

type User = { id: number; username: string };
let owner: User, friend: User, other: User;
let chLib: number, tvLib: number, filmLib: number;

const idOf = (name: string) =>
	(db().prepare('SELECT id FROM channels WHERE name = ?').get(name) as { id: string }).id;
const videoOf = (channelId: string) =>
	(db().prepare('SELECT id FROM videos WHERE channel_id = ? LIMIT 1').get(channelId) as { id: string }).id;
const isPrivate = (channelId: string) => vis.getChannelVisibility(channelId).private;
const wholeOf = (libraryId: number) => (vis.libraryGrantsByLibrary().get(libraryId) ?? []).sort();

/** Does this account reach the channel, by every way there is? All four must agree. */
function sees(user: User, channelId: string): boolean {
	const guard = vis.canSeeChannel(user, channelId);
	const video = vis.canSeeVideo(user, videoOf(channelId));
	const inGrid = listChannels(user).some((c) => c.id === channelId);
	const inFeed = listVideos({ userId: user.id, limit: 500, showWatched: true }).some(
		(v) => v.channel_id === channelId
	);
	expect([video, inGrid, inFeed]).toEqual([guard, guard, guard]);
	return guard;
}

/** A channel in no library (rows from before libraries were configured). A scan prunes it, as it
 *  is on no disk, so a test that needs it puts it back. */
function addLoose(): void {
	db().prepare("INSERT OR REPLACE INTO channels (id, name, kind, library_id, video_count) VALUES ('loose', 'Loose', 'channel', NULL, 1)").run();
	db().prepare(
		"INSERT OR REPLACE INTO videos (id, channel_id, title, video_path, info_path, mtime) VALUES ('l1', 'loose', 'Loose one', 'x/l1.mp4', 'x/l1.info.json', 0)"
	).run();
}

function form(fields: Record<string, string>): Request {
	const body = new FormData();
	for (const [k, v] of Object.entries(fields)) body.set(k, v);
	return new Request('http://s/admin/visibility', { method: 'POST', body });
}
/** What an action answered: its data, the `fail` it returned, or the error it threw. */
async function act(name: keyof typeof page.actions, user: User | undefined, fields: Record<string, string>) {
	try {
		const out = (await page.actions[name]({ locals: { user }, request: form(fields) } as never)) as
			| { status?: number; data?: unknown }
			| Record<string, unknown>;
		return { status: (out as { status?: number }).status ?? 200 };
	} catch (e) {
		return { status: (e as { status?: number }).status ?? 500 };
	}
}

beforeAll(async () => {
	addLibrary('Channels', 'ch', 'channels', false);
	addLibrary('Shows', 'tv', 'series', false);
	addLibrary('Films', 'films', 'movies', false);
	const libId = (name: string) => listLibraries().find((l) => l.name === name)!.id;
	[chLib, tvLib, filmLib] = [libId('Channels'), libId('Shows'), libId('Films')];
	writeChannelVideo(env.mediaRoot, 'ch/Alpha', 'a1');
	writeChannelVideo(env.mediaRoot, 'ch/Beta', 'b1');
	writeShow(env.mediaRoot, 'tv', 'ShowOne');
	writeShow(env.mediaRoot, 'tv', 'ShowTwo');
	writeMovie(env.mediaRoot, 'films', 'Film A (2020)');
	writeMovie(env.mediaRoot, 'films', 'Film B (2021)');
	await scan();
	owner = await createUser('owner', 'pw123456'); // the first account is the owner
	friend = await createUser('friend', 'pw123456');
	other = await createUser('other', 'pw123456');
});
afterAll(() => env.cleanup());

describe('a whole library for one account', () => {
	it('starts from the rule there was: private hides, a tick on the channel shows', () => {
		const alpha = idOf('Alpha');
		expect(sees(friend, alpha)).toBe(true); // public
		vis.setChannelPrivate(alpha, true);
		expect(sees(friend, alpha)).toBe(false);
		expect(sees(owner, alpha)).toBe(true);
		vis.setChannelGrants(alpha, [friend.id]);
		expect(sees(friend, alpha)).toBe(true);
		expect(sees(other, alpha)).toBe(false);
		vis.setChannelGrants(alpha, []);
	});

	it('shows everything private in that library to that account, and nothing else to anybody', () => {
		const [alpha, beta, one] = [idOf('Alpha'), idOf('Beta'), idOf('ShowOne')];
		vis.setChannelPrivate(beta, true);
		vis.setChannelPrivate(one, true);
		vis.setLibraryGrant(chLib, friend.id, true);
		expect(sees(friend, alpha)).toBe(true);
		expect(sees(friend, beta)).toBe(true);
		expect(sees(other, alpha)).toBe(false); // somebody else: nothing
		expect(sees(other, beta)).toBe(false);
		expect(sees(friend, one)).toBe(false); // another library: nothing
		expect(wholeOf(chLib)).toEqual([friend.id]);
	});

	it('covers what arrives later, private from its first scan', async () => {
		vis.setLibraryPrivate(chLib, true); // new arrivals private from here on
		writeChannelVideo(env.mediaRoot, 'ch/Gamma', 'g1');
		await scan();
		const gamma = idOf('Gamma');
		expect(isPrivate(gamma)).toBe(true);
		expect(sees(friend, gamma)).toBe(true); // nobody ticked anything for Gamma
		expect(sees(other, gamma)).toBe(false);
	});

	it('covers a mirrored channel that a federation sync put in the library', () => {
		db().prepare(
			"INSERT INTO channels (id, name, kind, library_id, video_count, peer_id) VALUES ('fed:p1:far', 'Far', 'channel', ?, 1, 'p1')"
		).run(chLib);
		db().prepare(
			"INSERT INTO videos (id, channel_id, title, video_path, info_path, mtime, peer_id) VALUES ('fed:p1:f1', 'fed:p1:far', 'Far one', 'fed:p1/f1', 'fed:p1/f1', 0, 'p1')"
		).run();
		vis.setChannelPrivate('fed:p1:far', true);
		expect(sees(friend, 'fed:p1:far')).toBe(true);
		expect(sees(other, 'fed:p1:far')).toBe(false);
	});

	it('does not reach a private channel that sits in no library', () => {
		addLoose();
		vis.setChannelPrivate('loose', true);
		expect(sees(friend, 'loose')).toBe(false);
		expect(sees(owner, 'loose')).toBe(true);
	});

	// The box on a library's row is the top of a tree: unticked, nothing under it stays ticked for
	// that account. (0.4.16 kept the channel ticks, so the box fell back to a dash and the owner
	// could not clear a library from its own row.)
	it("taken away, takes that library's channel ticks with it: that account's, in that library", () => {
		const [alpha, beta, one] = [idOf('Alpha'), idOf('Beta'), idOf('ShowOne')];
		vis.setChannelGrants(beta, [friend.id, other.id]); // a channel ticked by itself, under the library's tick
		vis.setChannelGrants(one, [friend.id]); // a show in another library
		vis.setChannelGrants('loose', [friend.id]); // a channel in no library
		vis.setLibraryGrant(chLib, friend.id, false);
		expect(sees(friend, alpha)).toBe(false);
		expect(sees(friend, idOf('Gamma'))).toBe(false);
		expect(sees(friend, beta)).toBe(false);
		expect(wholeOf(chLib)).toEqual([]);
		expect(vis.getChannelVisibility(beta).grantedUserIds).toEqual([other.id]); // somebody else's tick stays
		expect(sees(other, beta)).toBe(true);
		expect(sees(friend, one)).toBe(true); // another library is not touched
		expect(vis.canSeeChannel(friend, 'loose')).toBe(true); // nor a channel in no library
		vis.setChannelGrants(beta, []);
		vis.setChannelGrants(one, []);
		vis.setChannelGrants('loose', []);
	});

	it('ticked again after that, it is the whole library and nothing ticked one by one', () => {
		vis.setLibraryGrant(chLib, friend.id, true);
		expect(sees(friend, idOf('Beta'))).toBe(true);
		expect(vis.getChannelVisibility(idOf('Beta')).grantedUserIds).toEqual([]);
		vis.setLibraryGrant(chLib, friend.id, false);
		expect(sees(friend, idOf('Beta'))).toBe(false);
	});

	it('an unknown channel, an unknown account and no account see nothing', () => {
		vis.setLibraryGrant(chLib, friend.id, true);
		expect(vis.canSeeChannel(friend, 'no-such-channel')).toBe(false);
		expect(vis.canSeeChannel(null, idOf('Alpha'))).toBe(false);
		expect(vis.canSeeChannel({ id: 9999 }, idOf('Alpha'))).toBe(false);
		expect(listChannels({ id: 9999 }).some((c) => c.id === idOf('Alpha'))).toBe(false);
	});
});

describe('a whole library private or public', () => {
	it('private: every channel in it, the default for new arrivals, and no other library', () => {
		vis.setChannelPrivate(idOf('ShowOne'), false);
		vis.setLibraryPrivate(tvLib, true);
		expect(isPrivate(idOf('ShowOne'))).toBe(true);
		expect(isPrivate(idOf('ShowTwo'))).toBe(true);
		expect(getLibrary(tvLib)?.newPrivate).toBe(true);
		expect(getLibrary(filmLib)?.newPrivate).toBe(false);
		expect(isPrivate(idOf('Films'))).toBe(false);
		expect(sees(friend, idOf('ShowOne'))).toBe(false); // friend has Channels whole, not Shows
	});

	it('private keeps the ticks there are', () => {
		vis.setChannelGrants(idOf('ShowOne'), [other.id]);
		vis.setLibraryGrant(tvLib, friend.id, true);
		vis.setLibraryPrivate(tvLib, true);
		expect(sees(other, idOf('ShowOne'))).toBe(true);
		expect(sees(other, idOf('ShowTwo'))).toBe(false);
		expect(sees(friend, idOf('ShowTwo'))).toBe(true);
	});

	it('public: everybody sees it, and every tick of that library is gone for good', async () => {
		vis.setLibraryPrivate(tvLib, false);
		expect(sees(other, idOf('ShowTwo'))).toBe(true);
		expect(getLibrary(tvLib)?.newPrivate).toBe(false);
		expect(wholeOf(tvLib)).toEqual([]);
		expect(vis.getChannelVisibility(idOf('ShowOne')).grantedUserIds).toEqual([]);
		// The other library is untouched: still private, friend still has it whole.
		expect(isPrivate(idOf('Alpha'))).toBe(true);
		expect(wholeOf(chLib)).toEqual([friend.id]);
		// Private again starts with nobody: no tick from before comes back.
		vis.setLibraryPrivate(tvLib, true);
		expect(sees(friend, idOf('ShowTwo'))).toBe(false);
		expect(sees(other, idOf('ShowOne'))).toBe(false);
		// A show that arrives now is private, and seen by nobody but the owner.
		writeShow(env.mediaRoot, 'tv', 'ShowThree');
		await scan();
		expect(isPrivate(idOf('ShowThree'))).toBe(true);
		expect(sees(friend, idOf('ShowThree'))).toBe(false);
		expect(sees(owner, idOf('ShowThree'))).toBe(true);
	});
});

describe('a library that is one channel (movies)', () => {
	it('is one channel, and its tick taken away takes the channel tick with it', () => {
		const films = db().prepare('SELECT id FROM channels WHERE library_id = ?').all(filmLib) as { id: string }[];
		expect(films).toHaveLength(1);
		const film = films[0].id;
		vis.setLibraryPrivate(filmLib, true);
		expect(isPrivate(film)).toBe(true);
		vis.setChannelGrants(film, [friend.id]); // how it was shared before there were library ticks
		expect(sees(friend, film)).toBe(true);
		vis.setLibraryGrant(filmLib, friend.id, false);
		expect(sees(friend, film)).toBe(false);
		vis.setLibraryGrant(filmLib, friend.id, true);
		expect(sees(friend, film)).toBe(true);
		expect(sees(other, film)).toBe(false);
	});
});

describe('the column buttons', () => {
	it('"all" for a user is every library whole, plus the private channels in no library', () => {
		addLoose();
		expect(isPrivate('loose')).toBe(true);
		vis.revokeUserEverything(other.id);
		vis.grantUserEverything(other.id);
		for (const lib of [chLib, tvLib, filmLib]) expect(wholeOf(lib)).toContain(other.id);
		expect(sees(other, 'loose')).toBe(true);
		expect(sees(other, idOf('ShowThree'))).toBe(true);
		expect(sees(other, idOf('Gamma'))).toBe(true);
	});

	it('"none" for a user removes them from every channel and every library', () => {
		vis.revokeUserEverything(other.id);
		for (const lib of [chLib, tvLib, filmLib]) expect(wholeOf(lib)).not.toContain(other.id);
		expect(sees(other, 'loose')).toBe(false);
		expect(sees(other, idOf('Gamma'))).toBe(false);
		expect(wholeOf(chLib)).toEqual([friend.id]); // nobody else's ticks moved
	});

	it('everything public clears every tick and every default; everything private sets them', () => {
		vis.setAllChannelsPublic();
		expect(sees(other, idOf('Gamma'))).toBe(true);
		expect(vis.libraryGrantsByLibrary().size).toBe(0);
		for (const lib of [chLib, tvLib, filmLib]) expect(getLibrary(lib)?.newPrivate).toBe(false);
		vis.setAllChannelsPrivate();
		expect(sees(other, idOf('Gamma'))).toBe(false);
		expect(sees(friend, idOf('Gamma'))).toBe(false); // the old tick did not come back
		for (const lib of [chLib, tvLib, filmLib]) expect(getLibrary(lib)?.newPrivate).toBe(true);
	});
});

describe('the page', () => {
	it('is the owner alone: its data and every action', async () => {
		expect(() => page.load({ locals: { user: friend } } as never)).toThrow();
		for (const name of ['setLibraryVisibility', 'setLibraryGrant', 'setFedLibraryGrant', 'setUserGrants', 'setAllVisibility'] as const) {
			expect((await act(name, friend, { libraryId: String(chLib), userId: String(friend.id), private: '0', on: '1', mode: 'all' })).status).toBe(403);
			expect((await act(name, undefined, { libraryId: String(chLib), userId: String(friend.id), private: '0', on: '1', mode: 'all' })).status).toBe(403);
		}
		expect(sees(friend, idOf('Alpha'))).toBe(false); // none of it happened
		expect(isPrivate(idOf('Alpha'))).toBe(true);
	});

	it('refuses what it cannot read, and changes nothing', async () => {
		const bad = [
			['setLibraryVisibility', { libraryId: '9999', private: '1' }],
			['setLibraryVisibility', { libraryId: String(chLib), private: 'yes' }],
			['setLibraryVisibility', { libraryId: String(chLib) }],
			['setLibraryGrant', { libraryId: '9999', userId: String(friend.id), on: '1' }],
			['setLibraryGrant', { libraryId: String(chLib), userId: '9999', on: '1' }],
			['setLibraryGrant', { libraryId: String(chLib), userId: String(owner.id), on: '1' }], // the owner sees all already
			['setLibraryGrant', { libraryId: String(chLib), userId: String(friend.id) }],
			['setLibraryGrant', { libraryId: 'x', userId: String(friend.id), on: '1' }]
		] as const;
		for (const [name, fields] of bad) expect((await act(name, owner, fields)).status, JSON.stringify(fields)).toBe(400);
		expect(vis.libraryGrantsByLibrary().size).toBe(0);
		expect(getLibrary(chLib)?.newPrivate).toBe(true);
	});

	it('ticks and unticks a library for a user, and says who has what', async () => {
		expect((await act('setLibraryGrant', owner, { libraryId: String(chLib), userId: String(friend.id), on: '1' })).status).toBe(200);
		expect(sees(friend, idOf('Gamma'))).toBe(true);
		const data = page.load({ locals: { user: owner } } as never) as {
			libraries: { id: number; format: string; newPrivate: boolean; grantedUserIds: number[] }[];
			channels: { id: string; videoCount: number }[];
		};
		expect(data.libraries.find((l) => l.id === chLib)).toMatchObject({ newPrivate: true, grantedUserIds: [friend.id] });
		expect(data.libraries.find((l) => l.id === tvLib)?.grantedUserIds).toEqual([]);
		expect(data.channels.find((c) => c.id === idOf('Films'))?.videoCount).toBe(2);
		vis.setChannelGrants(idOf('Beta'), [friend.id]); // also ticked by itself
		expect((await act('setLibraryGrant', owner, { libraryId: String(chLib), userId: String(friend.id), on: '0' })).status).toBe(200);
		expect(sees(friend, idOf('Gamma'))).toBe(false);
		expect(sees(friend, idOf('Beta'))).toBe(false); // unticked on the library's row: out of every channel in it
	});

	it('makes a library public and private', async () => {
		expect((await act('setLibraryVisibility', owner, { libraryId: String(tvLib), private: '0' })).status).toBe(200);
		expect(sees(other, idOf('ShowOne'))).toBe(true);
		expect(getLibrary(tvLib)?.newPrivate).toBe(false);
		expect((await act('setLibraryVisibility', owner, { libraryId: String(tvLib), private: '1' })).status).toBe(200);
		expect(sees(other, idOf('ShowOne'))).toBe(false);
	});

	it('a movies library: a user or a server unticked is off for the collection itself too', async () => {
		const film = idOf('Films');
		vis.setChannelGrants(film, [friend.id]);
		expect((await act('setLibraryGrant', owner, { libraryId: String(filmLib), userId: String(friend.id), on: '0' })).status).toBe(200);
		expect(sees(friend, film)).toBe(false);

		const link = createSharerLink('peer-server-1', 'Peer', null);
		setLinkChannelGrant(link.id, film, true); // shared with the server the old way, by its channel
		expect((await act('setFedLibraryGrant', owner, { linkId: String(link.id), libraryId: String(filmLib), on: '0' })).status).toBe(200);
		expect(grantedChannelIds(link.id).has(film)).toBe(false);
		expect(grantedLibraryIds(link.id).has(filmLib)).toBe(false);
		// In a library with more than one channel it is the same rule: off takes the server out of
		// every channel of that library, and leaves its ticks in another library alone.
		setLinkChannelGrant(link.id, idOf('Alpha'), true);
		setLinkChannelGrant(link.id, idOf('ShowOne'), true);
		await act('setFedLibraryGrant', owner, { linkId: String(link.id), libraryId: String(chLib), on: '1' });
		expect(grantedChannelIds(link.id).has(idOf('Alpha'))).toBe(true);
		await act('setFedLibraryGrant', owner, { linkId: String(link.id), libraryId: String(chLib), on: '0' });
		expect(grantedChannelIds(link.id).has(idOf('Alpha'))).toBe(false);
		expect(grantedLibraryIds(link.id).has(chLib)).toBe(false);
		expect(grantedChannelIds(link.id).has(idOf('ShowOne'))).toBe(true);
		expect((await act('setFedLibraryGrant', owner, { linkId: String(link.id), libraryId: '9999', on: '1' })).status).toBe(400);
	});
});

describe('what goes away with an account or a library', () => {
	it('a deleted account leaves no library tick behind', async () => {
		const gone = await createUser('gone', 'pw123456');
		vis.setLibraryGrant(chLib, gone.id, true);
		expect(wholeOf(chLib)).toContain(gone.id);
		deleteUser(gone.id);
		expect(wholeOf(chLib)).not.toContain(gone.id);
	});

	it('a deleted library takes its ticks with it', () => {
		vis.setLibraryGrant(tvLib, friend.id, true);
		deleteLibrary(tvLib);
		expect(stateDb().prepare('SELECT COUNT(*) AS n FROM library_grants WHERE library_id = ?').get(tvLib)).toEqual({ n: 0 });
	});
});
