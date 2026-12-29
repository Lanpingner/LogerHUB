/**
 * Address helpers shared by the gateway (which looks visitors up) and the console (which
 * decides who can be an attacker). One definition, so the two can never disagree about
 * whether an address is somewhere on the internet.
 */

/** An address as bytes: 4 for IPv4, 16 for IPv6. An IPv4-mapped IPv6 address
 *  (`::ffff:1.2.3.4`) comes back as its 4 IPv4 bytes. Null for anything else. */
export function ipBytes(ip: string): number[] | null {
  if (!ip || ip.length > 64) return null
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip)
  if (v4) {
    const b = v4.slice(1).map(Number)
    return b.every((n) => n <= 255) ? b : null
  }
  // Hex digits, colons and dots only. A zone identifier (`fe80::1%eth0`) is refused rather
  // than stripped: it is never a visitor on the internet, and whatever follows the `%` is
  // free text that must not ride along into a query.
  if (!/^[0-9a-fA-F:.]+$/.test(ip) || !ip.includes(':')) return null
  let s = ip.toLowerCase()
  // An embedded IPv4 tail, as in ::ffff:1.2.3.4, becomes two hex groups.
  const tail = /^(.*:)(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(s)
  if (tail) {
    const b = ipBytes(tail[2])
    if (!b) return null
    s = tail[1] + ((b[0] << 8) | b[1]).toString(16) + ':' + ((b[2] << 8) | b[3]).toString(16)
  }
  const halves = s.split('::')
  if (halves.length > 2) return null
  const head = halves[0] ? halves[0].split(':') : []
  const rest = halves.length === 2 && halves[1] ? halves[1].split(':') : []
  const missing = 8 - head.length - rest.length
  if (halves.length === 1 ? head.length !== 8 : missing < 1) return null
  const groups = [...head, ...Array(halves.length === 2 ? missing : 0).fill('0'), ...rest]
  const out: number[] = []
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null
    const n = parseInt(g, 16)
    out.push(n >> 8, n & 0xff)
  }
  const mapped = out.slice(0, 10).every((x) => x === 0) && out[10] === 0xff && out[11] === 0xff
  return mapped ? out.slice(12) : out
}

/** Whether `ip` falls inside `cidr` (`a.b.c.d/n`, `x::/n`, or a bare address). */
export function inCidr(ip: string, cidr: string): boolean {
  const slash = cidr.indexOf('/')
  const a = ipBytes(ip)
  const b = ipBytes(slash === -1 ? cidr : cidr.slice(0, slash))
  if (!a || !b || a.length !== b.length) return false
  const bits = slash === -1 ? a.length * 8 : Number(cidr.slice(slash + 1))
  if (!Number.isInteger(bits) || bits < 0 || bits > a.length * 8) return false
  for (let i = 0; i < bits >> 3; i++) if (a[i] !== b[i]) return false
  const rem = bits & 7
  if (rem === 0) return true
  const mask = (0xff << (8 - rem)) & 0xff
  return (a[bits >> 3] & mask) === (b[bits >> 3] & mask)
}

/** Ranges that are never a visitor on the internet: private, loopback, link-local,
 *  carrier-grade NAT, "this network", multicast and reserved, and their IPv6 kin. */
const NOT_PUBLIC = [
  '0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16', '172.16.0.0/12',
  '192.0.0.0/24', '192.168.0.0/16', '198.18.0.0/15', '224.0.0.0/4', '240.0.0.0/4',
  '::/128', '::1/128', 'fc00::/7', 'fe80::/10', 'ff00::/8',
]

/** True for an address somewhere on the public internet; false for private, local or
 *  reserved ranges and for anything that does not parse. */
export function isPublicAddress(ip: string): boolean {
  if (!ipBytes(ip)) return false
  return !NOT_PUBLIC.some((c) => inCidr(ip, c))
}
