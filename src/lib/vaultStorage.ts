import type { SeatNumber } from '../types/chat';

const DB_NAME = 'ciphertwo_device_vault';
const DB_VERSION = 1;
const STORE_NAME = 'room_keys';

export interface StoredDeviceKeyRecord {
  id: string; // `${roomId}:${memberId}`
  roomId: string;
  memberId: string;
  seat: SeatNumber;
  displayName: string;
  fingerprint: string;
  cryptoKey: CryptoKey; // non-extractable Web Crypto CryptoKey
  savedAt: number;
}

function openVaultDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB unavailable'));
      return;
    }
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: 'id' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('Failed to open IndexedDB'));
  });
}

export async function saveDeviceKeyRecord(record: StoredDeviceKeyRecord): Promise<void> {
  try {
    const db = await openVaultDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).put(record);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  } catch {
    // Graceful no-op in restricted browsing contexts
  }
}

export async function loadDeviceKeyRecord(
  roomId: string,
  memberId: string,
): Promise<StoredDeviceKeyRecord | null> {
  try {
    const db = await openVaultDb();
    const result = await new Promise<StoredDeviceKeyRecord | null>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).get(`${roomId}:${memberId}`);
      req.onsuccess = () => resolve((req.result as StoredDeviceKeyRecord) ?? null);
      req.onerror = () => reject(req.error);
    });
    db.close();
    return result;
  } catch {
    return null;
  }
}

export async function deleteDeviceKeyRecord(roomId: string, memberId: string): Promise<void> {
  try {
    const db = await openVaultDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).delete(`${roomId}:${memberId}`);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  } catch {
    // Ignore
  }
}
