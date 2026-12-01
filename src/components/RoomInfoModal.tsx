import React, { useState } from 'react';
import { Check, Copy, Download, KeyRound, ShieldCheck, Trash2, X } from 'lucide-react';
import type { DecryptedMessage, SeatNumber } from '../types/chat';
import {
  computeKeyFingerprintFromSecret,
  deriveAuthVerifier,
  deriveKeyEncryptionKey,
  generateMasterKeyBytes,
  importNonExtractableAesKey,
  unwrapMasterKey,
  wrapMasterKeyBytes,
} from '../lib/crypto';
import { saveDeviceKeyRecord } from '../lib/vaultStorage';

interface RoomInfoModalProps {
  open: boolean;
  onClose: () => void;
  roomId: string;
  memberId: string;
  token: string;
  roomSalt: string;
  seat: SeatNumber;
  displayName: string;
  fingerprint: string;
  peerClaimed: boolean;
  messages: DecryptedMessage[];
  onUpdateDisplayName: (nextName: string) => Promise<void>;
  onKeyRotated: (newFingerprint: string, newSecretHint: string) => void;
  onClearHistory: () => Promise<void>;
}

export const RoomInfoModal: React.FC<RoomInfoModalProps> = ({
  open,
  onClose,
  roomId,
  memberId,
  token,
  roomSalt,
  seat,
  displayName,
  fingerprint,
  peerClaimed,
  messages,
  onUpdateDisplayName,
  onKeyRotated,
  onClearHistory,
}) => {
  const [nameInput, setNameInput] = useState(displayName);
  const [savingName, setSavingName] = useState(false);
  const [savedName, setSavedName] = useState(false);

  const [copiedPersonal, setCopiedPersonal] = useState(false);
  const [copiedInvite, setCopiedInvite] = useState(false);

  // Change Key -> Custom Password state
  const [currentSecret, setCurrentSecret] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [rotating, setRotating] = useState(false);
  const [rotateMsg, setRotateMsg] = useState<{ ok: boolean; text: string } | null>(null);

  const [confirmClear, setConfirmClear] = useState(false);
  const [clearing, setClearing] = useState(false);

  if (!open) return null;

  const personalUrl = `${window.location.origin}/c/${roomId}/${memberId}`;
  const inviteUrl = `${window.location.origin}/r/${roomId}`;

  const handleCopy = async (val: string, kind: 'personal' | 'invite') => {
    try {
      await navigator.clipboard.writeText(val);
      if (kind === 'personal') {
        setCopiedPersonal(true);
        setTimeout(() => setCopiedPersonal(false), 1800);
      } else {
        setCopiedInvite(true);
        setTimeout(() => setCopiedInvite(false), 1800);
      }
    } catch {
      // ignore
    }
  };

  const handleSaveName = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = nameInput.trim();
    if (!trimmed) return;
    setSavingName(true);
    try {
      await onUpdateDisplayName(trimmed);
      setSavedName(true);
      setTimeout(() => setSavedName(false), 2000);
    } finally {
      setSavingName(false);
    }
  };

  const handleRotatePassword = async (e: React.FormEvent) => {
    e.preventDefault();
    setRotateMsg(null);
    const curr = currentSecret.trim();
    const next = newPassword.trim();
    if (!curr) {
      setRotateMsg({ ok: false, text: 'Enter your current key or password.' });
      return;
    }
    if (next.length < 6) {
      setRotateMsg({ ok: false, text: 'New password must be at least 6 characters.' });
      return;
    }

    setRotating(true);
    try {
      // Fetch current wrapped key to verify current password and extract raw master key bytes
      const stateRes = await fetch(`/api/rooms/${encodeURIComponent(roomId)}/unlock`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'CipherTwo',
        },
        body: JSON.stringify({
          authVerifier: await deriveAuthVerifier(curr, roomSalt),
          memberId,
        }),
      });

      const stateData = (await stateRes.json()) as {
        error?: string;
        wrappedKeyIv?: string;
        wrappedKeyCiphertext?: string;
      };
      if (!stateRes.ok || !stateData.wrappedKeyIv || !stateData.wrappedKeyCiphertext) {
        setRotateMsg({ ok: false, text: stateData.error || 'Current key or password is incorrect.' });
        setRotating(false);
        return;
      }

      // Decrypt raw master key bytes directly using current KEK so we can re-wrap under new password
      const oldKek = await deriveKeyEncryptionKey(curr, roomSalt);
      const ivBytes = Uint8Array.from(atob(stateData.wrappedKeyIv), (c) => c.charCodeAt(0));
      const cipherBytes = Uint8Array.from(atob(stateData.wrappedKeyCiphertext), (c) => c.charCodeAt(0));
      const rawMasterBuf = await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: ivBytes },
        oldKek,
        cipherBytes,
      );
      const rawMasterBytes = new Uint8Array(rawMasterBuf);

      // Re-verify unwrap works cleanly
      await unwrapMasterKey(oldKek, stateData.wrappedKeyIv, stateData.wrappedKeyCiphertext);

      const [currentAuthVerifier, newAuthVerifier, newKek, newFingerprint, nonExtractableKey] =
        await Promise.all([
          deriveAuthVerifier(curr, roomSalt),
          deriveAuthVerifier(next, roomSalt),
          deriveKeyEncryptionKey(next, roomSalt),
          computeKeyFingerprintFromSecret(next, roomSalt),
          importNonExtractableAesKey(rawMasterBytes),
        ]);

      const newWrapped = await wrapMasterKeyBytes(newKek, rawMasterBytes);

      // Wipe raw bytes from temporary buffer
      rawMasterBytes.fill(0);
      void generateMasterKeyBytes;

      const rotateRes = await fetch(`/api/rooms/${encodeURIComponent(roomId)}/rotate-key`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'CipherTwo',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          currentAuthVerifier,
          newAuthVerifier,
          newWrappedKeyIv: newWrapped.iv,
          newWrappedKeyCiphertext: newWrapped.ciphertext,
        }),
      });

      if (!rotateRes.ok) {
        const errJson = (await rotateRes.json()) as { error?: string };
        setRotateMsg({ ok: false, text: errJson.error || 'Could not update password.' });
        setRotating(false);
        return;
      }

      await saveDeviceKeyRecord({
        id: `${roomId}:${memberId}`,
        roomId,
        memberId,
        seat,
        displayName,
        fingerprint: newFingerprint,
        cryptoKey: nonExtractableKey,
        savedAt: Date.now(),
      });

      onKeyRotated(newFingerprint, next);
      setCurrentSecret('');
      setNewPassword('');
      setRotateMsg({
        ok: true,
        text: 'Password updated! Share the new password with your friend—all existing messages stay decrypted.',
      });
    } catch {
      setRotateMsg({ ok: false, text: 'Could not verify current key or update password.' });
    } finally {
      setRotating(false);
    }
  };

  const handleExportTranscript = () => {
    const exportRows = messages.map((msg) => ({
      id: msg.id,
      seat: msg.seat,
      senderName: msg.senderName,
      kind: msg.kind,
      createdAt: new Date(msg.createdAt).toISOString(),
      ...(msg.kind === 'text'
        ? { text: msg.text }
        : msg.kind === 'voice'
          ? { durationMs: msg.durationMs, mimeType: msg.mimeType }
          : { caption: msg.caption, mimeType: msg.mimeType, width: msg.width, height: msg.height }),
    }));
    const blob = new Blob([JSON.stringify(exportRows, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `ciphertwo-${roomId}-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleConfirmClear = async () => {
    setClearing(true);
    try {
      await onClearHistory();
      setConfirmClear(false);
      onClose();
    } finally {
      setClearing(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 bg-black/60 backdrop-blur-xs flex items-center justify-center p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="room-info-title"
    >
      <div className="w-full max-w-lg bg-white dark:bg-[#202C33] border border-slate-200 dark:border-white/10 rounded-2xl overflow-hidden max-h-[90vh] flex flex-col">
        <div className="flex items-center justify-between px-6 py-4 border-b border-slate-200 dark:border-white/10 shrink-0">
          <h2 id="room-info-title" className="text-base font-semibold text-slate-900 dark:text-white">
            Links, password &amp; security
          </h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close settings"
            className="min-w-[40px] min-h-[40px] rounded-full flex items-center justify-center text-slate-500 hover:bg-slate-100 dark:hover:bg-white/10 cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-6 space-y-6 overflow-y-auto">
          {/* Personal & Guest Links */}
          <div className="space-y-3">
            <div>
              <label className="block text-xs font-medium text-slate-600 dark:text-slate-300 mb-1">
                Your personal permanent link (Seat {seat})
              </label>
              <div className="flex items-center gap-2">
                <input
                  type="text"
                  readOnly
                  value={personalUrl}
                  onClick={(e) => e.currentTarget.select()}
                  className="flex-1 min-h-[40px] px-3 py-2 rounded-xl bg-slate-50 dark:bg-[#111B21] border border-slate-200 dark:border-white/10 font-mono text-xs text-slate-900 dark:text-white"
                />
                <button
                  type="button"
                  onClick={() => void handleCopy(personalUrl, 'personal')}
                  className="min-h-[40px] px-3 py-2 rounded-xl border border-slate-200 dark:border-white/10 hover:bg-slate-100 dark:hover:bg-white/5 text-xs font-medium flex items-center gap-1.5 shrink-0 cursor-pointer"
                >
                  {copiedPersonal ? <Check className="w-3.5 h-3.5 text-[#00A884]" /> : <Copy className="w-3.5 h-3.5" />}
                  <span>{copiedPersonal ? 'Copied' : 'Copy'}</span>
                </button>
              </div>
            </div>

            {!peerClaimed && (
              <div>
                <label className="block text-xs font-medium text-slate-600 dark:text-slate-300 mb-1">
                  Friend invite link (one-time guest join)
                </label>
                <div className="flex items-center gap-2">
                  <input
                    type="text"
                    readOnly
                    value={inviteUrl}
                    onClick={(e) => e.currentTarget.select()}
                    className="flex-1 min-h-[40px] px-3 py-2 rounded-xl bg-slate-50 dark:bg-[#111B21] border border-slate-200 dark:border-white/10 font-mono text-xs text-slate-900 dark:text-white"
                  />
                  <button
                    type="button"
                    onClick={() => void handleCopy(inviteUrl, 'invite')}
                    className="min-h-[40px] px-3 py-2 rounded-xl border border-slate-200 dark:border-white/10 hover:bg-slate-100 dark:hover:bg-white/5 text-xs font-medium flex items-center gap-1.5 shrink-0 cursor-pointer"
                  >
                    {copiedInvite ? <Check className="w-3.5 h-3.5 text-[#00A884]" /> : <Copy className="w-3.5 h-3.5" />}
                    <span>{copiedInvite ? 'Copied' : 'Copy'}</span>
                  </button>
                </div>
              </div>
            )}
          </div>

          {/* Change Key -> Custom Password */}
          <form
            onSubmit={handleRotatePassword}
            className="p-4 rounded-xl bg-slate-50 dark:bg-[#111B21] border border-slate-200 dark:border-white/10 space-y-3"
          >
            <div className="flex items-center gap-2 text-sm font-semibold text-slate-900 dark:text-white">
              <KeyRound className="w-4 h-4 text-[#00A884]" />
              <span>Change key to custom password</span>
            </div>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Replace the generated key with any password you like. Existing chats, photos, and
              voice notes remain intact.
            </p>
            <input
              type="password"
              value={currentSecret}
              onChange={(e) => setCurrentSecret(e.target.value)}
              placeholder="Current key or password"
              className="w-full min-h-[40px] px-3 py-2 rounded-xl bg-white dark:bg-[#202C33] border border-slate-200 dark:border-white/10 text-xs text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-[#00A884]/40"
            />
            <input
              type="password"
              value={newPassword}
              onChange={(e) => setNewPassword(e.target.value)}
              placeholder="New custom password (min 6 chars)"
              className="w-full min-h-[40px] px-3 py-2 rounded-xl bg-white dark:bg-[#202C33] border border-slate-200 dark:border-white/10 text-xs text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-[#00A884]/40"
            />
            {rotateMsg && (
              <p
                className={`text-xs ${
                  rotateMsg.ok
                    ? 'text-emerald-600 dark:text-emerald-400'
                    : 'text-red-600 dark:text-red-400'
                }`}
              >
                {rotateMsg.text}
              </p>
            )}
            <button
              type="submit"
              disabled={rotating}
              className="w-full min-h-[40px] px-4 py-2 rounded-xl bg-[#00A884] hover:bg-[#009474] disabled:opacity-60 text-white text-xs font-semibold cursor-pointer"
            >
              {rotating ? 'Updating password...' : 'Save new password'}
            </button>
          </form>

          {/* Key Fingerprint */}
          <div className="p-3.5 rounded-xl bg-slate-50 dark:bg-[#111B21] border border-slate-200 dark:border-white/10">
            <div className="flex items-center gap-2 text-xs font-medium text-[#00A884]">
              <ShieldCheck className="w-4 h-4" />
              <span>Encryption fingerprint</span>
            </div>
            <p className="mt-1 font-mono text-xs font-semibold text-slate-900 dark:text-white tabular-nums">
              {fingerprint}
            </p>
          </div>

          {/* Update Seat Name */}
          <form onSubmit={handleSaveName} className="space-y-2">
            <label
              htmlFor="seat-name-input"
              className="block text-xs font-medium text-slate-600 dark:text-slate-300"
            >
              Your name
            </label>
            <div className="flex items-center gap-2">
              <input
                id="seat-name-input"
                type="text"
                maxLength={32}
                value={nameInput}
                onChange={(e) => setNameInput(e.target.value)}
                className="flex-1 min-h-[40px] px-3 py-2 rounded-xl bg-slate-50 dark:bg-[#111B21] border border-slate-200 dark:border-white/10 text-sm text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-[#00A884]/40"
              />
              <button
                type="submit"
                disabled={savingName || !nameInput.trim()}
                className="min-h-[40px] px-4 py-2 rounded-xl bg-slate-900 dark:bg-[#00A884] text-white text-xs font-semibold whitespace-nowrap shrink-0 flex items-center gap-1.5 cursor-pointer"
              >
                {savedName ? (
                  <>
                    <Check className="w-3.5 h-3.5" />
                    <span>Saved</span>
                  </>
                ) : (
                  <span>{savingName ? 'Saving...' : 'Update'}</span>
                )}
              </button>
            </div>
          </form>

          {/* Actions */}
          <div className="pt-4 border-t border-slate-200 dark:border-white/10 flex flex-col gap-2.5">
            <button
              type="button"
              onClick={handleExportTranscript}
              className="w-full min-h-[42px] px-4 py-2 rounded-xl border border-slate-200 dark:border-white/10 hover:bg-slate-50 dark:hover:bg-white/5 text-xs font-medium text-slate-700 dark:text-slate-200 flex items-center justify-center gap-2 cursor-pointer"
            >
              <Download className="w-4 h-4" />
              <span>Export decrypted text transcript (JSON)</span>
            </button>

            {!confirmClear ? (
              <button
                type="button"
                onClick={() => setConfirmClear(true)}
                className="w-full min-h-[42px] px-4 py-2 rounded-xl border border-red-500/30 text-red-600 dark:text-red-400 hover:bg-red-500/10 text-xs font-medium flex items-center justify-center gap-2 cursor-pointer"
              >
                <Trash2 className="w-4 h-4" />
                <span>Erase all messages &amp; photos from server</span>
              </button>
            ) : (
              <div className="p-3 rounded-xl border border-red-500/30 bg-red-500/10 flex items-center justify-between gap-3">
                <span className="text-xs font-medium text-red-700 dark:text-red-300">
                  Permanently wipe all chat history?
                </span>
                <div className="flex items-center gap-2 shrink-0">
                  <button
                    type="button"
                    onClick={() => setConfirmClear(false)}
                    className="px-3 py-1.5 rounded-lg text-xs font-medium text-slate-600 dark:text-slate-300 cursor-pointer"
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    disabled={clearing}
                    onClick={() => void handleConfirmClear()}
                    className="px-3 py-1.5 rounded-lg text-xs font-semibold bg-red-600 hover:bg-red-500 text-white cursor-pointer"
                  >
                    {clearing ? 'Wiping...' : 'Confirm'}
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
