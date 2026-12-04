import { describe, expect, it } from 'vitest';
import { escapeLiterals, firstFileInTar, quoteEnv } from '../../src/compose/importer';

function tarOf(name: string, content: string, type = '0'): Buffer {
  const header = Buffer.alloc(512);
  header.write(name, 0, 'utf8');
  header.write(Buffer.byteLength(content).toString(8).padStart(11, '0') + '\0', 124, 'ascii');
  header.write(type, 156, 'ascii');
  const body = Buffer.alloc(Math.ceil(Buffer.byteLength(content) / 512) * 512);
  body.write(content, 0, 'utf8');
  return Buffer.concat([header, body]);
}

describe('firstFileInTar', () => {
  it('returns the first regular file, skipping directories', () => {
    const tar = Buffer.concat([
      tarOf('1/', '', '5'),
      tarOf('1/docker-compose.yml', 'services: {}\n'),
      Buffer.alloc(1024)
    ]);
    expect(firstFileInTar(tar)).toBe('services: {}\n');
  });

  it('returns null for an empty archive', () => {
    expect(firstFileInTar(Buffer.alloc(1024))).toBeNull();
  });
});

describe('quoteEnv', () => {
  it('leaves plain values alone and quotes the rest so compose reads them literally', () => {
    expect(quoteEnv('abc-1.2:3')).toBe('abc-1.2:3');
    expect(quoteEnv('hello world')).toBe("'hello world'");
    expect(quoteEnv('pa$$word')).toBe("'pa$$word'");
    expect(quoteEnv(`it's $HOME`)).toBe(`"it's $$HOME"`);
    expect(quoteEnv('')).toBe('');
  });
});

describe('escapeLiterals', () => {
  it('doubles $ everywhere except in the environment references', () => {
    const out = escapeLiterals({
      environment: { DB: '${DB}' },
      healthcheck: { test: ['CMD-SHELL', 'pg_isready -U "$POSTGRES_USER"'] },
      command: 'echo $HOME'
    });
    expect(out).toEqual({
      environment: { DB: '${DB}' },
      healthcheck: { test: ['CMD-SHELL', 'pg_isready -U "$$POSTGRES_USER"'] },
      command: 'echo $$HOME'
    });
  });
});
