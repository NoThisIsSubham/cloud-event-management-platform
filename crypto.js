/**
 * Web Crypto TOTP-style rotating QR helpers (browser + Node WebCrypto compatible).
 */

function hexToBytes(hex) {
  if (typeof hex !== 'string' || !/^[0-9a-fA-F]+$/.test(hex) || hex.length % 2 !== 0) {
    throw new Error('Invalid hex seed');
  }
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

function bytesToHex(bytes) {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

export function generatePassSeed() {
  const buf = new Uint8Array(32);
  globalThis.crypto.getRandomValues(buf);
  return bytesToHex(buf);
}

export function getTimeWindow(unixSeconds, stepSeconds = 30) {
  return Math.floor(unixSeconds / stepSeconds);
}

export function getSecondsRemainingInWindow(nowMs = Date.now(), stepSeconds = 30) {
  const elapsedInWindow = (nowMs / 1000) % stepSeconds;
  const remaining = stepSeconds - elapsedInWindow;
  return Math.max(0, remaining);
}

export async function computeTotpTokenForWindow(passSeedHex, windowIndex) {
  const keyBytes = hexToBytes(passSeedHex);
  const subtle = globalThis.crypto.subtle;
  const key = await subtle.importKey(
    'raw',
    keyBytes,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const msg = new TextEncoder().encode(String(windowIndex));
  const sig = await subtle.sign('HMAC', key, msg);
  return bytesToHex(new Uint8Array(sig)).slice(0, 8);
}

export async function computeTotpToken(passSeedHex, unixSeconds = Math.floor(Date.now() / 1000), stepSeconds = 30) {
  const win = getTimeWindow(unixSeconds, stepSeconds);
  return computeTotpTokenForWindow(passSeedHex, win);
}

/**
 * Verifies a QR token against the current 30s window and +/- 1 adjacent windows
 * for clock-skew tolerance (~60-90s validity).
 */
export async function verifyTotpToken(passSeedHex, token, unixSeconds = Math.floor(Date.now() / 1000), stepSeconds = 30) {
  if (typeof token !== 'string' || !/^[0-9a-f]{8}$/i.test(token)) {
    return { valid: false, offset: null };
  }
  const normalizedToken = token.toLowerCase();
  const baseWin = getTimeWindow(unixSeconds, stepSeconds);

  for (const offset of [0, -1, 1]) {
    const expected = await computeTotpTokenForWindow(passSeedHex, baseWin + offset);
    if (expected === normalizedToken) {
      return { valid: true, offset };
    }
  }
  return { valid: false, offset: null };
}

export function formatEventQrPayload(eventId, uid, token) {
  if (!eventId || !/^[a-zA-Z0-9_-]{1,128}$/.test(eventId)) {
    throw new Error('Valid eventId is required for EVT2 QR payload');
  }
  return `EVT2.${eventId}.${uid}.${token}`;
}

/**
 * Parses EVT2.{eventId}.{uid}.{token}.
 * Returns { version: 2, eventId, uid, token } or null if malformed.
 */
export function parseEventQrPayload(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  const parts = trimmed.split('.');

  if (parts.length !== 4 || parts[0] !== 'EVT2') return null;
  const [, eventId, uid, token] = parts;
  if (!eventId || !/^[a-zA-Z0-9_-]{1,128}$/.test(eventId)) return null;
  if (!uid || /\s/.test(uid) || uid.length > 128) return null;
  if (!/^[0-9a-f]{8}$/i.test(token)) return null;

  return {
    version: 2,
    eventId,
    uid,
    token: token.toLowerCase()
  };
}

/**
 * Validates that a parsed EVT2 QR payload belongs to the active scanner event.
 */
export function isQrAuthorizedForEvent(parsed, targetEventId) {
  if (!parsed || !targetEventId) return false;
  return parsed.version === 2 && parsed.eventId === targetEventId;
}
