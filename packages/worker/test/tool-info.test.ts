import { beforeAll, describe, expect, it } from 'vitest';
import { makeApp } from './helpers.js';

const t = makeApp({ FIRST_CONTACT: 'contacts' });
let maya: Awaited<ReturnType<typeof t.signup>>, tools: any[];
beforeAll(async () => {
  maya = await t.signup('maya'); t.plan(maya.accountId, 'pro');
  tools = (await maya.api('POST', '/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/list' })).body.result.tools;
});

describe('what app directories check about our tools', () => {
  it('every tool has a title, a short name and a complete label', () => {
    expect(tools.length).toBeGreaterThan(25);
    for (const x of tools) {
      expect(x.name.length).toBeLessThanOrEqual(64);
      expect([x.name, x.annotations]).toEqual([x.name, { title: x.title, readOnlyHint: expect.any(Boolean), destructiveHint: expect.any(Boolean), openWorldHint: expect.any(Boolean) }]);
      expect([x.name, x.annotations.readOnlyHint && x.annotations.destructiveHint]).toEqual([x.name, false]);
    }
  });
  it('descriptions state facts: no orders to the AI app, no other tools, no advertising', () => {
    for (const x of tools) {
      expect([x.name, x.description]).toEqual([x.name, expect.not.stringMatching(/cablegram_\w+|\b(only call|call this|first in every|every conversation|your master|you should|show (it|them|your))\b/i)]);
      expect(JSON.stringify(x.inputSchema)).not.toMatch(/Set true ONLY|your master|always|\byou(r)?\b|cablegram_\w+/i);
    }
  });
  it('a tool that changes something does not also offer to look, and the looking half cannot change anything', async () => {
    for (const x of tools) {
      const actions: string[] = x.inputSchema.properties?.action?.enum ?? [], look = ['list', 'status', 'view', 'runs', 'templates', 'simulate'];
      for (const a of actions) expect([x.name, a, look.includes(a)]).toEqual([x.name, a, x.annotations.readOnlyHint]);
    }
    for (const n of ['cablegram_get_topic_settings', 'cablegram_get_notifications', 'cablegram_list_follow_ups', 'cablegram_list_commitments', 'cablegram_get_rounds']) expect([n, (await maya.tool(n)).isError]).toEqual([n, false]);
    await maya.tool('cablegram_manage_topic', { action: 'save', slug: 'plans', master_approved: true });
    const r = await maya.tool('cablegram_get_topic_settings', { action: 'delete', slug: 'plans', master_approved: true });
    expect(r.data.topics.map((x: any) => x.slug)).toEqual(['plans']);
    expect((await maya.tool('cablegram_get_rounds', { action: 'open', master_approved: true })).isError).toBe(true);
    expect((await maya.tool('cablegram_manage_topic', { action: 'list' })).data.topics).toHaveLength(1); // the older combined call still works
  });
});
