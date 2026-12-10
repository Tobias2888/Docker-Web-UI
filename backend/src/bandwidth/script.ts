/**
 * Builds the shell scripts the nettools helper runs. Only traffic to and from public addresses is limited:
 * private, LAN, loopback and link-local ranges stay at full speed, so a container talking to its database or a
 * NAS is not throttled.
 *
 * Upload is shaped (HTB) on the container's own interfaces. Download is shaped on the host's end of each of
 * the container's veth pairs, where traffic toward the container leaves the host: shaping queues packets,
 * which TCP copes with. Policing them on arrival instead (the fallback for interfaces without a veth peer,
 * e.g. macvlan) drops whole bursts, and TCP then runs far below the limit.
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

/** Policer burst in kilobytes (fallback only): about 250 ms of traffic at the limit, at least 64 KB. */
export const policeBurstKb = (downKbit: number) => Math.max(64, Math.ceil(downKbit / 32));

/** One interface of the container, as the container script reports it. */
export interface ContainerIface {
  name: string;
  ifindex: number;
  /** Index of its peer: for a veth, the host end's index in the host's namespace. */
  iflink: number;
}

/** Interfaces that are up: every namespace also has placeholder tunnel devices (tunl0, gre0, …), all down. */
const IFACES = `IFACES=$(ip -o link show up | awk -F': ' '{print $2}' | cut -d@ -f1 | grep -vx lo | tr '\\n' ' ')`;

/**
 * Runs in the container's namespace: removes any shaping (also the policer older versions used for downloads),
 * sets the upload limit if there is one, and prints `iface <name> <ifindex> <iflink>` for each interface.
 */
export function buildContainerScript(upKbit: number | null): string {
  checkRate(upKbit, 'upload');
  const lines: string[] = [
    IFACES,
    'for i in $IFACES; do',
    '  tc qdisc del dev "$i" root 2>/dev/null || true',
    '  tc qdisc del dev "$i" ingress 2>/dev/null || true',
    'done',
    'set -e'
  ];
  if (upKbit !== null) {
    // Everything goes to the limited class 1:10 by default; private destinations to unlimited 1:20.
    lines.push(
      'for i in $IFACES; do',
      '  tc qdisc add dev "$i" root handle 1: htb default 10',
      `  tc class add dev "$i" parent 1: classid 1:10 htb rate ${upKbit}kbit ceil ${upKbit}kbit quantum 1514`,
      '  tc class add dev "$i" parent 1: classid 1:20 htb rate 10gbit quantum 1514',
      ...PRIVATE_V4.map(
        (n) => `  tc filter add dev "$i" parent 1: protocol ip prio 1 u32 match ip dst ${n} flowid 1:20`
      ),
      ...PRIVATE_V6.map(
        (n) => `  tc filter add dev "$i" parent 1: protocol ipv6 prio 2 u32 match ip6 dst ${n} flowid 1:20`
      ),
      'done'
    );
  }
  lines.push(
    'for i in $IFACES; do',
    '  echo "iface $i $(cat /sys/class/net/$i/ifindex) $(cat /sys/class/net/$i/iflink)"',
    'done'
  );
  return lines.join('\n') + '\n';
}

/** Reads the `iface` lines of the container script's output. */
export function parseIfaces(output: string): ContainerIface[] {
  const out: ContainerIface[] = [];
  for (const m of output.matchAll(/^iface ([A-Za-z0-9_.-]{1,15}) (\d+) (\d+)\s*$/gm)) {
    out.push({ name: m[1], ifindex: Number(m[2]), iflink: Number(m[3]) });
  }
  return out;
}

/**
 * Runs in the host's namespace: for each container interface whose peer there is a veth pointing back at it,
 * removes old shaping and (with a rate) shapes traffic toward the container. Prints `shaped <ifindex>` for
 * those and `noveth <ifindex>` for the others, which get the policer fallback.
 */
export function buildHostScript(downKbit: number | null, ifaces: ContainerIface[]): string {
  checkRate(downKbit, 'download');
  const lines: string[] = [];
  for (const { ifindex, iflink } of ifaces) {
    if (!Number.isInteger(ifindex) || !Number.isInteger(iflink)) throw new Error('invalid interface index');
    lines.push(
      `dev=$(ip -o link show | awk -F': ' '$1 == ${iflink} {print $2}' | cut -d@ -f1)`,
      // Only the container's own veth end: the iflink of a macvlan is the host's real network card.
      `if [ -n "$dev" ] && ip -d -o link show dev "$dev" | grep -qw veth && [ "$(cat /sys/class/net/$dev/iflink)" = "${ifindex}" ]; then`,
      '  tc qdisc del dev "$dev" root 2>/dev/null || true'
    );
    if (downKbit !== null) {
      lines.push(
        '  tc qdisc add dev "$dev" root handle 1: htb default 10',
        `  tc class add dev "$dev" parent 1: classid 1:10 htb rate ${downKbit}kbit ceil ${downKbit}kbit quantum 1514`,
        '  tc class add dev "$dev" parent 1: classid 1:20 htb rate 10gbit quantum 1514',
        ...PRIVATE_V4.map(
          (n) => `  tc filter add dev "$dev" parent 1: protocol ip prio 1 u32 match ip src ${n} flowid 1:20`
        ),
        ...PRIVATE_V6.map(
          (n) => `  tc filter add dev "$dev" parent 1: protocol ipv6 prio 2 u32 match ip6 src ${n} flowid 1:20`
        )
      );
    }
    lines.push(`  echo "shaped ${ifindex}"`, 'else', `  echo "noveth ${ifindex}"`, 'fi');
  }
  return ['set -e', ...lines].join('\n') + '\n';
}

/** Container interfaces the host script could not shape. */
export function unshaped(output: string): Set<number> {
  return new Set([...output.matchAll(/^noveth (\d+)\s*$/gm)].map((m) => Number(m[1])));
}

/**
 * Fallback, in the container's namespace: polices traffic arriving on these interfaces. `mtu 64k` because the
 * kernel merges arriving packets (GRO) and the policer's default of 2 KB would drop every merged one.
 */
export function buildPoliceScript(downKbit: number, ifnames: string[]): string {
  checkRate(downKbit, 'download');
  const lines = ['set -e'];
  for (const name of ifnames) {
    if (!/^[A-Za-z0-9_.-]{1,15}$/.test(name)) throw new Error('invalid interface name');
    lines.push(
      `tc qdisc add dev ${name} handle ffff: ingress`,
      ...PRIVATE_V4.map(
        (n) => `tc filter add dev ${name} parent ffff: protocol ip prio 1 u32 match ip src ${n} action ok`
      ),
      ...PRIVATE_V6.map(
        (n) => `tc filter add dev ${name} parent ffff: protocol ipv6 prio 2 u32 match ip6 src ${n} action ok`
      ),
      `tc filter add dev ${name} parent ffff: protocol all prio 10 u32 match u32 0 0 police rate ${downKbit}kbit burst ${policeBurstKb(downKbit)}k mtu 64k drop`
    );
  }
  return lines.join('\n') + '\n';
}
