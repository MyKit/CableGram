import { readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import { canonicalContent } from '@cablegram/protocol';

/** Messages whose hashes every client must reproduce. Regenerate with UPDATE_VECTORS=1 only when the protocol version changes. */
const file = new URL('../../../conformance/vectors.json', import.meta.url);
const base = { thread_id: 't1', seq: 1, sender: 'ann', intent: 'info', body: 'hello', items: [], answers: [], deadline: null, in_reply_to: null, metadata: {} };
const CASES: [string, object][] = [
  ['plain', {}],
  ['unicode and control characters', { body: '₹500 😀 é \u2028 "quoted" \\ \n\t\b\f\r\u0001\u007f' }],
  ['lone surrogate', { body: 'x\ud800y' }],
  ['nested keys are sorted', { items: [{ text: 'b?', id: 'q1' }], metadata: { b: { z: 1, a: 2 }, a: [{ d: 1, c: null }] } }],
  ['keys that look like numbers', { metadata: { 'b': 1, '10': 1, '9': 1, '01': 1, '-1': 1, '4294967295': 1, '4294967294': 1 } }],
  ['key order is by UTF-16 unit', { metadata: { '\uffff': 1, '😀': 2, 'é': 3, Z: 4, a: 5 } }],
  ['numbers', { metadata: { n: [0, -0, 1.0, 1.5, -2.25, 100, 1e20, 1e21, 1.5e21, 123456789012345680000, 1e16, 0.1, 0.000001, 1e-7, 1.234e-9, 5e-324, 1.7976931348623157e308, 9007199254740993, 0.30000000000000004] } }],
  ['reply with a deadline', { seq: 2, intent: 'answer', deadline: '2027-01-01T00:00:00.000Z', in_reply_to: '41', answers: [{ item_id: 'q1', status: 'answered', text: 'yes' }], metadata: { t: true, f: false, n: null } }],
];
it('matches the published hash vectors', () => {
  const made = CASES.map(([name, o]) => {
    const message = JSON.parse(JSON.stringify({ ...base, ...o })), prev_hash = message.seq === 1 ? 'GENESIS' : 'a'.repeat(64), canonical = canonicalContent(message);
    return { name, prev_hash, message, canonical, hash: createHash('sha256').update(`${prev_hash}|${canonical}`).digest('hex') };
  });
  if (process.env.UPDATE_VECTORS) writeFileSync(file, JSON.stringify(made, null, 1) + '\n');
  expect(made).toEqual(JSON.parse(readFileSync(file, 'utf8')));
});
