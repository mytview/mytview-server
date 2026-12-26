import { env } from '$env/dynamic/private';
import { ORIGIN_SET } from './config';

// The externally-reachable origin for a request — the address the *user* actually reached the server
// by, as opposed to adapter-node's `url.origin`. In the documented deployment ORIGIN + HOST_HEADER are
// unset, so `url.origin` collapses to the raw `Host` header (forced to https), which behind a reverse
// proxy is the container's INTERNAL name, not the public one the user typed. That mismatch is what let a
// stale base URL strand the native clients (see docs/api-client-contract.md → base-URL authority).
//
// Single source of truth for every place the server hands a client/peer an ABSOLUTE server address —
// share links, the device-pairing verification URL/QR, and the `baseUrl` handbacks older clients still
// trust. Prefer the reverse proxy's `x-forwarded-host` (+ `x-forwarded-proto`); when no proxy is in
// front (header absent) fall back to `url.origin`, which honours ORIGIN when set and the connecting
// Host otherwise — so this is never worse than the old behaviour and strictly better when proxied.
//
// Trust model: `x-forwarded-host` is client-settable only when NOT behind a proxy (a real proxy
// overwrites it); even then the sole effect of a spoofed value is a wrong URL echoed back to the same
// caller (their own share link / their own pairing QR), never a cross-user issue. This mirrors the trust
// the public-share OG-image builder has always placed in the forwarded host.
//
// THE SCHEME, when nothing says it (2026-12-25). adapter-node writes `https` into `url` for any
// request that does not say otherwise, and this server never speaks TLS itself. So a server reached
// directly by a plain address (`http://192.168.1.20:8700`: a home network with no proxy, and
// always MytView Desktop) handed out `https://192.168.1.20:8700`, which nothing answers at.
// Measured: a TV was told to open `https://…/link`. The rule now, first match wins:
//   1. the proxy's `x-forwarded-host`, with its `x-forwarded-proto` (as before);
//   2. ORIGIN or PROTOCOL_HEADER is set: adapter-node was told, and `url.origin` is believed;
//   3. `x-forwarded-proto` alone (a proxy that keeps the Host and says only the scheme);
//   4. nothing: the request came as this server takes them, over plain http.
// The one setup this turns from right to wrong: a proxy that ends TLS, keeps the Host and sets
// none of the above. It gets an `http://` address until ORIGIN is set, as the docs ask for behind
// a proxy (owner's decision; the release notes say so).
const ADDRESS_CONFIGURED = ORIGIN_SET || !!env.PROTOCOL_HEADER?.trim();

const first = (value: string) => value.split(',')[0].trim();

export function externalOrigin(event: { request: Request; url: URL }): string {
	const { request, url } = event;
	const fwdHost = request.headers.get('x-forwarded-host');
	const fwdProto = request.headers.get('x-forwarded-proto');
	if (fwdHost) return `${fwdProto ? first(fwdProto) : url.protocol.replace(':', '')}://${first(fwdHost)}`;
	// A development server says what it really is; so does a configured one.
	if (ADDRESS_CONFIGURED || url.protocol === 'http:') return url.origin;
	if (fwdProto) return `${first(fwdProto)}://${url.host}`;
	return `http://${url.host}`;
}
