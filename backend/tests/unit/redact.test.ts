import { describe, it, expect } from 'vitest';
import { redactValue, redactHeaders, redactDeep, scrubSecretsInText, redactDbUrl } from '../../src/lib/redact';

describe('redaction helpers', () => {
  it('redacts known secret keys', () => {
    expect(redactValue('authorization', 'Bearer abc')).toBe('[REDACTED]');
    expect(redactValue('x-stack-token', 'tok')).toBe('[REDACTED]');
    expect(redactValue('Authorization', 'x')).toBe('[REDACTED]');
    expect(redactValue('pagesize', 50)).toBe(50);
  });

  it('redacts headers and nested objects', () => {
    expect(redactHeaders({ authorization: 'v', ok: 'fine' })).toEqual({ authorization: '[REDACTED]', ok: 'fine' });
    expect(redactHeaders({ 'x-stack-token': 't' })).toEqual({ 'x-stack-token': '[REDACTED]' });
    expect(redactDeep({ a: { password: 'p', keep: 1 }, b: [{ token: 't' }] })).toEqual({
      a: { password: '[REDACTED]', keep: 1 },
      b: [{ token: '[REDACTED]' }]
    });
  });

  it('scrubs secrets from streamed text', () => {
    expect(scrubSecretsInText('PASSWORD=supersecret123')).toBe('PASSWORD=[REDACTED]');
    expect(scrubSecretsInText('TOKEN="ab12cd" value')).toBe('TOKEN=[REDACTED] value');
    expect(scrubSecretsInText('Bearer eyJhbGciOiJIUzI1NiJ9 rest')).toBe('Bearer [REDACTED] rest');
    expect(scrubSecretsInText('just a normal line')).toBe('just a normal line');
  });

  it('redacts database urls', () => {
    expect(redactDbUrl('postgres://u:secret@host/db')).toContain('u:%5BREDACTED%5D@host');
    expect(redactDbUrl('not-a-url')).toBe('not-a-url');
  });
});
