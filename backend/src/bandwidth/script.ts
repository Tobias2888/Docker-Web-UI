/**
 * Builds the shell script the nettools helper runs inside a container's network namespace. Only traffic to
 * and from public addresses is limited: private, LAN, loopback and link-local ranges stay at full speed, so
 * a container talking to its database or a NAS is not throttled.
 */
import type { Rates } from '../db/repos/bandwidth';

export const PRIVATE_V4 = [
  '10.0.0.0/8',
  '172.16.0.0/12',
  '192.168.0.0/16',
  '100.64.0.0/10',
  '127.0.0.0/8',
  '169.254.0.0/16'
];
export const PRIVATE_V6 = ['fc00::/7', 'fe80::/10', '::1/128'];

/** Upper bound accepted for a limit: 100 Gbit/s. */
export const MAX_KBIT = 100_000_000;

function checkRate(v: number | null, what: string): void {
  if (v === null) return;
  if (!Number.isInteger(v) || v <= 0 || v > MAX_KBIT) throw new Error(`invalid ${what} rate: ${v}`);
}

/** Policer burst in kilobytes: about 100 ms of traffic at the limit, at least 32 KB so TCP is not starved. */
export const policeBurstKb = (downKbit: number) => Math.max(32, Math.ceil(downKbit / 80));

/**
 * The script first removes any shaping it (or anything else) set up, so running it again is safe. With both
 * rates null it only removes the limit. Rates are integers checked here, so nothing else ends up in the script.
 */
export function buildTcScript(rates: Rates): string {
  checkRate(rates.downKbit, 'download');
  checkRate(rates.upKbit, 'upload');
  const lines: string[] = [
    // Every interface except lo: a container on several networks has one per network.
    `IFACES=$(ip -o link show | awk -F': ' '{print $2}' | cut -d@ -f1 | grep -vx lo | tr '\\n' ' ')`,
    'for i in $IFACES; do',
    '  tc qdisc del dev "$i" root 2>/dev/null || true',
    '  tc qdisc del dev "$i" ingress 2>/dev/null || true',
    'done'
  ];
  if (rates.upKbit === null && rates.downKbit === null) {
    lines.push('echo "bandwidth limit removed"');
    return lines.join('\n') + '\n';
  }
  lines.push('set -e', 'for i in $IFACES; do');
  if (rates.upKbit !== null) {
    const up = rates.upKbit;
    // Upload: everything goes to the limited class 1:10 by default; private destinations to unlimited 1:20.
    lines.push(
      '  tc qdisc add dev "$i" root handle 1: htb default 10',
      `  tc class add dev "$i" parent 1: classid 1:10 htb rate ${up}kbit ceil ${up}kbit quantum 1514`,
      '  tc class add dev "$i" parent 1: classid 1:20 htb rate 10gbit quantum 1514',
      ...PRIVATE_V4.map(
        (n) => `  tc filter add dev "$i" parent 1: protocol ip prio 1 u32 match ip dst ${n} flowid 1:20`
      ),
      ...PRIVATE_V6.map(
        (n) => `  tc filter add dev "$i" parent 1: protocol ipv6 prio 2 u32 match ip6 dst ${n} flowid 1:20`
      )
    );
  }
  if (rates.downKbit !== null) {
    const down = rates.downKbit;
    // Download: police incoming traffic (no ifb module needed); private sources pass first.
    lines.push(
      '  tc qdisc add dev "$i" handle ffff: ingress',
      ...PRIVATE_V4.map(
        (n) => `  tc filter add dev "$i" parent ffff: protocol ip prio 1 u32 match ip src ${n} action ok`
      ),
      ...PRIVATE_V6.map(
        (n) => `  tc filter add dev "$i" parent ffff: protocol ipv6 prio 2 u32 match ip6 src ${n} action ok`
      ),
      `  tc filter add dev "$i" parent ffff: protocol all prio 10 u32 match u32 0 0 police rate ${down}kbit burst ${policeBurstKb(down)}k drop`
    );
  }
  lines.push('done', `echo "bandwidth limit applied on: $IFACES"`);
  return lines.join('\n') + '\n';
}
