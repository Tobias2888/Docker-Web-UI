import { describe, expect, it } from 'vitest';
import { normalizeImageRef } from '../../src/auth/scope';

describe('normalizeImageRef', () => {
  it('matches the form Docker uses in RepoTags', () => {
    expect(normalizeImageRef('nginx')).toBe('nginx:latest');
    expect(normalizeImageRef('nginx:1.25-alpine')).toBe('nginx:1.25-alpine');
    expect(normalizeImageRef('docker.io/library/postgres:17')).toBe('postgres:17');
    expect(normalizeImageRef('docker.io/grafana/grafana')).toBe('grafana/grafana:latest');
    expect(normalizeImageRef('ghcr.io/org/app')).toBe('ghcr.io/org/app:latest');
    expect(normalizeImageRef('localhost:5000/app')).toBe('localhost:5000/app:latest');
    expect(normalizeImageRef('localhost:5000/app:2')).toBe('localhost:5000/app:2');
  });

  it('ignores digests and empty references', () => {
    expect(normalizeImageRef('nginx@sha256:abc')).toBeNull();
    expect(normalizeImageRef('  ')).toBeNull();
  });
});
