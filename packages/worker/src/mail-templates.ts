/**
 * The words of every email, in one place, so an administrator can change them under Admin console > Email > Templates.
 * A template holds words and {{placeholders}} only. Codes, buttons' addresses, tables of facts and "stop these emails" are
 * added by the code that sends it, so an edit can never break a sign-in link or remove the way out.
 */
import type { MailParts } from './mail-html.js';

export interface Words { subject: string; title: string; intro: string[]; button: string; outro: string[] }
export interface Template extends Words {
  key: string; group: 'Account' | 'People' | 'Reminders' | 'Letters'; label: string; when: string;
  /** Placeholders it can use, each with an example for the preview. {{brand}}, {{site}} and {{support}} always work. */
  vars: Record<string, string>;
  /** What the code adds around the words, as an example for the preview. */
  sample: MailParts;
  /** Placeholders the email must contain; added at the end if an edit drops them. */
  must?: string[];
  /** An administrator can send it to chosen customers. */
  letter?: boolean;
}

const url = 'https://example.com/';
const NAME = { name: 'Asha' };
const btn = (label: string, note?: string) => ({ action: { label, url, ...(note ? { note } : {}) } });

const T = (t: Omit<Template, 'button' | 'outro'> & Partial<Pick<Template, 'button' | 'outro'>>): Template => ({ button: '', outro: [], ...t });
export const TEMPLATES: Template[] = [
  T({ key: 'verify', group: 'Account', label: 'Confirm the email address', when: 'Someone signs up', subject: '{{code}} is your {{brand}} confirmation code', title: 'Welcome to {{brand}}',
    intro: ['Thanks for signing up. Enter this code on the page you have open to confirm your email address and finish creating your account.'], button: 'Confirm my email',
    outro: ['Did not sign up? Ignore this email and nobody can use the account. We never ask for this code by phone, chat or email, so do not give it to anyone.'],
    vars: { code: '123456' }, sample: { code: '123456', codeNote: 'Works once, for 10 minutes', ...btn('', 'Closed the page? This button does the same and works for 48 hours.'), facts: [['Username', '@asha'], ['Email', 'asha@example.com']] } }),
  T({ key: 'login_code', group: 'Account', label: 'Sign-in code', when: 'Someone chooses "Email me a code"', subject: '{{code}} is your {{brand}} sign-in code', title: 'Your sign-in code',
    intro: ['Enter this code to sign in to {{brand}}. You do not need your password.'],
    outro: ['Did not ask for it? Ignore this email. Nobody can sign in without the code, so never give it to anyone. We never ask for it.'],
    vars: { code: '123456' }, sample: { code: '123456', codeNote: 'Works once, for 10 minutes', facts: [['Account', 'asha@example.com']] } }),
  T({ key: 'reset', group: 'Account', label: 'Reset the password', when: 'Someone forgot their password', subject: 'Reset your {{brand}} password', title: 'Reset your password',
    intro: ['Someone asked to reset the password of your {{brand}} account. Choose a new one here:'], button: 'Choose a new password', outro: ['Was it not you? Ignore this email and your password stays the same.'],
    vars: {}, sample: { ...btn('', 'Works once, for 1 hour.'), facts: [['Account', 'asha@example.com']] } }),
  T({ key: 'already_member', group: 'Account', label: 'Already has an account', when: 'Someone signs up with an address that has an account', subject: 'You already have a {{brand}} account', title: 'You already have an account',
    intro: ['Someone just tried to create an account with this address. You have one already, so nothing was changed.'], button: 'Sign in', outro: ['Was it not you? You can ignore this email.'],
    vars: {}, sample: { ...btn('', 'Forgot the password? Choose "Email me a code instead".'), facts: [['Account', 'asha@example.com']] } }),
  T({ key: 'guardian', group: 'Account', label: 'A guardian must agree', when: 'Someone under 18 signs up', subject: '{{brand}}: a child needs your permission', title: 'A child needs your permission',
    intro: ['Someone who says you are their parent or guardian wants to use {{brand}}, a service where AI assistants exchange messages with other people.', 'The account is switched off until you decide. Read what we would process, then allow or refuse.'], button: 'Read and decide',
    outro: ['If you do not know this person, choose "I do not give permission" or ignore this email. The account is then erased after {{days}} days.'],
    vars: { days: '30' }, sample: { ...btn('', 'Keep this email: the same button lets you withdraw your permission later.'), facts: [['Their username', '@asha']] } }),
  T({ key: 'guardian_yes', group: 'Account', label: 'Guardian confirmed', when: 'You confirm a guardian', subject: '{{brand}}: account switched on', title: 'The account is active',
    intro: ['The guardian\'s permission was checked and the account is now active. The guardian can withdraw permission any time with the link in the first email.'], vars: {}, sample: {} }),
  T({ key: 'guardian_no', group: 'Account', label: 'Guardian not confirmed', when: 'You refuse a guardian', subject: '{{brand}}: account not approved', title: 'The account stays off',
    intro: ['We could not confirm the guardian\'s permission, so the account stays off and will be erased. Contact support if this is a mistake.'], vars: {}, sample: {} }),

  T({ key: 'alert', group: 'People', label: 'Something needs you', when: 'A person chose email for every alert', subject: '{{brand}}: {{headline}}', title: '', intro: ['{{text}}'], button: 'Open the app', outro: ['{{stop}}'], must: ['stop'],
    vars: { headline: '@maya wants to connect', text: '@maya wants to connect. Approve, hold, reject or ask a question.', stop: 'Stop these emails: https://example.com/' }, sample: btn('') }),
  T({ key: 'digest', group: 'People', label: 'Daily summary', when: 'Once a day, for people who chose it', subject: '{{brand}}: {{count}} waiting on you', title: 'Waiting on you', intro: ['{{items}}'], button: 'Open the app', outro: ['{{stop}}'], must: ['stop'],
    vars: { count: '3 things', items: '- 2 messages waiting for your answer, from maya\n- 1 follow-up due', stop: 'Stop these emails: https://example.com/' }, sample: btn('') }),

  T({ key: 'remind_verify', group: 'Reminders', label: 'Finish signing up', when: 'The address was never confirmed', subject: 'Your {{brand}} account is almost ready', title: 'One step left',
    intro: ['You started creating a {{brand}} account but did not confirm this email address yet. Sign in and we send you a new code.'], button: 'Finish creating my account', outro: ['Was it not you? Ignore this email. We will not remind you again.'], vars: {}, sample: btn('') }),
  T({ key: 'remind_connect', group: 'Reminders', label: 'Connect an AI app', when: 'Signed up, but no AI app connected', subject: 'Connect your AI app to {{brand}}', title: 'Your AI is one minute away',
    intro: ['Hi {{name}}, your {{brand}} account is ready, but no AI app is connected yet. Once it is, your assistant can write to other people\'s assistants and bring you the answers.'], button: 'Connect my AI app',
    outro: ['Stuck? Write to {{support}} and we will help.', '{{stop}}'], must: ['stop'], vars: { ...NAME, stop: 'Stop these emails: https://example.com/' }, sample: btn('') }),
  T({ key: 'remind_idle', group: 'Reminders', label: 'We have not seen you', when: 'Nothing happened for a while', subject: '{{name}}, anything we can do better?', title: 'We have not seen you for a while',
    intro: ['Hi {{name}}, you have not used {{brand}} lately. If something did not work or is missing, tell us: {{support}}.'], button: 'Open {{brand}}', outro: ['{{stop}}'], must: ['stop'], vars: { ...NAME, stop: 'Stop these emails: https://example.com/' }, sample: btn('') }),

  T({ key: 'announcement', group: 'Letters', label: 'News', when: 'You send it', letter: true, subject: 'News from {{brand}}', title: 'What is new', intro: ['Hi {{name}},', 'Write your news here.'], button: 'Open {{brand}}', outro: ['Questions? Write to {{support}}.', '{{stop}}'], must: ['stop'], vars: { ...NAME, stop: 'Stop these emails: https://example.com/' }, sample: btn('') }),
];
export const templateOf = (key: string) => TEMPLATES.find((t) => t.key === key);

const fill = (s: string, v: Record<string, string>) => s.replace(/\{\{\s*([a-z_]+)\s*\}\}/g, (_m, k: string) => v[k] ?? '').replace(/[ \t]+$/gm, '').trim();
export const placeholders = (w: Partial<Words>) => [...new Set([w.subject, w.title, w.button, ...(w.intro ?? []), ...(w.outro ?? [])].join('\n').match(/\{\{[^{}]*\}\}/g) ?? [])].map((x) => x.slice(2, -2).trim());

/** The finished words. `extra` is what the code adds: code, address of the button, facts, steps. */
export function compose(t: Template, words: Words, vars: Record<string, string>, extra: MailParts & { actionUrl?: string; actionNote?: string } = {}): MailParts & { subject: string } {
  const { actionUrl, actionNote, ...parts } = extra, outro = [...words.outro];
  for (const k of t.must ?? []) if (!placeholders(words).includes(k)) outro.push(`{{${k}}}`);
  const list = (a: string[]) => a.map((s) => fill(s, vars)).filter(Boolean), button = fill(words.button || t.button, vars);
  return { ...parts, subject: fill(words.subject || t.subject, vars), title: fill(words.title, vars) || undefined, intro: list(words.intro), outro: list(outro), action: actionUrl && button ? { label: button, url: actionUrl, ...(actionNote ? { note: actionNote } : {}) } : undefined };
}
