import { describe, it, expect } from 'vitest';
import { demux, logReader, normalizeStats } from '../../src/dockerclient/stream';

function frame(streamType: number, text: string): Buffer {
  const payload = Buffer.from(text, 'utf8');
  const header = Buffer.alloc(8);
  header.writeUInt8(streamType, 0);
  header.writeUInt32BE(payload.length, 4);
  return Buffer.concat([header, payload]);
}

describe('streaming helpers', () => {
  it('demuxes docker multiplexed streams into complete lines', () => {
    const buf = Buffer.concat([frame(1, 'one\n'), frame(2, 'two\n')]);
    const out: Array<[number, string]> = [];
    demux(buf, (s, l) => out.push([s, l]));
    expect(out).toEqual([
      [1, 'one'],
      [2, 'two']
    ]);
  });

  it('holds partial lines until a newline arrives within the same chunk', () => {
    const out: string[] = [];
    demux(Buffer.concat([frame(1, 'abc'), frame(1, '\ndef\n')]), (s, l) => out.push(l));
    expect(out).toEqual(['abc', 'def']);
  });

  it('logReader puts lines together however the stream is cut into chunks', () => {
    const all = Buffer.concat([frame(1, 'größe 1\nsecond '), frame(2, 'oops\n'), frame(1, 'half\nlast')]);
    for (let size = 1; size <= all.length; size++) {
      const out: Array<[number, string]> = [];
      const reader = logReader(false, (s, l) => out.push([s, l]));
      for (let i = 0; i < all.length; i += size) reader.push(all.subarray(i, i + size));
      reader.end();
      expect(out).toEqual([
        [1, 'größe 1'],
        [2, 'oops'],
        [1, 'second half'],
        [1, 'last']
      ]);
    }
  });

  it('logReader reads the plain text of containers with a TTY', () => {
    const out: string[] = [];
    const reader = logReader(true, (_s, l) => out.push(l));
    reader.push(Buffer.from('one\r\ntw'));
    reader.push(Buffer.from('o\r\n'));
    expect(out).toEqual(['one', 'two']);
  });

  it('normalizeStats computes deltas and sums network/blkio', () => {
    const base = {
      read: { MtimeNano: 1000 },
      cpu_stats: { cpu_usage: { total_usage: 1000 }, system_cpu_usage: 2000, online_cpus: 4 },
      memory_stats: { usage: 10 * 1024 * 1024, limit: 100 * 1024 * 1024 },
      networks: { eth0: { rx_bytes: 500, tx_bytes: 300 }, eth1: { rx_bytes: 100, tx_bytes: 50 } },
      blkio_stats: {
        io_service_bytes_recursive: [
          { op: 'Read', value: 100 },
          { op: 'Write', value: 40 },
          { op: 'Read', value: 60 }
        ]
      }
    };
    const next = JSON.parse(JSON.stringify(base));
    next.read.MtimeNano = 2000;
    next.cpu_stats.cpu_usage.total_usage = 3000;
    next.cpu_stats.system_cpu_usage = 5000;
    next.memory_stats.usage = 20 * 1024 * 1024;
    next.networks.eth0.rx_bytes = 900;

    let norm;
    norm = normalizeStats(base, null, 0);
    expect(norm.cpuPct).toBe(0);
    expect(norm.netIn).toBe(600);
    expect(norm.netOut).toBe(350);
    expect(norm.blkRead).toBe(160);
    expect(norm.blkWrite).toBe(40);
    expect(norm.memPct).toBeCloseTo(10);

    norm = normalizeStats(next, base, base.read.MtimeNano);
    // cpuDelta=2000, sysDelta=3000, online=4 -> (2/3)*4*100 = 266.67
    expect(norm.cpuPct).toBeGreaterThan(260);
    expect(norm.cpuPct).toBeLessThan(270);
    expect(norm.cpuCores).toBe(4);
    expect(norm.memUsage).toBe(20 * 1024 * 1024);
    expect(norm.netIn).toBe(1000);
  });

  it('normalizeStats reads cgroup v2 samples like docker stats does', () => {
    const norm = normalizeStats(
      {
        read: '2026-12-11T14:00:00.5Z',
        memory_stats: { usage: 300, limit: 1000, stats: { inactive_file: 100 } },
        blkio_stats: {
          io_service_bytes_recursive: [
            { op: 'read', value: 7 },
            { op: 'write', value: 5 }
          ]
        }
      },
      null,
      0
    );
    expect(norm.time).toBe(Date.parse('2026-12-11T14:00:00.5Z'));
    expect(norm.memUsage).toBe(200);
    expect(norm.memPct).toBe(20);
    expect(norm.blkRead).toBe(7);
    expect(norm.blkWrite).toBe(5);
  });
});

describe('deploy output lines', async () => {
  const { lineSplitter, isTransientPullLine } = await import('../../src/compose/jobs');

  it('joins lines split across chunks', () => {
    const out: string[] = [];
    const s = lineSplitter((l) => out.push(l));
    s.push(' db Pul');
    s.push('led\n web Pulling\r\n tail');
    s.flush();
    expect(out).toEqual([' db Pulled', ' web Pulling', ' tail']);
  });

  it('marks repeated layer progress as transient, keeps final states and errors', () => {
    expect(isTransientPullLine(' c795bf66a383 Downloading [====>   ]  70.25MB/112.6MB')).toBe(true);
    expect(isTransientPullLine(' 0906baaf687a Extracting [=>  ]  1MB/13MB')).toBe(true);
    expect(isTransientPullLine(' c795bf66a383 Pull complete ')).toBe(false);
    expect(isTransientPullLine(' db Error error from registry')).toBe(false);
  });
});
