import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { publicHostsOnly } from '../node/host-check.js';
import { fetchPublic, setHostCheck } from '../src/notify.js';

/** Self-hosting: a harmless looking name may point into the network the server stands in. */
const answers = (...a: string[]) => publicHostsOnly(async () => a.map((address) => ({ address, family: address.includes(':') ? 6 : 4 })));
afterEach(() => { setHostCheck(async () => {}); vi.unstubAllGlobals(); });
describe('webhook addresses on a self-hosted server', () => {
  it('N1 a name with a private address is refused, also when only one of several is private', async () => {
    for (const ip of ['127.0.0.1', '10.1.2.3', '172.20.0.5', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', 'fd00::1', 'fe80::1', '::ffff:10.0.0.1']) await expect(answers('93.184.216.34', ip)('x.example.com'), ip).rejects.toThrow(/private network/);
    for (const ip of ['93.184.216.34', '172.32.0.1', '2606:2800:220:1::1']) await expect(answers(ip)('x.example.com'), ip).resolves.toBeUndefined();
  });
  it('N2 nothing is sent to such a name', async () => {
    const sent = vi.fn(async () => new Response('')); vi.stubGlobal('fetch', sent); setHostCheck(answers('127.0.0.1'));
    await fetchPublic('https://inside.example.com/x', { method: 'POST' }).catch(() => null); expect(sent).not.toHaveBeenCalled();
    setHostCheck(answers('93.184.216.34')); await fetchPublic('https://outside.example.com/x', { method: 'POST' }); expect(sent).toHaveBeenCalledTimes(1);
  });
});
