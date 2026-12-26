// A page of this server is usually in a browser. It can also be in a window of an app of ours:
// MytView Desktop shows a server's own pages in the system's web view (desktop/src/window.rs).
// The pages are the same build in both, and the window may be showing a server that is older or
// newer than the app, so the app never reaches into a page. It says one thing instead, before the
// page's scripts run, and a page that knows the hook acts on it:
//
//   window.mytviewHost = { servers: "mytview://app/…" }
//
//   servers   where the person picks another server: a page the HOST draws. The account menu and
//             the sign-in page link to it ("Switch server…").
//
// Rules, both ways:
// - A browser defines nothing, and everything here is then inert. Nothing is drawn by the server
//   for it: the answer is read in the browser, after the page is there.
// - The host tells a page that it is in the app, never which servers the person has. One server's
//   page must not learn another server's address. That is why the list is the host's own page and
//   not items in this menu.
// - A page asks the host for nothing and sends it nothing. The one thing it does is link to the
//   address above, which must be in the host's own scheme.

const HOST_SCHEME = 'mytview://';

type Host = { servers?: unknown };

/** Where the host lets the person pick another server, or null in a browser. */
export function hostServersUrl(scope: unknown = globalThis): string | null {
	const host = (scope as { mytviewHost?: Host } | null | undefined)?.mytviewHost;
	const url = host?.servers;
	return typeof url === 'string' && url.startsWith(HOST_SCHEME) ? url : null;
}
