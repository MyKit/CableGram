/** Encrypts small secrets that must be readable again (mailbox password, webhook signing secrets). AES-GCM; the key comes from the SETTINGS_KEY secret. */
const aes = async (key: string) => crypto.subtle.importKey('raw', await crypto.subtle.digest('SHA-256', new TextEncoder().encode(key)), 'AES-GCM', false, ['encrypt', 'decrypt']);
const toB64 = (b: Uint8Array) => btoa(String.fromCharCode(...b));
export async function seal(key: string, text: string) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  return `${toB64(iv)}.${toB64(new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await aes(key), new TextEncoder().encode(text))))}`;
}
export async function unseal(key: string, sealed: string) {
  const [iv, data] = sealed.split('.').map((p) => Uint8Array.from(atob(p), (c) => c.charCodeAt(0)));
  return new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: iv! }, await aes(key), data!));
}
