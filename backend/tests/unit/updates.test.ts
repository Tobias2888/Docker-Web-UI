import { describe, it, expect } from 'vitest';
import { parseChallenge, parseImageRef } from '../../src/updates/registryClient';

describe('parseImageRef', () => {
  it('fills in Docker Hub defaults', () => {
    expect(parseImageRef('nginx')).toEqual({
      host: 'registry-1.docker.io',
      repository: 'library/nginx',
      tag: 'latest'
    });
    expect(parseImageRef('nginx:1.25-alpine')).toEqual({
      host: 'registry-1.docker.io',
      repository: 'library/nginx',
      tag: '1.25-alpine'
    });
    expect(parseImageRef('grafana/grafana:11')).toEqual({
      host: 'registry-1.docker.io',
      repository: 'grafana/grafana',
      tag: '11'
    });
    expect(parseImageRef('docker.io/library/redis:7')).toEqual({
      host: 'registry-1.docker.io',
      repository: 'library/redis',
      tag: '7'
    });
  });

  it('keeps other registries and ports', () => {
    expect(parseImageRef('ghcr.io/owner/app:v2')).toEqual({ host: 'ghcr.io', repository: 'owner/app', tag: 'v2' });
    expect(parseImageRef('localhost:5000/app')).toEqual({ host: 'localhost:5000', repository: 'app', tag: 'latest' });
    expect(parseImageRef('registry.example.com:8443/team/app:1.0')).toEqual({
      host: 'registry.example.com:8443',
      repository: 'team/app',
      tag: '1.0'
    });
  });

  it('skips references pinned to a digest', () => {
    expect(parseImageRef('nginx@sha256:abc')).toBeNull();
    expect(parseImageRef('nginx:1.25@sha256:abc')).toBeNull();
  });
});

describe('parseChallenge', () => {
  it('reads a Bearer challenge', () => {
    expect(
      parseChallenge(
        'Bearer realm="https://auth.docker.io/token",service="registry.docker.io",scope="repository:library/nginx:pull"'
      )
    ).toEqual({
      scheme: 'bearer',
      params: {
        realm: 'https://auth.docker.io/token',
        service: 'registry.docker.io',
        scope: 'repository:library/nginx:pull'
      }
    });
    expect(parseChallenge('Basic realm="Registry"').scheme).toBe('basic');
  });
});
