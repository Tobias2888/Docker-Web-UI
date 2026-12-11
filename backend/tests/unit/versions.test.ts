import { describe, it, expect } from 'vitest';
import { isExactVersion, versionCandidates } from '../../src/updates/versions';
import { nextTagPage } from '../../src/updates/registryClient';

const TAGS = [
  'latest',
  '2',
  '2.11',
  '2.11.3',
  '2.12',
  '2.12.0',
  '2.12.1',
  '2.12.1-alpine',
  'v1.9.0',
  'github-pr-123',
  'alpine',
  '2.10.4',
  'stable-alpine'
];

describe('versionCandidates', () => {
  it('lists full versions newest first for latest', () => {
    expect(versionCandidates('latest', TAGS)).toEqual(['2.12.1', '2.12.0', '2.11.3', '2.10.4', 'v1.9.0']);
  });

  it('stays inside a major or minor tag', () => {
    expect(versionCandidates('2', TAGS)).toEqual(['2.12.1', '2.12.0', '2.11.3', '2.10.4']);
    expect(versionCandidates('2.12', TAGS)).toEqual(['2.12.1', '2.12.0']);
  });

  it('keeps the variant suffix', () => {
    expect(versionCandidates('alpine', TAGS)).toEqual(['2.12.1-alpine']);
    expect(versionCandidates('stable-alpine', TAGS)).toEqual(['2.12.1-alpine']);
  });

  it('falls back to less precise versions when there are no full ones', () => {
    expect(versionCandidates('latest', ['latest', '7', '7.2', '6.4'])).toEqual(['7.2', '6.4']);
  });

  it('finds nothing for repositories without version tags', () => {
    expect(versionCandidates('latest', ['latest', 'dev', 'main'])).toEqual([]);
  });
});

describe('isExactVersion', () => {
  it('tells exact versions from moving tags', () => {
    expect(isExactVersion('v26.0.1')).toBe(true);
    expect(isExactVersion('1.25.4-alpine')).toBe(true);
    expect(isExactVersion('1.25')).toBe(false);
    expect(isExactVersion('latest')).toBe(false);
  });
});

describe('nextTagPage', () => {
  it('reads the next page from the Link header', () => {
    expect(nextTagPage('</v2/library/nginx/tags/list?last=1.25&n=1000>; rel="next"')).toBe(
      'tags/list?last=1.25&n=1000'
    );
    expect(nextTagPage(null)).toBeNull();
  });
});
