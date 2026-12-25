import dns from 'node:dns/promises';
import net from 'node:net';

// The address of an Ollama server is typed in by any member, and the server
// then makes requests to it. Ollama usually sits on this machine or the lab
// network, so private addresses have to stay allowed; what is closed off is
// what turns that into a way of reading other services: redirects, addresses
// that carry a password or a query, and the link-local range where cloud hosts
// keep their credentials. QUIRELOOP_OLLAMA_ALLOWED_HOSTS narrows members to a
// list ("localhost:11434,gpu1.lab:11434") on servers that want more.
const ALLOWED_HOSTS = (process.env.QUIRELOOP_OLLAMA_ALLOWED_HOSTS || '')
  .split(',')
  .map((h) => h.trim().toLowerCase())
  .filter(Boolean);

function isLinkLocal(address) {
  if (net.isIPv4(address)) return address.startsWith('169.254.') || address === '0.0.0.0';
  const lower = address.toLowerCase();
  if (lower.startsWith('::ffff:')) return isLinkLocal(lower.slice(7));
  return /^fe[89ab]/.test(lower) || lower === '::';
}

// Returns the address tidied up, or throws with a
// sentence that can be shown to the person who typed it.
export function normalizeOllamaUrl(input, { memberSupplied = true } = {}) {
  let url;
  try {
    url = new URL(String(input).trim());
  } catch {
    throw new Error('that does not look like a valid address');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('the address must start with http:// or https://');
  if (url.username || url.password) throw new Error('the address must not contain a user name or password');
  if (url.search || url.hash) throw new Error('give only the server address, like http://localhost:11434');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (net.isIP(host) && isLinkLocal(host)) throw new Error('that address is not allowed');
  if (memberSupplied && ALLOWED_HOSTS.length > 0 && !ALLOWED_HOSTS.includes(url.host.toLowerCase())) {
    throw new Error(`this server only allows these Ollama servers: ${ALLOWED_HOSTS.join(', ')}`);
  }
  // A path is kept: some run Ollama behind a proxy under one.
  return url.origin + url.pathname.replace(/\/+$/, '');
}

// Just before a request: a name can be made to resolve to the same forbidden
// range the check above refuses when written as a number.
export async function ollamaBase(config) {
  const origin = normalizeOllamaUrl(config.ollamaBaseUrl, { memberSupplied: Boolean(config.memberSupplied) });
  const host = new URL(origin).hostname.replace(/^\[|\]$/g, '');
  if (!net.isIP(host)) {
    const found = await dns.lookup(host, { all: true }).catch(() => []);
    if (found.some(({ address }) => isLinkLocal(address))) throw new Error('that address is not allowed');
  }
  return origin;
}
