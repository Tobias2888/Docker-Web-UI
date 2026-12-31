import { describe, it, expect } from 'vitest';
import { ActiveJob, type JobEvent } from '../../src/compose/jobs';
import type { Stack } from '../../src/db/repos/stacks';

const newJob = () => new ActiveJob({ id: 1, name: 'demo' } as Stack, 'up', 1);

function replayed(job: ActiveJob): JobEvent[] {
  const events: JobEvent[] = [];
  job.on((e) => events.push(e))();
  return events;
}

const lines = (events: JobEvent[]) => events.flatMap((e) => (e.type === 'log' ? [e.line] : []));

describe('deploy job replay for viewers joining later', () => {
  it('keeps every layer and the log, however often pull progress is repeated', () => {
    const job = newJob();
    job.log('stderr', ' web Pulling');
    job.log('stderr', ' aaaaaaaaaaaa Already exists 0B');
    job.log('stderr', ' bbbbbbbbbbbb Pulling fs layer 0B');
    for (let i = 1; i <= 10_000; i++) job.log('stderr', ` bbbbbbbbbbbb Downloading [=>  ]  ${i}kB/10000kB`);
    job.log('stderr', ' bbbbbbbbbbbb Download complete 0B');
    expect(lines(replayed(job))).toEqual([
      ' web Pulling',
      ' aaaaaaaaaaaa Already exists 0B',
      ' bbbbbbbbbbbb Pulling fs layer 0B',
      ' bbbbbbbbbbbb Downloading [=>  ]  10000kB/10000kB',
      ' bbbbbbbbbbbb Download complete 0B'
    ]);
  });

  it('keeps repeated ordinary lines, but only the latest container statuses', () => {
    const job = newJob();
    job.log('stdout', 'same');
    job.setStatuses([]);
    job.log('stdout', 'same');
    job.setStatuses([]);
    const events = replayed(job);
    expect(lines(events)).toEqual(['same', 'same']);
    expect(events.filter((e) => e.type === 'status')).toHaveLength(1);
  });

  it('keeps the download sizes, however long the log gets', () => {
    const job = newJob();
    const images = [{ image: 'nginx:1', services: ['web'], layers: { aaaaaaaaaaaa: 5 } }];
    job.setSizes(images);
    for (let i = 0; i < 6000; i++) job.log('stdout', `line ${i}`);
    expect(replayed(job).filter((e) => e.type === 'sizes')).toEqual([{ type: 'sizes', images }]);
  });

  it('drops the oldest lines of a very long log', () => {
    const job = newJob();
    for (let i = 0; i < 6000; i++) job.log('stdout', `line ${i}`);
    const log = lines(replayed(job));
    expect(log).toHaveLength(5000);
    expect(log[0]).toBe('line 1000');
    expect(log.at(-1)).toBe('line 5999');
  });
});
