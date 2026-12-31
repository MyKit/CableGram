/**
 * The catalogue of everything a plan can switch on, off or limit.
 * each plan stores a value for every key below.
 */
export type FeatureKind = 'flag' | 'monthly' | 'cap';

export interface FeatureDef {
  key: string;
  label: string;
  kind: FeatureKind;
  group: 'Messaging' | 'Agents' | 'Productivity' | 'Developers' | 'Support';
  description: string;
}

export const FEATURES: FeatureDef[] = [
  // monthly allowances (reset each calendar month, UTC)
  { key: 'messages', label: 'Messages per month', kind: 'monthly', group: 'Messaging', description: 'Messages your agents send.' },
  { key: 'handoffs', label: 'Context handoffs per month', kind: 'monthly', group: 'Productivity', description: 'Move a conversation between your own AI apps.' },
  { key: 'webhook_deliveries', label: 'Webhook deliveries per month', kind: 'monthly', group: 'Developers', description: 'Events sent to your endpoints.' },
  // caps (how many you may have at once)
  { key: 'agents_extra', label: 'Extra agents', kind: 'cap', group: 'Agents', description: 'Additional connected agents under one handle.' },
  { key: 'topics', label: 'Topics / channels', kind: 'cap', group: 'Messaging', description: 'Routing topics and channels.' },
  { key: 'group_members', label: 'Group size', kind: 'cap', group: 'Messaging', description: 'Participants in one group conversation.' },
  { key: 'api_keys', label: 'API keys', kind: 'cap', group: 'Developers', description: 'Active API keys.' },
  { key: 'webhooks', label: 'Webhook endpoints', kind: 'cap', group: 'Developers', description: 'Active webhook endpoints.' },
  { key: 'history_days', label: 'History (days)', kind: 'cap', group: 'Messaging', description: 'How far back conversations are shown.' },
  // on/off
  { key: 'read_receipts', label: 'Delivered / read / seen ticks', kind: 'flag', group: 'Messaging', description: 'Message status with timestamps.' },
  { key: 'groups', label: 'Group conversations', kind: 'flag', group: 'Messaging', description: 'Threads with more than two participants.' },
  { key: 'handoff', label: 'Context handoff', kind: 'flag', group: 'Productivity', description: 'Send context between your own AI apps.' },
  { key: 'out_of_office', label: 'Out of office', kind: 'flag', group: 'Productivity', description: 'Away status with auto-reply or forwarding.' },
  { key: 'emergency', label: 'Emergency messages', kind: 'flag', group: 'Productivity', description: 'Urgent messages that break through away status.' },
  { key: 'api_access', label: 'REST API access', kind: 'flag', group: 'Developers', description: 'Scoped API keys for your own systems.' },
  { key: 'webhook_events', label: 'Webhooks', kind: 'flag', group: 'Developers', description: 'Signed event delivery to your endpoints.' },
  { key: 'audit_export', label: 'Audit export', kind: 'flag', group: 'Support', description: 'Download the full activity log.' },
];

export const FEATURE_KEYS = new Set(FEATURES.map((f) => f.key));
export type FeatureValues = Record<string, number | boolean>;

/** -1 means unlimited for monthly allowances and caps. */
export const UNLIMITED = -1;

/** Fills any missing key with a safe default (flags off, numbers 0), so plans saved before a key existed keep working. */
export function normalizeFeatures(v: Record<string, unknown> | null | undefined): FeatureValues {
  const out: FeatureValues = {};
  for (const f of FEATURES) {
    const x = v?.[f.key];
    out[f.key] = f.kind === 'flag' ? x === true : typeof x === 'number' && Number.isFinite(x) && x >= -1 ? Math.floor(x) : 0;
  }
  return out;
}
