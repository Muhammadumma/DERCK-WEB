const CANARY_PLAINTEXT = 'CIPHERTWO_CANARY_V1';
const KEK_PBKDF2_ITERATIONS = 200_000;
const AUTH_PBKDF2_ITERATIONS = 120_000;

const ALLOWED_AUDIO_MIMES = new Set([
  'audio/webm',
  'audio/mp4',
  'audio/ogg',
  'audio/mpeg',
  'audio/wav',
]);

const ALLOWED_IMAGE_MIMES = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
]);

export function bytesToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...chunk);
  }
  return btoa(binary);
}

export function base64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

export function sanitizeAudioMimeType(rawMime: string): string {
  const base = rawMime.split(';')[0]?.trim().toLowerCase() ?? '';
  if (ALLOWED_AUDIO_MIMES.has(base)) {
    return base;
  }
  return 'audio/webm';
}

export function sanitizeImageMimeType(rawMime: string): string {
  const base = rawMime.split(';')[0]?.trim().toLowerCase() ?? '';
  if (ALLOWED_IMAGE_MIMES.has(base)) {
    return base;
  }
  return 'image/jpeg';
}

export function generateRoomSecretKey(): string {
  const alphabet = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
  const random = new Uint8Array(16);
  crypto.getRandomValues(random);
  const chars = Array.from(random, (b) => alphabet[b % alphabet.length]);
  return `CTW-${chars.slice(0, 4).join('')}-${chars.slice(4, 8).join('')}-${chars.slice(8, 12).join('')}-${chars.slice(12, 16).join('')}`;
}

export function generateRandomSaltBase64(): string {
  const salt = new Uint8Array(16);
  crypto.getRandomValues(salt);
  return bytesToBase64(salt);
}

/**
 * Generates raw 256-bit random bytes for the room's master encryption key.
 * This allows users to rotate/change their password anytime without re-encrypting history.
 */
export function generateMasterKeyBytes(): Uint8Array {
  const raw = new Uint8Array(32);
  crypto.getRandomValues(raw);
  return raw;
}

export async function importNonExtractableAesKey(rawKeyBytes: Uint8Array): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    'raw',
    toArrayBuffer(rawKeyBytes),
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

export async function deriveAuthVerifier(
  secretKey: string,
  roomSaltBase64: string,
): Promise<string> {
  const normalized = secretKey.trim();
  const encoder = new TextEncoder();
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    encoder.encode(`ciphertwo:auth:${normalized}`),
    'PBKDF2',
    false,
    ['deriveBits'],
  );

  const saltBytes = base64ToBytes(roomSaltBase64);
  const bits = await crypto.subtle.deriveBits(
    {
      name: 'PBKDF2',
      salt: toArrayBuffer(saltBytes),
      iterations: AUTH_PBKDF2_ITERATIONS,
      hash: 'SHA-256',
    },
    keyMaterial,
    256,
  );

  return bytesToBase64(new Uint8Array(bits));
}

/**
 * Derives a Key-Encryption Key (KEK) from the user's password/key to wrap/unwrap
 * the room's master AES-256-GCM key locally in the browser.
 */
export async function deriveKeyEncryptionKey(
  secretKey: string,
  roomSaltBase64: string,
): Promise<CryptoKey> {
  const normalized = secretKey.trim();
  const encoder = new TextEncoder();
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    encoder.encode(`ciphertwo:kek:${normalized}`),
    'PBKDF2',
    false,
    ['deriveKey'],
  );

  const saltBytes = base64ToBytes(roomSaltBase64);
  return crypto.subtle.deriveKey(
    {
      name: 'PBKDF2',
      salt: toArrayBuffer(saltBytes),
      iterations: KEK_PBKDF2_ITERATIONS,
      hash: 'SHA-256',
    },
    keyMaterial,
    {
      name: 'AES-GCM',
      length: 256,
    },
    false,
    ['encrypt', 'decrypt'],
  );
}

export async function wrapMasterKeyBytes(
  kek: CryptoKey,
  masterKeyBytes: Uint8Array,
): Promise<{ iv: string; ciphertext: string }> {
  const iv = new Uint8Array(12);
  crypto.getRandomValues(iv);
  const encrypted = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: toArrayBuffer(iv) },
    kek,
    toArrayBuffer(masterKeyBytes),
  );
  return {
    iv: bytesToBase64(iv),
    ciphertext: bytesToBase64(new Uint8Array(encrypted)),
  };
}

export async function unwrapMasterKey(
  kek: CryptoKey,
  ivBase64: string,
  ciphertextBase64: string,
): Promise<CryptoKey> {
  const iv = base64ToBytes(ivBase64);
  const ciphertext = base64ToBytes(ciphertextBase64);
  const raw = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: toArrayBuffer(iv) },
    kek,
    toArrayBuffer(ciphertext),
  );
  return importNonExtractableAesKey(new Uint8Array(raw));
}

export async function computeMasterKeyFingerprint(
  masterKeyBytes: Uint8Array,
): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', toArrayBuffer(masterKeyBytes));
  const hex = Array.from(new Uint8Array(digest).slice(0, 8), (b) =>
    b.toString(16).padStart(2, '0').toUpperCase(),
  ).join('');
  return `${hex.slice(0, 4)} · ${hex.slice(4, 8)} · ${hex.slice(8, 12)} · ${hex.slice(12, 16)}`;
}

export async function computeKeyFingerprintFromSecret(
  secretKey: string,
  roomSaltBase64: string,
): Promise<string> {
  const normalized = secretKey.trim();
  const encoder = new TextEncoder();
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    encoder.encode(`ciphertwo:fp:${normalized}`),
    'PBKDF2',
    false,
    ['deriveBits'],
  );
  const saltBytes = base64ToBytes(roomSaltBase64);
  const bits = await crypto.subtle.deriveBits(
    {
      name: 'PBKDF2',
      salt: toArrayBuffer(saltBytes),
      iterations: 60_000,
      hash: 'SHA-256',
    },
    keyMaterial,
    128,
  );
  const digest = await crypto.subtle.digest('SHA-256', bits);
  const hex = Array.from(new Uint8Array(digest).slice(0, 8), (b) =>
    b.toString(16).padStart(2, '0').toUpperCase(),
  ).join('');
  return `${hex.slice(0, 4)} · ${hex.slice(4, 8)} · ${hex.slice(8, 12)} · ${hex.slice(12, 16)}`;
}

export async function encryptJson(
  key: CryptoKey,
  value: unknown,
): Promise<{ iv: string; ciphertext: string }> {
  const iv = new Uint8Array(12);
  crypto.getRandomValues(iv);
  const encoded = new TextEncoder().encode(JSON.stringify(value));
  const encrypted = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: toArrayBuffer(iv) },
    key,
    toArrayBuffer(encoded),
  );
  return {
    iv: bytesToBase64(iv),
    ciphertext: bytesToBase64(new Uint8Array(encrypted)),
  };
}

export async function decryptJson<T>(
  key: CryptoKey,
  ivBase64: string,
  ciphertextBase64: string,
): Promise<T> {
  const iv = base64ToBytes(ivBase64);
  const ciphertext = base64ToBytes(ciphertextBase64);
  const decrypted = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: toArrayBuffer(iv) },
    key,
    toArrayBuffer(ciphertext),
  );
  const text = new TextDecoder().decode(decrypted);
  return JSON.parse(text) as T;
}

export async function encryptCanary(key: CryptoKey): Promise<{ iv: string; ciphertext: string }> {
  return encryptJson(key, { canary: CANARY_PLAINTEXT });
}

export async function verifyCanary(
  key: CryptoKey,
  ivBase64: string,
  ciphertextBase64: string,
): Promise<boolean> {
  try {
    const parsed = await decryptJson<{ canary?: string }>(key, ivBase64, ciphertextBase64);
    return parsed?.canary === CANARY_PLAINTEXT;
  } catch {
    return false;
  }
}

export async function encryptBinaryBytes(
  key: CryptoKey,
  bytes: Uint8Array,
): Promise<{ ivBase64: string; encryptedBytes: Uint8Array }> {
  const iv = new Uint8Array(12);
  crypto.getRandomValues(iv);
  const encrypted = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: toArrayBuffer(iv) },
    key,
    toArrayBuffer(bytes),
  );
  return {
    ivBase64: bytesToBase64(iv),
    encryptedBytes: new Uint8Array(encrypted),
  };
}

export async function decryptBinaryBytes(
  key: CryptoKey,
  ivBase64: string,
  encryptedBuffer: ArrayBuffer,
): Promise<Uint8Array> {
  const iv = base64ToBytes(ivBase64);
  const decrypted = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: toArrayBuffer(iv) },
    key,
    encryptedBuffer,
  );
  return new Uint8Array(decrypted);
}

export async function encryptVoiceNote(
  key: CryptoKey,
  meta: {
    senderName: string;
    mimeType: string;
    durationMs: number;
    peaks: number[];
    replyTo?: unknown;
  },
  audioBytes: Uint8Array,
): Promise<{ iv: string; ciphertext: string }> {
  const metaBytes = new TextEncoder().encode(
    JSON.stringify({
      senderName: meta.senderName,
      mimeType: sanitizeAudioMimeType(meta.mimeType),
      durationMs: meta.durationMs,
      peaks: meta.peaks,
      replyTo: meta.replyTo,
    }),
  );
  const combined = new Uint8Array(4 + metaBytes.length + audioBytes.length);
  const view = new DataView(combined.buffer);
  view.setUint32(0, metaBytes.length, false);
  combined.set(metaBytes, 4);
  combined.set(audioBytes, 4 + metaBytes.length);

  const iv = new Uint8Array(12);
  crypto.getRandomValues(iv);
  const encrypted = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: toArrayBuffer(iv) },
    key,
    toArrayBuffer(combined),
  );

  return {
    iv: bytesToBase64(iv),
    ciphertext: bytesToBase64(new Uint8Array(encrypted)),
  };
}

export async function decryptVoiceNote(
  key: CryptoKey,
  ivBase64: string,
  ciphertextBase64: string,
): Promise<{
  senderName: string;
  mimeType: string;
  durationMs: number;
  peaks: number[];
  replyTo?: { id: string; senderName: string; kind: 'text' | 'voice' | 'image'; preview: string };
  audioBytes: Uint8Array;
}> {
  const iv = base64ToBytes(ivBase64);
  const ciphertext = base64ToBytes(ciphertextBase64);
  const decrypted = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: toArrayBuffer(iv) },
    key,
    toArrayBuffer(ciphertext),
  );

  const buf = new Uint8Array(decrypted);
  if (buf.length < 4) throw new Error('Malformed voice payload');
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const metaLen = view.getUint32(0, false);
  if (metaLen <= 0 || 4 + metaLen > buf.length) throw new Error('Invalid voice metadata length');

  const metaJson = new TextDecoder().decode(buf.subarray(4, 4 + metaLen));
  const meta = JSON.parse(metaJson) as {
    senderName?: string;
    mimeType?: string;
    durationMs?: number;
    peaks?: number[];
    replyTo?: { id: string; senderName: string; kind: 'text' | 'voice' | 'image'; preview: string };
  };
  return {
    senderName: typeof meta.senderName === 'string' && meta.senderName ? meta.senderName : 'Member',
    mimeType: sanitizeAudioMimeType(typeof meta.mimeType === 'string' ? meta.mimeType : 'audio/webm'),
    durationMs: typeof meta.durationMs === 'number' && meta.durationMs > 0 ? meta.durationMs : 0,
    peaks: Array.isArray(meta.peaks) && meta.peaks.length > 0 ? meta.peaks : [0.3, 0.5, 0.7, 0.4, 0.6],
    replyTo: meta.replyTo,
    audioBytes: buf.slice(4 + metaLen),
  };
}
