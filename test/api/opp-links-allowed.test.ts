// Opportunity payment links: live Easebuzz anywhere; the Easebuzz test checkout only on development/UAT, never production.
import { describe, it, expect } from 'vitest';
import { oppLinksAllowed } from '../../src/domain/workflows';

describe('oppLinksAllowed', () => {
  it('allows live Easebuzz in production', () => {
    expect(oppLinksAllowed({ EASEBUZZ_ENV: 'prod', APP_ENV: 'production' } as any)).toBe(true);
  });
  it('allows the Easebuzz test checkout on development and staging copies', () => {
    expect(oppLinksAllowed({ EASEBUZZ_ENV: 'test', APP_ENV: 'development' } as any)).toBe(true);
    expect(oppLinksAllowed({ EASEBUZZ_ENV: 'test', APP_ENV: 'staging' } as any)).toBe(true);
  });
  it('blocks the Easebuzz test checkout in production', () => {
    expect(oppLinksAllowed({ EASEBUZZ_ENV: 'test', APP_ENV: 'production' } as any)).toBe(false);
  });
});
