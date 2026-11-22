// A guest's identity, so sharing a list doesn't require an account.
//
// The key is 128 bits of randomness generated once per install and kept in the
// same durable storage lists use (localStorage mirrored into Capacitor
// Preferences). The server never sees an account for a guest — it hashes this
// key into a member id — which makes the key a bearer secret: anyone holding
// it is this guest. That's the trade-off guests accept: lose the device and
// the shared list goes with it, and there's no access from a second device
// until they sign up (at which point claimDevice hands the lists over).
import { loadState, saveState } from './storage';

const KEY_STATE = 'deviceKey';
const NAME_STATE = 'guestName';

const randomKey = () => {
  const bytes = new Uint8Array(16);
  if (typeof crypto !== 'undefined' && crypto.getRandomValues) {
    crypto.getRandomValues(bytes);
  } else {
    // No Web Crypto (very old WebView): weaker, but still unguessable enough
    // to not collide, and sharing is the only thing it gates.
    for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  }
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
};

// Generated lazily: a guest who never shares never gets one, and so never
// identifies themselves to the server at all.
export const getDeviceKey = () => {
  const existing = loadState(KEY_STATE, null);
  if (typeof existing === 'string' && /^[0-9a-f]{32}$/.test(existing)) return existing;
  const key = randomKey();
  saveState(KEY_STATE, key);
  return key;
};

export const hasDeviceKey = () => typeof loadState(KEY_STATE, null) === 'string';

// What other members of a shared list see next to a guest's items.
export const getGuestName = () => loadState(NAME_STATE, '') || '';
export const setGuestName = (name) => saveState(NAME_STATE, (name || '').trim().slice(0, 24));

// The credential list-sync calls take: a Cognito access token for a signed-in
// user, or this device's guest key. `null` when there's nothing to send.
export const guestCredential = () => ({ deviceKey: getDeviceKey(), deviceName: getGuestName() || 'Guest' });
