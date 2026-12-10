import { describe, it, expect } from 'vitest';
import {
  buildContainerScript,
  buildHostScript,
  buildPoliceScript,
  parseIfaces,
  policeBurstKb,
  PRIVATE_V4,
  unshaped
} from '../../src/bandwidth/script';
import { tarFiles } from '../../src/bandwidth/tar';

describe('bandwidth container script', () => {
  it('always resets existing shaping first, the old download policer included', () => {
    const s = buildContainerScript(500);
    expect(s.indexOf('qdisc del dev "$i" root')).toBeLessThan(s.indexOf('qdisc add'));
    expect(s).toContain('qdisc del dev "$i" ingress');
  });

  it('only resets and reports interfaces without an upload limit', () => {
    const s = buildContainerScript(null);
    expect(s).not.toContain('qdisc add');
    expect(s).toContain('echo "iface $i');
  });

  it('limits upload with htb and keeps private destinations unlimited', () => {
    const s = buildContainerScript(2000);
    expect(s).toContain('htb rate 2000kbit ceil 2000kbit');
    expect(s).not.toContain('police');
    for (const net of PRIVATE_V4) expect(s).toContain(`match ip dst ${net} flowid 1:20`);
    expect(s).toContain('match ip6 dst fc00::/7 flowid 1:20');
  });

  it('rejects rates that are not positive integers', () => {
    expect(() => buildContainerScript(0)).toThrow();
    expect(() => buildContainerScript(1.5)).toThrow();
    expect(() => buildHostScript(-1, [])).toThrow();
    expect(() => buildPoliceScript(0, ['eth0'])).toThrow();
  });

  it('reads the reported interfaces (the helper runs with a TTY: CRLF)', () => {
    expect(parseIfaces('iface eth0 11 537\r\niface eth1 13 540\r\nnoise\r\n')).toEqual([
      { name: 'eth0', ifindex: 11, iflink: 537 },
      { name: 'eth1', ifindex: 13, iflink: 540 }
    ]);
  });
});

describe('bandwidth host script', () => {
  const ifaces = [{ name: 'eth0', ifindex: 11, iflink: 537 }];

  it("shapes download on the container's veth peer only, private sources unlimited", () => {
    const s = buildHostScript(8000, ifaces);
    expect(s).toContain('$1 == 537');
    expect(s).toContain('grep -qw veth');
    expect(s).toContain('= "11" ]');
    expect(s).toContain('htb rate 8000kbit ceil 8000kbit');
    expect(s).toContain('match ip src 192.168.0.0/16 flowid 1:20');
    expect(s).not.toContain('police');
  });

  it('only resets when there is no download limit', () => {
    const s = buildHostScript(null, ifaces);
    expect(s).toContain('qdisc del dev "$dev" root');
    expect(s).not.toContain('qdisc add');
  });

  it('reports interfaces without a veth peer', () => {
    expect([...unshaped('shaped 11\r\nnoveth 13\r\n')]).toEqual([13]);
  });
});

describe('bandwidth policer fallback', () => {
  it('polices with room for merged packets and lets private sources pass', () => {
    const s = buildPoliceScript(50000, ['eth0']);
    expect(s).toContain(`police rate 50000kbit burst ${policeBurstKb(50000)}k mtu 64k drop`);
    expect(s).toContain('match ip src 192.168.0.0/16 action ok');
    expect(() => buildPoliceScript(1000, ['eth0; reboot'])).toThrow();
  });

  it('uses a burst of at least 64 KB', () => {
    expect(policeBurstKb(100)).toBe(64);
    expect(policeBurstKb(80000)).toBe(2500);
  });
});

describe('tar writer', () => {
  it('writes a valid ustar archive', () => {
    const tar = tarFiles({ Dockerfile: 'FROM alpine\n' });
    expect(tar.length % 512).toBe(0);
    expect(tar.subarray(0, 10).toString()).toBe('Dockerfile');
    expect(tar.subarray(257, 262).toString()).toBe('ustar');
    expect(parseInt(tar.subarray(124, 135).toString(), 8)).toBe(12);
    expect(tar.subarray(512, 524).toString()).toBe('FROM alpine\n');
    // checksum: sum of header bytes with the checksum field read as spaces
    const h = Buffer.from(tar.subarray(0, 512));
    const stored = parseInt(h.subarray(148, 154).toString(), 8);
    h.fill(0x20, 148, 156);
    expect(h.reduce((a, b) => a + b, 0)).toBe(stored);
  });
});
