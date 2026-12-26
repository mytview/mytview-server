/**
 * The address the server hands out as its own (a TV's pairing page, a share link, a reset link,
 * the address a federation invite carries). The hard part is the scheme: adapter-node writes
 * `https` into the URL of any request that does not say otherwise, and the server itself only
 * ever speaks plain http.
 */
import { describe, it, expect, afterAll, vi } from 'vitest';
import { tempEnv } from './helpers';

const env = tempEnv();
afterAll(() => {
	delete process.env.ORIGIN;
	delete process.env.PROTOCOL_HEADER;
	env.cleanup();
});

/** A request as adapter-node hands it over with no ORIGIN set: https assumed, the Host as sent. */
const direct = (host: string, headers: Record<string, string> = {}) => ({
	request: new Request(`http://${host}/x`, { headers }),
	url: new URL(`https://${host}/x`)
});

/** The function as a server started with these variables has it. */
async function withEnv(vars: Record<string, string>) {
	delete process.env.ORIGIN;
	delete process.env.PROTOCOL_HEADER;
	Object.assign(process.env, vars);
	vi.resetModules();
	return (await import('../src/lib/server/origin')).externalOrigin;
}

describe('the address the server gives as its own', () => {
	it('is plain http when the server is reached directly and nothing says otherwise', async () => {
		const externalOrigin = await withEnv({});
		// A home network by number, this computer itself, a name on the network.
		expect(externalOrigin(direct('192.168.1.20:8700'))).toBe('http://192.168.1.20:8700');
		expect(externalOrigin(direct('127.0.0.1:8700'))).toBe('http://127.0.0.1:8700');
		expect(externalOrigin(direct('Sams-Mac.local:8701'))).toBe('http://sams-mac.local:8701');
	});

	it('is the proxy\'s when a proxy says who it is', async () => {
		const externalOrigin = await withEnv({});
		expect(
			externalOrigin(direct('mytview:8700', { 'x-forwarded-host': 'videos.example.com', 'x-forwarded-proto': 'https' }))
		).toBe('https://videos.example.com');
		// Several proxies in a row: the first is the one the person reached.
		expect(
			externalOrigin(direct('mytview:8700', { 'x-forwarded-host': 'videos.example.com, inner', 'x-forwarded-proto': 'https, http' }))
		).toBe('https://videos.example.com');
		// A proxy that names the host and not the scheme: as before, the scheme adapter-node wrote.
		expect(externalOrigin(direct('mytview:8700', { 'x-forwarded-host': 'videos.example.com' }))).toBe(
			'https://videos.example.com'
		);
		// A proxy that keeps the Host and says only the scheme.
		expect(externalOrigin(direct('videos.example.com', { 'x-forwarded-proto': 'https' }))).toBe(
			'https://videos.example.com'
		);
		expect(externalOrigin(direct('192.168.1.20:8700', { 'x-forwarded-proto': 'http' }))).toBe('http://192.168.1.20:8700');
	});

	it('is what adapter-node was told, when it was told', async () => {
		// ORIGIN: SvelteKit makes every request's URL start with it.
		let externalOrigin = await withEnv({ ORIGIN: 'https://videos.example.com' });
		expect(
			externalOrigin({ request: new Request('http://mytview:8700/x'), url: new URL('https://videos.example.com/x') })
		).toBe('https://videos.example.com');
		// PROTOCOL_HEADER: adapter-node reads the scheme from a header of the owner's choosing.
		externalOrigin = await withEnv({ PROTOCOL_HEADER: 'x-scheme' });
		expect(externalOrigin(direct('videos.example.com'))).toBe('https://videos.example.com');
	});

	it('is the real one on a development server, which says http itself', async () => {
		const externalOrigin = await withEnv({});
		expect(
			externalOrigin({ request: new Request('http://localhost:5173/x'), url: new URL('http://localhost:5173/x') })
		).toBe('http://localhost:5173');
	});
});
