import { describe, expect, it } from 'vitest';
import { hostServersUrl } from '../src/lib/host';

// The hook a host app (the desktop app's window) sets for the pages: src/lib/host.ts.
describe('a page inside an app of ours', () => {
	it('in a browser there is no host, and nothing to link to', () => {
		expect(hostServersUrl({})).toBeNull();
		expect(hostServersUrl(undefined)).toBeNull();
		expect(hostServersUrl(null)).toBeNull();
		expect(hostServersUrl()).toBeNull(); // the real global scope of this test run
	});

	it('the host names its own page for picking a server', () => {
		const scope = { mytviewHost: { servers: 'mytview://app/settings' } };
		expect(hostServersUrl(scope)).toBe('mytview://app/settings');
	});

	it('an address outside the host’s own scheme is not linked to', () => {
		for (const servers of [
			'https://example.com/',
			'http://127.0.0.1:8700/',
			'javascript:alert(1)',
			'//example.com',
			'MYTVIEW://app/settings',
			'',
			42,
			null,
			{ href: 'mytview://app/settings' }
		]) {
			expect(hostServersUrl({ mytviewHost: { servers } })).toBeNull();
		}
	});

	it('a host that says nothing about servers gets no link', () => {
		expect(hostServersUrl({ mytviewHost: {} })).toBeNull();
		expect(hostServersUrl({ mytviewHost: 'yes' })).toBeNull();
	});
});
