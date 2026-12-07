import { describe, it, expect } from 'vitest';
import { buildTcScript, policeBurstKb, PRIVATE_V4 } from '../../src/bandwidth/script';
import { tarFiles } from '../../src/bandwidth/tar';

describe('bandwidth tc script', () => {
  it('always resets existing shaping first', () => {
    const s = buildTcScript({ downKbit: 1000, upKbit: 500 });
    expect(s.indexOf('qdisc del dev "$i" root')).toBeLessThan(s.indexOf('qdisc add'));
    expect(s).toContain('qdisc del dev "$i" ingress');
  });

  it('only removes when both directions are unlimited', () => {
    const s = buildTcScript({ downKbit: null, upKbit: null });
    expect(s).not.toContain('qdisc add');
    expect(s).toContain('removed');
  });

  it('limits upload with htb and keeps private destinations unlimited', () => {
    const s = buildTcScript({ downKbit: null, upKbit: 2000 });
    expect(s).toContain('htb rate 2000kbit ceil 2000kbit');
    expect(s).not.toContain('ingress\n  tc filter');
    expect(s).not.toContain('police');
    for (const net of PRIVATE_V4) expect(s).toContain(`match ip dst ${net} flowid 1:20`);
    expect(s).toContain('match ip6 dst fc00::/7 flowid 1:20');
  });

  it('polices download and lets private sources pass', () => {
    const s = buildTcScript({ downKbit: 50000, upKbit: null });
    expect(s).toContain('handle ffff: ingress');
    expect(s).toContain(`police rate 50000kbit burst ${policeBurstKb(50000)}k drop`);
    expect(s).toContain('match ip src 192.168.0.0/16 action ok');
    expect(s).not.toContain('htb');
  });

  it('rejects rates that are not positive integers', () => {
    expect(() => buildTcScript({ downKbit: 0, upKbit: null })).toThrow();
    expect(() => buildTcScript({ downKbit: 1.5, upKbit: null })).toThrow();
    expect(() => buildTcScript({ downKbit: null, upKbit: -1 })).toThrow();
  });

  it('uses a burst of at least 32 KB', () => {
    expect(policeBurstKb(100)).toBe(32);
    expect(policeBurstKb(80000)).toBe(1000);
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
