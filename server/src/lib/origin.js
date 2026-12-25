import { ALLOWED_ORIGINS } from '../config.js';

// Whether a request that changes something, or opens a websocket, came from
// Quireloop's own pages. The session cookie is SameSite=Lax, which stops other
// sites, but not a page on a sibling subdomain (lab.example.org and
// wiki.example.org are the same "site"), and not every browser applies it to
// websockets. A page there could otherwise restore a version, approve a
// device, or open a live editing connection as whoever is signed in.
//
// Only browsers are in question: they always say where such a request comes
// from. A request with no such header is a program (the sync client, curl, the
// tests), which holds no ambient cookie to abuse.
export function isSameOrigin(req) {
  const origin = req.headers.origin;
  if (origin && ALLOWED_ORIGINS.includes(origin)) return true;

  // The browser's own verdict, where it gives one. It doesn't depend on the
  // Host header, so it holds behind any reverse proxy.
  const site = req.headers['sec-fetch-site'];
  if (site) return site === 'same-origin' || site === 'none';

  if (!origin) return true;
  let page;
  try {
    page = new URL(origin);
  } catch {
    return false; // "null": a sandboxed frame or a file:// page
  }
  const forwarded = String(req.headers['x-forwarded-host'] ?? '').split(',')[0].trim();
  return isSameHost(page, req.headers.host) || isSameHost(page, forwarded);
}

// A websocket handshake carries no Sec-Fetch-Site, so it is judged on names.
// The usual nginx line, `proxy_set_header Host $host`, drops the port, and on
// a server reached at https://lab.example:8443 an exact comparison refused
// every editing connection. A name that arrives without a port is therefore
// compared without one. That gives nothing away: cookies are not kept apart
// by port, so a page on another port of the same name is sent the session
// cookie regardless.
function isSameHost(page, name) {
  if (!name) return false;
  if (name === page.host) return true;
  let named;
  try {
    named = new URL(`http://${name}`);
  } catch {
    return false;
  }
  return named.port === '' && named.hostname === page.hostname;
}
