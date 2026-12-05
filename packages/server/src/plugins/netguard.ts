import { BlockList, isIP } from "node:net";
import { lookup as dnsLookup } from "node:dns/promises";

/**
 * Address checks for outbound requests. The app runs on a home LAN, so
 * anything that is not a public unicast address is refused.
 */
const blocked = new BlockList();
for (const [net, prefix] of [
  ["0.0.0.0", 8], // "this" network, unspecified
  ["10.0.0.0", 8], // RFC 1918
  ["100.64.0.0", 10], // CGNAT
  ["127.0.0.0", 8], // loopback
  ["169.254.0.0", 16], // link-local, incl. 169.254.169.254 metadata
  ["172.16.0.0", 12], // RFC 1918
  ["192.0.0.0", 24], // IETF protocol assignments
  ["192.0.2.0", 24], // TEST-NET-1
  ["192.88.99.0", 24], // 6to4 relay anycast
  ["192.168.0.0", 16], // RFC 1918
  ["198.18.0.0", 15], // benchmarking
  ["198.51.100.0", 24], // TEST-NET-2
  ["203.0.113.0", 24], // TEST-NET-3
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved, incl. broadcast
] as const) {
  blocked.addSubnet(net, prefix, "ipv4");
}
for (const [net, prefix] of [
  ["::", 128], // unspecified
  ["::1", 128], // loopback
  ["::", 96], // IPv4-compatible (deprecated)
  ["100::", 64], // discard
  ["2001::", 23], // IETF protocol assignments (incl. Teredo, ORCHID)
  ["2001:db8::", 32], // documentation
  ["fc00::", 7], // unique local
  ["fe80::", 10], // link-local
  ["fec0::", 10], // site-local (deprecated)
  ["ff00::", 8], // multicast
] as const) {
  blocked.addSubnet(net, prefix, "ipv6");
}

/** Expand an IPv6 address to eight 16-bit groups. */
function ipv6Groups(address: string): number[] | null {
  let addr = address.toLowerCase();
  const zone = addr.indexOf("%");
  if (zone !== -1) addr = addr.slice(0, zone);
  // Dotted IPv4 tail, e.g. ::ffff:127.0.0.1
  const tail = /(\d+\.\d+\.\d+\.\d+)$/.exec(addr);
  if (tail) {
    const parts = tail[1].split(".").map(Number);
    if (parts.some((p) => p > 255)) return null;
    addr =
      addr.slice(0, -tail[1].length) +
      ((parts[0] << 8) | parts[1]).toString(16) +
      ":" +
      ((parts[2] << 8) | parts[3]).toString(16);
  }
  const halves = addr.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const rest = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const fill = halves.length === 2 ? 8 - head.length - rest.length : 0;
  const groups = [...head, ...Array<string>(Math.max(fill, 0)).fill("0"), ...rest].map((g) =>
    Number.parseInt(g, 16),
  );
  return groups.length === 8 && groups.every((g) => Number.isInteger(g) && g >= 0 && g <= 0xffff)
    ? groups
    : null;
}

function v4FromGroups(hi: number, lo: number): string {
  return `${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`;
}

/**
 * The IPv4 address embedded in an IPv6 form that routes to IPv4: mapped
 * (::ffff:a.b.c.d), NAT64 (64:ff9b::/96) and 6to4 (2002::/16).
 */
export function embeddedIPv4(address: string): string | null {
  const g = ipv6Groups(address);
  if (!g) return null;
  const zeros = (n: number) => g.slice(0, n).every((x) => x === 0);
  if (zeros(5) && g[5] === 0xffff) return v4FromGroups(g[6], g[7]);
  if (g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every((x) => x === 0))
    return v4FromGroups(g[6], g[7]);
  if (g[0] === 0x2002) return v4FromGroups(g[1], g[2]);
  return null;
}

/** True when `address` (an IP literal) is a public unicast address. */
export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return !blocked.check(address, "ipv4");
  if (family === 6) {
    const v4 = embeddedIPv4(address);
    if (v4 !== null) return isPublicAddress(v4);
    const zone = address.indexOf("%");
    return !blocked.check(zone === -1 ? address : address.slice(0, zone), "ipv6");
  }
  return false;
}

export interface ResolvedAddress {
  address: string;
  family: 4 | 6;
}

export type Resolver = (hostname: string) => Promise<ResolvedAddress[]>;

export const systemResolver: Resolver = async (hostname) => {
  const results = await dnsLookup(hostname, { all: true, verbatim: true });
  return results.map((r) => ({ address: r.address, family: r.family as 4 | 6 }));
};

export class BlockedAddressError extends Error {
  override name = "BlockedAddressError";
}

export class HostNotAllowedError extends Error {
  override name = "HostNotAllowedError";
}

/** Normalize a URL hostname: strip IPv6 brackets and a trailing dot, lowercase. */
export function normalizeHostname(hostname: string): string {
  let h = hostname.toLowerCase();
  if (h.startsWith("[") && h.endsWith("]")) h = h.slice(1, -1);
  if (h.endsWith(".")) h = h.slice(0, -1);
  return h;
}

/** Match a hostname against an allowlist; `*.example.com` matches subdomains only. */
export function isHostAllowed(hostname: string, allowlist: readonly string[]): boolean {
  const host = normalizeHostname(hostname);
  return allowlist.some((pattern) => {
    const p = pattern.toLowerCase();
    if (p.startsWith("*.")) return host.endsWith(p.slice(1)) && host.length > p.length - 1;
    return host === p;
  });
}

/**
 * Resolve a hostname and require every address to be public. Returns the
 * addresses to connect to. IP literals are checked directly.
 */
export async function resolvePublic(
  hostname: string,
  resolver: Resolver = systemResolver,
): Promise<ResolvedAddress[]> {
  const host = normalizeHostname(hostname);
  const literal = isIP(host);
  const addresses = literal ? [{ address: host, family: literal as 4 | 6 }] : await resolver(host);
  if (addresses.length === 0) throw new BlockedAddressError(`No addresses for ${host}`);
  for (const a of addresses) {
    if (!isPublicAddress(a.address))
      throw new BlockedAddressError(
        `Refusing to connect to non-public address ${a.address} for ${host}`,
      );
  }
  return addresses;
}

/**
 * Check a URL for a client library that does its own fetching (for example
 * `json-meta-client`): https only, host on the allowlist, public addresses.
 */
export async function assertUrlAllowed(
  url: string | URL,
  allowlist: readonly string[],
  resolver: Resolver = systemResolver,
): Promise<void> {
  const u = new URL(url);
  if (u.protocol !== "https:")
    throw new HostNotAllowedError(`Only https URLs are allowed: ${u.origin}`);
  if (u.username || u.password)
    throw new HostNotAllowedError("URLs with credentials are not allowed");
  if (!isHostAllowed(u.hostname, allowlist))
    throw new HostNotAllowedError(`Host not on allowlist: ${u.hostname}`);
  await resolvePublic(u.hostname, resolver);
}
