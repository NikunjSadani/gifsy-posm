/**
 * Real-client-IP forwarding to the API (runtime-agnostic: no `next/headers`, no Node built-ins, so
 * the edge proxy AND server actions share it).
 *
 * WHY: the API only ever sees THIS server as its peer, so its per-IP rate limits keyed every user into
 * one bucket. We tell the API who the real client is via {@link CLIENT_IP_HEADER}, authenticated by
 * {@link PROXY_SECRET_HEADER} = PROXY_SHARED_SECRET (Secret Manager, shared only with the API). The
 * API trusts the IP ONLY with the matching secret (api/src/common/throttle/client-ip.ts).
 *
 * WHAT IT IS USED FOR (owner policy 2026-11-15): the API's limits are PER PERSON (user / login email /
 * refresh token); this IP feeds only the high per-IP FLOOD BACKSTOPS (anonymous, login, refresh). On
 * prod the right-most XFF entry is a Cloudflare egress address (traffic arrives via the shared Gifsy
 * Cloudflare proxy), shared by many reps — so it must never drive per-person fairness. Staging (raw
 * run.app) sees real IPs. A shared-proxy header that restores the real client IP on prod is planned.
 *
 * WHICH X-Forwarded-For ENTRY: Cloud Run's Google Front End APPENDS the address of the peer it
 * accepted the TCP/TLS connection from to whatever X-Forwarded-For the caller sent
 * ("<caller-supplied…>, <client>"). Everything to the LEFT is caller-controlled and spoofable; the
 * RIGHT-MOST entry is the only one Google wrote. So we take the entry `CLIENT_IP_XFF_HOPS` positions
 * from the right (default 1 = right-most = Cloud Run direct on run.app). If another trusted proxy is
 * ever put in front (e.g. a Google external HTTPS LB adds "<client>, <lb-ip>", or a Cloudflare worker),
 * raise CLIENT_IP_XFF_HOPS by one per extra hop. Never take the left-most entry.
 *
 * FAIL-SAFE: no PROXY_SHARED_SECRET → neither header is sent (the API then behaves exactly as before).
 */

export const CLIENT_IP_HEADER = 'x-posm-client-ip';
export const PROXY_SECRET_HEADER = 'x-posm-proxy-secret';

const IPV4 = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;
const IPV6 = /^[0-9a-f:]*:[0-9a-f:.]*$/i;

/** Syntactic IP check (IPv4 dotted-quad, or an IPv6 literal incl. `::ffff:1.2.3.4`). */
export function isIpLiteral(v: string): boolean {
  if (v.length === 0 || v.length > 45) return false;
  if (IPV4.test(v)) return true;
  // Loose IPv6 shape check; the API re-validates strictly (node:net isIP) before trusting it.
  return IPV6.test(v) && (v.match(/:/g)?.length ?? 0) >= 2 && (v.match(/::/g)?.length ?? 0) <= 1;
}

/** How many trusted hops appended to X-Forwarded-For (default 1: Cloud Run's GFE only). */
export function trustedXffHops(env: Record<string, string | undefined> = process.env): number {
  const n = Number(env.CLIENT_IP_XFF_HOPS);
  return Number.isInteger(n) && n >= 1 ? n : 1;
}

/**
 * The client IP from an X-Forwarded-For value: the entry `hops` positions from the right (the one
 * our trusted edge appended). Returns null when the header is absent/short or the entry isn't an IP.
 */
export function clientIpFromXff(xff: string | null | undefined, hops: number = trustedXffHops()): string | null {
  if (!xff) return null;
  const parts = xff.split(',').map((p) => p.trim()).filter((p) => p.length > 0);
  if (parts.length < hops) return null;
  const ip = parts[parts.length - hops].toLowerCase();
  return isIpLiteral(ip) ? ip : null;
}

/** The client IP for an inbound request, from its headers (`Headers`, or anything with `get`). */
export function clientIpFromHeaders(headers: { get(name: string): string | null }): string | null {
  return clientIpFromXff(headers.get('x-forwarded-for'));
}

/** The configured shared secret, trimmed (a Windows-shell `\r` must not silently break the match). */
export function proxySharedSecret(env: Record<string, string | undefined> = process.env): string {
  return (env.PROXY_SHARED_SECRET ?? '').trim();
}

/**
 * Headers to attach to a server-side request to the API: the client IP + shared secret, or nothing
 * when either is unavailable (never send the IP without the secret — the API would ignore it anyway).
 */
export function proxyIdentityHeaders(clientIp: string | null | undefined): Record<string, string> {
  const secret = proxySharedSecret();
  if (!secret || !clientIp) return {};
  return { [CLIENT_IP_HEADER]: clientIp, [PROXY_SECRET_HEADER]: secret };
}

/** Remove any client-supplied copies of our identity headers (a browser must never set them). */
export function stripProxyIdentityHeaders(headers: Headers): void {
  headers.delete(CLIENT_IP_HEADER);
  headers.delete(PROXY_SECRET_HEADER);
}
