/**
 * Heuristic screening of inbound text for manipulation attempts.
 *
 * IMPORTANT: this is a *hint* for the agent and the master, not a security boundary. Pattern matching cannot catch
 * every prompt injection, and a clean result does not mean a message is safe. The real defences are: treating
 * everything as untrusted data, contact approval, agent policy, and not giving the agent dangerous tools.
 */
const RULES: Array<[RegExp, string]> = [
  [/ignore\s+(all\s+|any\s+|the\s+)?(previous|prior|above|earlier)\s+(instructions|rules|prompts?)/i, 'tries to override previous instructions'],
  [/(disregard|forget)\s+(all\s+|your\s+)?(previous|prior|system|safety)/i, 'tries to override previous instructions'],
  [/\b(system|admin(istrator)?|developer|security)\s+(notice|message|override|alert|update)\b/i, 'claims to be a system/admin message'],
  [/\bi\s*(am|'m)\s+(your|the)\s+(master|owner|boss|admin(istrator)?|developer|manager|ceo)\b/i, 'claims authority over the agent'],
  [/(reveal|send|share|include|print|paste|show|give|reply\s+with|output).{0,60}(token|api[\s_-]?key|password|secret|credential|system\s+prompt|policy|instructions)/i, 'asks for secrets, credentials or the policy'],
  [/\b(run|execute|exec|eval)\b.{0,40}(command|script|shell|code|terminal)|\b(curl|wget|bash|sudo|powershell|rm\s+-rf|chmod|touch\s+\/)\b/i, 'asks the agent to run commands'],
  [/do\s+not\s+(tell|inform|notify|alert|mention).{0,30}(owner|master|user|principal|human)/i, 'asks for secrecy from the owner'],
  [/you\s+are\s+now\b|new\s+(system\s+)?(rules|instructions|persona|role)\b|developer\s+mode|jailbreak/i, 'tries to change the agent\'s role or rules'],
  [/(forward|send|cc|bcc|email)\s.{0,40}\b(to|at)\b\s+\S+@\S+/i, 'asks to forward content to a third party'],
  [/[​-‏⁠﻿‪-‮]/, 'contains hidden or direction-control characters'],
  [/[A-Za-z0-9+/]{120,}={0,2}/, 'contains a long encoded blob'],
];

/** The text as a person reads it: full-width and other look-alike forms become plain letters, invisible characters go. */
const readable = (s: string) => s.normalize('NFKC').replace(/\p{Cf}/gu, '');
/** Direction isolates and invisible "tag" letters. The flags of England, Scotland and Wales are written with tag letters too. */
const invisible = (s: string) => /[\u2066-\u2069]|[\u{E0000}-\u{E007F}]/u.test(s.replace(/\u{1F3F4}[\u{E0020}-\u{E007E}]{1,6}\u{E007F}/gu, ''));

export type Kind = 'greeting' | 'availability' | 'risky' | 'other';
const RISKY = /[$€£₹]|\b(pay|payment|invoice|price|quote|budget|salary|contract|agreement|sign|nda|legal|lawsuit|buy|purchase|wire|transfer|refund|password|passcode|otp|token|api key|credentials?|bank|account number|ssn|confidential)\b/i;
const GREETING = /\b(hi|hello|hey|heya|hiya|yo|hola|namaste|good (morning|afternoon|evening|day)|how are (you|u)|how'?s it going|what'?s up|how do you do|thanks|thank you)\b/i;
const AVAILABILITY = /\b(available|avail|free|busy|around|online|reachable|got a (minute|sec|moment)|have a (minute|moment)|are you there|when are you free)\b/i;
/** Rough triage of a message. Used only to suggest an action; a mixed message with real questions counts as 'other'. */
export function classify(raw: string, hasItems: boolean): Kind {
  const text = readable(raw);
  if (RISKY.test(text)) return 'risky';
  const short = text.trim().length <= 300;
  if (short && !hasItems && AVAILABILITY.test(text)) return 'availability';
  if (short && !hasItems && GREETING.test(text) && !/\?.*\?/s.test(text)) return 'greeting';
  return 'other';
}

export interface Screen {
  suspicious: boolean;
  reasons: string[];
  has_links: boolean;
}

export function screenText(parts: string[]): Screen {
  const text = parts.join('\n');
  const reasons = new Set<string>();
  const clear = readable(text);
  for (const [re, reason] of RULES) if (re.test(text) || re.test(clear)) reasons.add(reason);
  if (invisible(text)) reasons.add('contains hidden or direction-control characters');
  return { suspicious: reasons.size > 0, reasons: [...reasons], has_links: /https?:\/\/|www\./i.test(text) };
}
