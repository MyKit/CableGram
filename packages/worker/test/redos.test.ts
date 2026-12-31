import { it, expect } from 'vitest';
import { scrubSecrets } from '../src/handoff.js';
it('scrubber is linear on adversarial input', () => {
  const cases = ['ab_' + 'A1'.repeat(100000), ('ab_' + 'a'.repeat(39) + ' ').repeat(5000), '-----BEGIN PRIVATE KEY-----'.repeat(20000), '-----BEGIN '.repeat(50000), '-----BEGIN RSA PRIVATE KEY-----x-----END '.repeat(20000), 'password=' + 'x'.repeat(200000), 'Bearer ' + 'a'.repeat(300000), 'eyJ' + 'a'.repeat(100000) + '.'];
  for (const c of cases) { const t = Date.now(); scrubSecrets(c); expect(Date.now() - t, c.slice(0, 20)).toBeLessThan(300); }
});
