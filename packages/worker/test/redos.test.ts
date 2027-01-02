import { it, expect } from 'vitest';
import { scrubSecrets } from '../src/handoff.js';
it('scrubber is linear on adversarial input', () => {
  const cases = ['ab_' + 'A1'.repeat(100000), ('ab_' + 'a'.repeat(39) + ' ').repeat(5000), '-----BEGIN PRIVATE KEY-----'.repeat(20000), '-----BEGIN '.repeat(50000), '-----BEGIN RSA PRIVATE KEY-----x-----END '.repeat(20000), 'password=' + 'x'.repeat(200000), 'Bearer ' + 'a'.repeat(300000), 'eyJ' + 'a'.repeat(100000) + '.'];
  // The best of three: a busy computer is not a slow pattern.
  const once = (c: string) => { const t = Date.now(); scrubSecrets(c); return Date.now() - t; };
  for (const c of cases) expect(Math.min(once(c), once(c), once(c)), c.slice(0, 20)).toBeLessThan(300);
});
