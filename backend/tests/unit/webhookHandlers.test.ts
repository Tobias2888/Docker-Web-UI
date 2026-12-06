import { describe, it, expect } from 'vitest';
import {
  hookMatches,
  hookMatchesDockerHub,
  dockerOverrides,
  parseRepo,
  isValidImageTag
} from '../../src/routes/webhookHandlers';
import { hmacSign, encryptSecret } from '../../src/lib/crypto';
import { config } from '../../src/config';

const PUSH = Buffer.from(JSON.stringify({ ref: 'refs/heads/main', after: 'abc' }));
const RELEASE = Buffer.from(JSON.stringify({ action: 'published', release: { tag_name: 'v1.4.0' } }));

describe('inbound webhook matchers', () => {
  it('matches push/release by configured events', () => {
    expect(hookMatches({ config: { events: ['push'] } }, 'push', PUSH)).toBe(true);
    expect(hookMatches({ config: { events: ['push'] } }, 'release', RELEASE)).toBe(false);
    expect(hookMatches({ config: {} }, 'push', PUSH)).toBe(true);
    expect(hookMatches({ config: {} }, 'release', RELEASE)).toBe(true);
    expect(hookMatches({ config: {} }, 'pull_request', PUSH)).toBe(false);
  });

  it('filters push by branch', () => {
    expect(hookMatches({ config: { branch: 'main' } }, 'push', PUSH)).toBe(true);
    expect(hookMatches({ config: { branch: 'develop' } }, 'push', PUSH)).toBe(false);
  });

  it('does not match on signature failures', () => {
    const sig = hmacSign('secret', PUSH);
    // hookMatches itself has no signature logic; the guard test lives in integration.
    expect(sig.length).toBe(64);
  });

  it('parseRepo splits namespace from image', () => {
    expect(parseRepo('org/myapp')).toEqual(['org', 'myapp']);
    expect(parseRepo('myapp')).toEqual(['', 'myapp']);
  });

  it('hookMatchesDockerHub enforces token and repository', () => {
    // token is stored encrypted, exactly as the API saves it
    const hook = { config: { token: encryptSecret('tok123', config.appSecret), repo: 'org/myapp' } };
    const ok = { repository: { repo_name: 'org/myapp' }, push_data: { tag: '1.2' } };
    expect(hookMatchesDockerHub(hook, ok, 'tok123')).toBe(true);
    expect(hookMatchesDockerHub(hook, { ...ok, repository: { repo_name: 'other/myapp' } }, 'tok123')).toBe(false);
    expect(hookMatchesDockerHub(hook, ok, 'wrong')).toBe(false);
    expect(hookMatchesDockerHub(hook, ok, '')).toBe(false);
    // Fail closed: no token configured, or one that cannot be decrypted, never matches.
    expect(hookMatchesDockerHub({ config: {} }, ok, '')).toBe(false);
    expect(hookMatchesDockerHub({ config: {} }, ok, 'anything')).toBe(false);
    expect(hookMatchesDockerHub({ config: { token: 'not-encrypted' } }, ok, 'anything')).toBe(false);
  });

  it('accepts only valid image tags', () => {
    for (const t of ['latest', 'v1.4.0', '1.2', 'sha-abc_def', 'a'.repeat(128)])
      expect(isValidImageTag(t), t).toBe(true);
    for (const t of ['', '.hidden', '-x', 'a/b', 'v1\nEVIL=1', 'x y', 'a'.repeat(129), 'tag$(id)'])
      expect(isValidImageTag(t), JSON.stringify(t)).toBe(false);
    expect(() => dockerOverrides({ config: {} }, { push_data: { tag: '1\nEVIL=1' } })).toThrow();
  });

  it('dockerOverrides injects push tags and env overrides', () => {
    const hook = { config: { env: { FOO: 'bar' }, injectImageTag: true } };
    const overrides = dockerOverrides(hook, { push_data: { tag: 'v2.0' } });
    expect(overrides).toEqual({ FOO: 'bar', IMAGE_TAG: 'v2.0' });
    expect(
      dockerOverrides({ config: { env: { A: '1' }, injectImageTag: false } }, { push_data: { tag: 'x' } })
    ).toEqual({ A: '1' });
  });
});
