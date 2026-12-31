/**
 * What the hosted (HTTP) server must never treat as the caller's own machine.
 *
 * On the hosted server "localhost" is the server itself, and a private or
 * link-local address is its network. No port probe, tunnel or fetch goes there,
 * whoever is asking. stdio runs on the caller's machine and is not affected.
 */

import { lookup as dnsLookup } from 'node:dns';
import { BlockList, isIP } from 'node:net';

export const HOSTED_PRIVATE_TARGET_MESSAGE =
  'The hosted MCP server cannot reach local or private addresses. Use a public URL, or run the MCP on your own machine (stdio) to test localhost.';

const PRIVATE = new BlockList();
for (const [net, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.168.0.0', 16], ['198.18.0.0', 15],
] as const) PRIVATE.addSubnet(net, prefix, 'ipv4');
// IPv4-mapped forms (::ffff:a.b.c.d) are matched by the IPv4 rules above.
for (const [net, prefix] of [
  ['::', 96], ['64:ff9b::', 96], ['fc00::', 7], ['fe80::', 10], ['fec0::', 10],
] as const) PRIVATE.addSubnet(net, prefix, 'ipv6');

export function isHostedTransport(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env.DEBUGGAI_MCP_TRANSPORT || 'stdio').toLowerCase() === 'http';
}

/** A hostname or IP literal (brackets and trailing dot allowed) that is local or private. */
export function isPrivateOrLocalHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/%.*$/, '').replace(/\.+$/, '');
  const family = isIP(host);
  if (family) return PRIVATE.check(host, family === 4 ? 'ipv4' : 'ipv6');
  return /(^|\.)(localhost|local)$/.test(host) || /(^|\.)docker\.internal$/.test(host);
}

/** True when the URL's host is local or private. Scheme-less input is read as http. */
export function isPrivateOrLocalUrl(url: string): boolean {
  try {
    // The URL parser also canonicalises 127.1, 2130706433, 0x7f.0.0.1 and the like.
    return isPrivateOrLocalHost(new URL(/^https?:\/\//i.test(url) ? url : `http://${url}`).hostname);
  } catch {
    return false;
  }
}

/** DNS lookup that fails for a name with any local or private address (catches rebinding). */
export function publicOnlyLookup(hostname: string, options: any, callback: (...args: any[]) => void): void {
  dnsLookup(hostname, options, (err: NodeJS.ErrnoException | null, address: any, family?: number) => {
    const addresses: string[] = Array.isArray(address) ? address.map((a) => a.address) : [address];
    if (!err && addresses.some(isPrivateOrLocalHost)) return callback(new Error(HOSTED_PRIVATE_TARGET_MESSAGE));
    callback(err, address, family);
  });
}
