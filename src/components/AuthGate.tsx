import React, { useState } from 'react';
import {
  ArrowRight,
  Check,
  Copy,
  Eye,
  EyeOff,
  KeyRound,
  Link2,
  Lock,
  Mic,
  Moon,
  Plus,
  ShieldCheck,
  Sun,
} from 'lucide-react';
import type {
  CreateRoomResponse,
  EncryptedMessageRecord,
  RoomMetaResponse,
  SeatNumber,
  SeatRecord,
  UnlockRoomResponse,
} from '../types/chat';
import {
  computeKeyFingerprintFromSecret,
  computeMasterKeyFingerprint,
  deriveAuthVerifier,
  deriveKeyEncryptionKey,
  encryptCanary,
  encryptJson,
  generateMasterKeyBytes,
  generateRandomSaltBase64,
  generateRoomSecretKey,
  importNonExtractableAesKey,
  unwrapMasterKey,
  verifyCanary,
  wrapMasterKeyBytes,
} from '../lib/crypto';
import { saveDeviceKeyRecord } from '../lib/vaultStorage';

export interface UnlockedSession {
  roomId: string;
  memberId: string;
  token: string;
  seat: SeatNumber;
  displayName: string;
  roomSalt: string;
  cryptoKey: CryptoKey;
  fingerprint: string;
  seats: SeatRecord[];
  messages: EncryptedMessageRecord[];
  currentSecretHint?: string;
}

interface AuthGateProps {
  routeRoomId: string | null;
  routeMemberId: string | null;
  roomMeta: RoomMetaResponse | null;
  roomNotFound: boolean;
  theme: 'dark' | 'light';
  onToggleTheme: () => void;
  onNavigateHome: () => void;
  onNavigateToUrl: (path: string) => void;
  onUnlocked: (session: UnlockedSession) => void;
}

export const AuthGate: React.FC<AuthGateProps> = ({
  routeRoomId,
  routeMemberId,
  roomMeta,
  roomNotFound,
  theme,
  onToggleTheme,
  onNavigateHome,
  onNavigateToUrl,
  onUnlocked,
}) => {
  const [creatorName, setCreatorName] = useState('');
  const [customStartPassword, setCustomStartPassword] = useState('');
  const [useCustomStartPassword, setUseCustomStartPassword] = useState(false);
  const [creating, setCreating] = useState(false);
  const [createdSession, setCreatedSession] = useState<UnlockedSession | null>(null);
  const [createdSecretDisplay, setCreatedSecretDisplay] = useState('');
  const [copiedInvite, setCopiedInvite] = useState(false);
  const [copiedPersonal, setCopiedPersonal] = useState(false);
  const [copiedKey, setCopiedKey] = useState(false);

  const [existingLinkInput, setExistingLinkInput] = useState('');
  const [showOpenExisting, setShowOpenExisting] = useState(false);

  const [secretKeyInput, setSecretKeyInput] = useState('');
  const [showKey, setShowKey] = useState(false);
  const [joinName, setJoinName] = useState('');
  const [unlocking, setUnlocking] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleStartChat = async (e: React.FormEvent) => {
    e.preventDefault();
    if (creating) return;
    setError(null);

    const chosenSecret = useCustomStartPassword
      ? customStartPassword.trim()
      : generateRoomSecretKey();

    if (useCustomStartPassword && chosenSecret.length < 6) {
      setError('Password must be at least 6 characters.');
      return;
    }

    setCreating(true);
    try {
      const roomSalt = generateRandomSaltBase64();
      const displayName = creatorName.trim() || 'Me';
      const masterKeyBytes = generateMasterKeyBytes();

      const [authVerifier, kek, cryptoKey, fingerprint] = await Promise.all([
        deriveAuthVerifier(chosenSecret, roomSalt),
        deriveKeyEncryptionKey(chosenSecret, roomSalt),
        importNonExtractableAesKey(masterKeyBytes),
        computeMasterKeyFingerprint(masterKeyBytes),
      ]);

      const [wrappedKey, canary, encryptedLabel] = await Promise.all([
        wrapMasterKeyBytes(kek, masterKeyBytes),
        encryptCanary(cryptoKey),
        encryptJson(cryptoKey, { name: displayName }),
      ]);

      const res = await fetch('/api/rooms', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'CipherTwo',
        },
        body: JSON.stringify({
          roomSalt,
          authVerifier,
          wrappedKeyIv: wrappedKey.iv,
          wrappedKeyCiphertext: wrappedKey.ciphertext,
          canaryIv: canary.iv,
          canaryCiphertext: canary.ciphertext,
          labelIv: encryptedLabel.iv,
          labelCiphertext: encryptedLabel.ciphertext,
        }),
      });

      const data = (await res.json()) as Partial<CreateRoomResponse> & { error?: string };
      if (!res.ok || !data.roomId || !data.memberId || !data.token) {
        setError(data.error || 'Could not create private chat link.');
        setCreating(false);
        return;
      }

      await saveDeviceKeyRecord({
        id: `${data.roomId}:${data.memberId}`,
        roomId: data.roomId,
        memberId: data.memberId,
        seat: 1,
        displayName,
        fingerprint,
        cryptoKey,
        savedAt: Date.now(),
      });

      window.history.pushState({}, '', `/c/${data.roomId}/${data.memberId}`);

      setCreatedSecretDisplay(chosenSecret);
      setCreatedSession({
        roomId: data.roomId,
        memberId: data.memberId,
        token: data.token,
        seat: 1,
        displayName,
        roomSalt: data.roomSalt || roomSalt,
        cryptoKey,
        fingerprint,
        seats: data.seats || [],
        messages: [],
        currentSecretHint: chosenSecret,
      });
    } catch {
      setError('Network error while creating your private chat.');
    } finally {
      setCreating(false);
    }
  };

  const handleOpenExisting = (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    const raw = existingLinkInput.trim();
    if (!raw) return;

    const personalMatch = raw.match(/\/c\/([A-Za-z0-9_-]{8,32})\/([A-Za-z0-9_-]{8,32})/);
    if (personalMatch) {
      onNavigateToUrl(`/c/${personalMatch[1]}/${personalMatch[2]}`);
      return;
    }

    const guestMatch = raw.match(/\/r\/([A-Za-z0-9_-]{8,32})/);
    if (guestMatch) {
      onNavigateToUrl(`/r/${guestMatch[1]}`);
      return;
    }

    if (/^[A-Za-z0-9_-]{8,32}$/.test(raw)) {
      onNavigateToUrl(`/r/${raw}`);
      return;
    }

    setError('Paste a valid CipherTwo link or room ID.');
  };

  const handleUnlockRoom = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!routeRoomId || !roomMeta || unlocking) return;
    setError(null);

    const trimmedKey = secretKeyInput.trim();
    if (!trimmedKey) {
      setError('Please enter your secret key or password.');
      return;
    }

    setUnlocking(true);
    try {
      const [authVerifier, kek] = await Promise.all([
        deriveAuthVerifier(trimmedKey, roomMeta.roomSalt),
        deriveKeyEncryptionKey(trimmedKey, roomMeta.roomSalt),
      ]);

      const res = await fetch(`/api/rooms/${encodeURIComponent(routeRoomId)}/unlock`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'CipherTwo',
        },
        body: JSON.stringify({
          authVerifier,
          memberId: routeMemberId ?? undefined,
        }),
      });

      const data = (await res.json()) as Partial<UnlockRoomResponse> & { error?: string };
      if (!res.ok || !data.token || !data.roomId || !data.memberId || !data.seat) {
        setError(data.error || 'Incorrect key or password.');
        setUnlocking(false);
        return;
      }

      if (!data.wrappedKeyIv || !data.wrappedKeyCiphertext) {
        setError('Room encryption metadata is missing.');
        setUnlocking(false);
        return;
      }

      let cryptoKey: CryptoKey;
      try {
        cryptoKey = await unwrapMasterKey(kek, data.wrappedKeyIv, data.wrappedKeyCiphertext);
      } catch {
        setError('Could not unwrap the room encryption key with this password.');
        setUnlocking(false);
        return;
      }

      if (data.canary) {
        const valid = await verifyCanary(cryptoKey, data.canary.iv, data.canary.ciphertext);
        if (!valid) {
          setError('Encryption verification failed.');
          setUnlocking(false);
          return;
        }
      }

      const fingerprint = await computeKeyFingerprintFromSecret(trimmedKey, roomMeta.roomSalt);
      const displayName =
        joinName.trim() || (data.seat === 1 ? 'Creator' : 'Friend');

      let latestSeats = data.seats || [];
      if (joinName.trim() || !routeMemberId) {
        const encryptedLabel = await encryptJson(cryptoKey, { name: displayName });
        const labelRes = await fetch(
          `/api/rooms/${encodeURIComponent(routeRoomId)}/seat-label`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'X-Requested-With': 'CipherTwo',
              Authorization: `Bearer ${data.token}`,
            },
            body: JSON.stringify(encryptedLabel),
          },
        );
        if (labelRes.ok) {
          const labelData = (await labelRes.json()) as { seats: SeatRecord[] };
          latestSeats = labelData.seats;
        }
      }

      // Persist non-extractable CryptoKey in IndexedDB and upgrade guest URL to personal /c/:roomId/:memberId
      await saveDeviceKeyRecord({
        id: `${data.roomId}:${data.memberId}`,
        roomId: data.roomId,
        memberId: data.memberId,
        seat: data.seat,
        displayName,
        fingerprint,
        cryptoKey,
        savedAt: Date.now(),
      });

      window.history.replaceState({}, '', `/c/${data.roomId}/${data.memberId}`);

      onUnlocked({
        roomId: data.roomId,
        memberId: data.memberId,
        token: data.token,
        seat: data.seat,
        displayName,
        roomSalt: data.roomSalt || roomMeta.roomSalt,
        cryptoKey,
        fingerprint,
        seats: latestSeats,
        messages: data.messages || [],
        currentSecretHint: trimmedKey,
      });
    } catch {
      setError('Network error while unlocking the chat.');
    } finally {
      setUnlocking(false);
    }
  };

  const guestInviteUrl = createdSession
    ? `${window.location.origin}/r/${createdSession.roomId}`
    : '';
  const personalUrl = createdSession
    ? `${window.location.origin}/c/${createdSession.roomId}/${createdSession.memberId}`
    : '';

  const copyVal = async (val: string, which: 'invite' | 'personal' | 'key') => {
    try {
      await navigator.clipboard.writeText(val);
      if (which === 'invite') {
        setCopiedInvite(true);
        setTimeout(() => setCopiedInvite(false), 1800);
      } else if (which === 'personal') {
        setCopiedPersonal(true);
        setTimeout(() => setCopiedPersonal(false), 1800);
      } else {
        setCopiedKey(true);
        setTimeout(() => setCopiedKey(false), 1800);
      }
    } catch {
      // ignore
    }
  };

  return (
    <div className="min-h-screen bg-slate-50 dark:bg-[#0B141A] text-slate-900 dark:text-slate-100 flex flex-col">
      <header className="w-full border-b border-slate-200 dark:border-white/10 bg-white dark:bg-[#202C33] px-5 sm:px-6 py-3.5">
        <div className="max-w-5xl mx-auto flex items-center justify-between gap-6">
          <button
            type="button"
            onClick={() => {
              setCreatedSession(null);
              setError(null);
              onNavigateHome();
            }}
            className="flex items-center gap-2.5 whitespace-nowrap shrink-0 cursor-pointer"
          >
            <div className="w-8 h-8 rounded-full bg-[#00A884] text-white flex items-center justify-center">
              <Lock className="w-4 h-4" />
            </div>
            <span className="text-lg font-bold tracking-tight">CipherTwo</span>
          </button>

          <button
            type="button"
            onClick={onToggleTheme}
            aria-label={theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'}
            className="min-h-[40px] min-w-[40px] px-3 py-2 rounded-full border border-slate-200 dark:border-white/10 hover:bg-slate-100 dark:hover:bg-white/5 text-slate-700 dark:text-slate-200 flex items-center justify-center gap-2 text-xs font-medium whitespace-nowrap shrink-0 cursor-pointer"
          >
            {theme === 'dark' ? <Sun className="w-4 h-4" /> : <Moon className="w-4 h-4" />}
            <span className="hidden sm:inline">{theme === 'dark' ? 'Light' : 'Dark'}</span>
          </button>
        </div>
      </header>

      <main className="flex-1 flex items-center justify-center px-4 py-8 sm:px-6">
        <div className="w-full max-w-5xl grid grid-cols-1 lg:grid-cols-12 gap-10 lg:gap-12 items-stretch">
          <div className="lg:col-span-6 flex flex-col justify-between py-2">
            <div>
              <p className="text-sm font-medium text-[#00A884] mb-3">
                Private encrypted messenger
              </p>
              <h1 className="text-3xl sm:text-4xl font-bold tracking-tight text-slate-900 dark:text-white leading-tight [text-wrap:balance]">
                One private link for you, one invite for your friend.
              </h1>
              <p className="mt-4 text-base text-slate-600 dark:text-slate-400 leading-relaxed max-w-xl">
                When your friend joins with the invite link, it locks onto their own personal ID.
                Your session stays unlocked on your device even when you close and reopen the tab.
              </p>
            </div>

            <div className="mt-10 border-t border-slate-200 dark:border-white/10 pt-8 space-y-5">
              <div className="flex items-start gap-3.5">
                <div className="w-9 h-9 rounded-full bg-emerald-500/10 text-[#00A884] flex items-center justify-center shrink-0">
                  <Link2 className="w-4 h-4" />
                </div>
                <div>
                  <h2 className="text-sm font-semibold text-slate-900 dark:text-white">
                    Personal seat identification
                  </h2>
                  <p className="mt-0.5 text-sm text-slate-600 dark:text-slate-400">
                    Each of the two members gets a unique personal link so the chat always knows who
                    is who and locks out any third person.
                  </p>
                </div>
              </div>

              <div className="flex items-start gap-3.5">
                <div className="w-9 h-9 rounded-full bg-emerald-500/10 text-[#00A884] flex items-center justify-center shrink-0">
                  <ShieldCheck className="w-4 h-4" />
                </div>
                <div>
                  <h2 className="text-sm font-semibold text-slate-900 dark:text-white">
                    End-to-end encrypted &amp; custom passwords
                  </h2>
                  <p className="mt-0.5 text-sm text-slate-600 dark:text-slate-400">
                    Photos, voice notes, and messages are encrypted on your phone. Change your key to
                    any custom password anytime.
                  </p>
                </div>
              </div>

              <div className="flex items-start gap-3.5">
                <div className="w-9 h-9 rounded-full bg-emerald-500/10 text-[#00A884] flex items-center justify-center shrink-0">
                  <Mic className="w-4 h-4" />
                </div>
                <div>
                  <h2 className="text-sm font-semibold text-slate-900 dark:text-white">
                    Instant photos &amp; live voice calls
                  </h2>
                  <p className="mt-0.5 text-sm text-slate-600 dark:text-slate-400">
                    Binary encrypted media syncs at high speed alongside clear two-way voice calls.
                  </p>
                </div>
              </div>
            </div>
          </div>

          <div className="lg:col-span-6">
            {createdSession ? (
              <div className="h-full bg-white dark:bg-[#202C33] border border-slate-200 dark:border-white/10 rounded-2xl p-6 sm:p-8 flex flex-col justify-between space-y-6">
                <div className="space-y-4">
                  <div>
                    <p className="text-xs font-semibold text-[#00A884]">Chat ready</p>
                    <h2 className="mt-1 text-xl font-semibold text-slate-900 dark:text-white">
                      Send the invite link &amp; key to your friend
                    </h2>
                    <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                      When your friend opens the invite link once, it automatically converts to their
                      own personal link and closes the invite to strangers.
                    </p>
                  </div>

                  {/* Friend Invite Link */}
                  <div className="space-y-1">
                    <label className="block text-xs font-medium text-slate-600 dark:text-slate-300">
                      1. Friend invite link (one-time claim)
                    </label>
                    <div className="flex items-center gap-2">
                      <input
                        type="text"
                        readOnly
                        value={guestInviteUrl}
                        onClick={(e) => e.currentTarget.select()}
                        className="flex-1 min-h-[42px] px-3 py-2 rounded-xl bg-slate-50 dark:bg-[#111B21] border border-slate-200 dark:border-white/10 font-mono text-xs text-slate-900 dark:text-white"
                      />
                      <button
                        type="button"
                        onClick={() => void copyVal(guestInviteUrl, 'invite')}
                        className="min-h-[42px] px-3 py-2 rounded-xl border border-slate-200 dark:border-white/10 hover:bg-slate-100 dark:hover:bg-white/5 text-xs font-semibold flex items-center gap-1.5 shrink-0 cursor-pointer"
                      >
                        {copiedInvite ? <Check className="w-3.5 h-3.5 text-[#00A884]" /> : <Copy className="w-3.5 h-3.5" />}
                        <span>{copiedInvite ? 'Copied' : 'Copy'}</span>
                      </button>
                    </div>
                  </div>

                  {/* Key / Password */}
                  <div className="space-y-1">
                    <label className="block text-xs font-medium text-slate-600 dark:text-slate-300">
                      2. Unlock key / password
                    </label>
                    <div className="flex items-center gap-2">
                      <input
                        type="text"
                        readOnly
                        value={createdSecretDisplay}
                        onClick={(e) => e.currentTarget.select()}
                        className="flex-1 min-h-[42px] px-3 py-2 rounded-xl bg-slate-50 dark:bg-[#111B21] border border-[#00A884]/40 font-mono text-xs font-semibold text-emerald-700 dark:text-emerald-300"
                      />
                      <button
                        type="button"
                        onClick={() => void copyVal(createdSecretDisplay, 'key')}
                        className="min-h-[42px] px-3 py-2 rounded-xl border border-slate-200 dark:border-white/10 hover:bg-slate-100 dark:hover:bg-white/5 text-xs font-semibold flex items-center gap-1.5 shrink-0 cursor-pointer"
                      >
                        {copiedKey ? <Check className="w-3.5 h-3.5 text-[#00A884]" /> : <Copy className="w-3.5 h-3.5" />}
                        <span>{copiedKey ? 'Copied' : 'Copy'}</span>
                      </button>
                    </div>
                  </div>

                  {/* Creator's Personal Link */}
                  <div className="space-y-1 pt-2 border-t border-slate-200 dark:border-white/10">
                    <label className="block text-xs font-medium text-slate-600 dark:text-slate-300">
                      Your personal permanent link (already open in this tab)
                    </label>
                    <div className="flex items-center gap-2">
                      <input
                        type="text"
                        readOnly
                        value={personalUrl}
                        onClick={(e) => e.currentTarget.select()}
                        className="flex-1 min-h-[40px] px-3 py-2 rounded-xl bg-slate-50 dark:bg-[#111B21] border border-slate-200 dark:border-white/10 font-mono text-xs text-slate-600 dark:text-slate-300"
                      />
                      <button
                        type="button"
                        onClick={() => void copyVal(personalUrl, 'personal')}
                        className="min-h-[40px] px-3 py-2 rounded-xl border border-slate-200 dark:border-white/10 hover:bg-slate-100 dark:hover:bg-white/5 text-xs font-medium flex items-center gap-1.5 shrink-0 cursor-pointer"
                      >
                        {copiedPersonal ? <Check className="w-3.5 h-3.5 text-[#00A884]" /> : <Copy className="w-3.5 h-3.5" />}
                        <span>{copiedPersonal ? 'Copied' : 'Copy'}</span>
                      </button>
                    </div>
                  </div>
                </div>

                <button
                  type="button"
                  onClick={() => onUnlocked(createdSession)}
                  className="w-full min-h-[48px] px-5 py-3 rounded-xl bg-[#00A884] hover:bg-[#009474] text-white text-sm font-semibold flex items-center justify-center gap-2 transition-colors cursor-pointer"
                >
                  <span>Enter chat</span>
                  <ArrowRight className="w-4 h-4" />
                </button>
              </div>
            ) : routeRoomId && roomNotFound ? (
              <div className="h-full bg-white dark:bg-[#202C33] border border-slate-200 dark:border-white/10 rounded-2xl p-6 sm:p-8 flex flex-col justify-between space-y-6">
                <div className="space-y-3">
                  <h2 className="text-xl font-semibold text-slate-900 dark:text-white">
                    Chat link not found
                  </h2>
                  <p className="text-sm text-slate-500 dark:text-slate-400">
                    This link does not exist or has expired. You can start a new private chat
                    anytime.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={onNavigateHome}
                  className="w-full min-h-[48px] px-5 py-3 rounded-xl bg-[#00A884] hover:bg-[#009474] text-white text-sm font-semibold flex items-center justify-center gap-2 cursor-pointer"
                >
                  <Plus className="w-4 h-4" />
                  <span>Start Chat</span>
                </button>
              </div>
            ) : routeRoomId && roomMeta?.roomFull ? (
              <div className="h-full bg-white dark:bg-[#202C33] border border-slate-200 dark:border-white/10 rounded-2xl p-6 sm:p-8 flex flex-col justify-between space-y-6">
                <div className="space-y-3">
                  <h2 className="text-xl font-semibold text-slate-900 dark:text-white">
                    Invite link already claimed
                  </h2>
                  <p className="text-sm text-slate-500 dark:text-slate-400">
                    Both seats in this two-person chat are already assigned. If you are one of the
                    two members, open your personal chat link (`/c/...`) instead.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={onNavigateHome}
                  className="w-full min-h-[48px] px-5 py-3 rounded-xl bg-[#00A884] hover:bg-[#009474] text-white text-sm font-semibold flex items-center justify-center gap-2 cursor-pointer"
                >
                  <Plus className="w-4 h-4" />
                  <span>Start a new chat</span>
                </button>
              </div>
            ) : routeRoomId && roomMeta ? (
              <form
                onSubmit={handleUnlockRoom}
                className="h-full bg-white dark:bg-[#202C33] border border-slate-200 dark:border-white/10 rounded-2xl p-6 sm:p-8 flex flex-col justify-between space-y-6"
              >
                <div className="space-y-5">
                  <div>
                    <p className="text-xs font-medium text-[#00A884]">
                      {roomMeta.knownSeat
                        ? `Personal link · Member ${roomMeta.knownSeat}`
                        : 'Private invite link'}
                    </p>
                    <h2 className="mt-1 text-xl font-semibold text-slate-900 dark:text-white">
                      {roomMeta.knownSeat ? 'Unlock your chat' : 'Join private chat'}
                    </h2>
                    <p className="mt-1 text-sm text-slate-500 dark:text-slate-400">
                      {roomMeta.knownSeat
                        ? 'Enter your key or custom password. This device will stay unlocked across tab reopens.'
                        : 'Enter the secret key or password shared with you. Your personal seat link will be created automatically.'}
                    </p>
                  </div>

                  <div>
                    <label
                      htmlFor="unlock-key"
                      className="block text-sm font-medium text-slate-700 dark:text-slate-200 mb-1.5"
                    >
                      Secret key or password
                    </label>
                    <div className="relative">
                      <input
                        id="unlock-key"
                        type={showKey ? 'text' : 'password'}
                        autoFocus
                        value={secretKeyInput}
                        onChange={(e) => setSecretKeyInput(e.target.value)}
                        placeholder="Enter key or password"
                        className="w-full min-h-[46px] pl-3.5 pr-11 py-2.5 rounded-xl bg-slate-50 dark:bg-[#111B21] border border-slate-200 dark:border-white/10 font-mono text-sm text-slate-900 dark:text-white placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-[#00A884]/40 focus:border-[#00A884]"
                      />
                      <button
                        type="button"
                        onClick={() => setShowKey((prev) => !prev)}
                        aria-label={showKey ? 'Hide key' : 'Show key'}
                        className="absolute right-1.5 top-1/2 -translate-y-1/2 min-w-[38px] min-h-[38px] flex items-center justify-center rounded-lg text-slate-500 hover:text-slate-700 dark:text-slate-400 dark:hover:text-slate-200 cursor-pointer"
                      >
                        {showKey ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                      </button>
                    </div>
                  </div>

                  {!roomMeta.knownSeat && (
                    <div>
                      <label
                        htmlFor="join-name"
                        className="block text-sm font-medium text-slate-700 dark:text-slate-200 mb-1.5"
                      >
                        Your name (optional)
                      </label>
                      <input
                        id="join-name"
                        type="text"
                        maxLength={32}
                        value={joinName}
                        onChange={(e) => setJoinName(e.target.value)}
                        placeholder="Friend"
                        className="w-full min-h-[44px] px-3.5 py-2.5 rounded-xl bg-slate-50 dark:bg-[#111B21] border border-slate-200 dark:border-white/10 text-sm text-slate-900 dark:text-white placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-[#00A884]/40"
                      />
                    </div>
                  )}

                  {error && (
                    <div
                      role="alert"
                      className="rounded-xl border border-red-500/30 bg-red-500/10 px-4 py-3 text-sm text-red-700 dark:text-red-300"
                    >
                      {error}
                    </div>
                  )}
                </div>

                <div className="space-y-3">
                  <button
                    type="submit"
                    disabled={unlocking}
                    className="w-full min-h-[48px] px-5 py-3 rounded-xl bg-[#00A884] hover:bg-[#009474] disabled:opacity-60 text-white text-sm font-semibold flex items-center justify-center gap-2 transition-colors cursor-pointer"
                  >
                    <KeyRound className="w-4 h-4" />
                    <span>{unlocking ? 'Unlocking...' : 'Unlock chat'}</span>
                  </button>

                  <button
                    type="button"
                    onClick={onNavigateHome}
                    className="w-full py-2 text-xs text-slate-500 dark:text-slate-400 hover:text-slate-800 dark:hover:text-slate-200 cursor-pointer"
                  >
                    Or start a new chat
                  </button>
                </div>
              </form>
            ) : (
              <div className="h-full bg-white dark:bg-[#202C33] border border-slate-200 dark:border-white/10 rounded-2xl p-6 sm:p-8 flex flex-col justify-between space-y-6">
                <form onSubmit={handleStartChat} className="space-y-5">
                  <div>
                    <h2 className="text-xl font-semibold text-slate-900 dark:text-white">
                      Start a private chat
                    </h2>
                    <p className="mt-1 text-sm text-slate-500 dark:text-slate-400">
                      Create a permanent encrypted room with your own personal link and friend
                      invite.
                    </p>
                  </div>

                  <div>
                    <label
                      htmlFor="creator-name"
                      className="block text-sm font-medium text-slate-700 dark:text-slate-200 mb-1.5"
                    >
                      Your name (optional)
                    </label>
                    <input
                      id="creator-name"
                      type="text"
                      maxLength={32}
                      value={creatorName}
                      onChange={(e) => setCreatorName(e.target.value)}
                      placeholder="Me"
                      className="w-full min-h-[44px] px-3.5 py-2.5 rounded-xl bg-slate-50 dark:bg-[#111B21] border border-slate-200 dark:border-white/10 text-sm text-slate-900 dark:text-white placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-[#00A884]/40"
                    />
                  </div>

                  <div>
                    <label className="flex items-center gap-2.5 cursor-pointer select-none text-xs text-slate-600 dark:text-slate-300">
                      <input
                        type="checkbox"
                        checked={useCustomStartPassword}
                        onChange={(e) => setUseCustomStartPassword(e.target.checked)}
                        className="h-4 w-4 rounded border-slate-300 dark:border-slate-700 text-[#00A884] focus:ring-[#00A884]"
                      />
                      <span>Set my own password instead of an auto-generated key</span>
                    </label>

                    {useCustomStartPassword && (
                      <input
                        type="password"
                        value={customStartPassword}
                        onChange={(e) => setCustomStartPassword(e.target.value)}
                        placeholder="Enter custom password (min 6 characters)"
                        className="mt-2.5 w-full min-h-[44px] px-3.5 py-2.5 rounded-xl bg-slate-50 dark:bg-[#111B21] border border-slate-200 dark:border-white/10 text-sm text-slate-900 dark:text-white placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-[#00A884]/40"
                      />
                    )}
                  </div>

                  {error && (
                    <div
                      role="alert"
                      className="rounded-xl border border-red-500/30 bg-red-500/10 px-4 py-3 text-sm text-red-700 dark:text-red-300"
                    >
                      {error}
                    </div>
                  )}

                  <button
                    type="submit"
                    disabled={creating}
                    className="w-full min-h-[50px] px-5 py-3 rounded-xl bg-[#00A884] hover:bg-[#009474] disabled:opacity-60 text-white text-base font-semibold flex items-center justify-center gap-2 transition-colors cursor-pointer"
                  >
                    <Plus className="w-5 h-5" />
                    <span>{creating ? 'Creating room...' : 'Start Chat'}</span>
                  </button>
                </form>

                <div className="pt-4 border-t border-slate-200 dark:border-white/10">
                  {!showOpenExisting ? (
                    <button
                      type="button"
                      onClick={() => setShowOpenExisting(true)}
                      className="text-xs font-medium text-slate-500 dark:text-slate-400 hover:text-[#00A884] cursor-pointer"
                    >
                      Already have a link? Open it here
                    </button>
                  ) : (
                    <form onSubmit={handleOpenExisting} className="space-y-2">
                      <label
                        htmlFor="existing-link"
                        className="block text-xs font-medium text-slate-600 dark:text-slate-300"
                      >
                        Paste personal or invite link
                      </label>
                      <div className="flex items-center gap-2">
                        <input
                          id="existing-link"
                          type="text"
                          value={existingLinkInput}
                          onChange={(e) => setExistingLinkInput(e.target.value)}
                          placeholder="https://.../c/... or /r/..."
                          className="flex-1 min-h-[42px] px-3 py-2 rounded-xl bg-slate-50 dark:bg-[#111B21] border border-slate-200 dark:border-white/10 text-xs text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-[#00A884]/40"
                        />
                        <button
                          type="submit"
                          className="min-h-[42px] px-4 py-2 rounded-xl bg-slate-900 dark:bg-slate-700 text-white text-xs font-semibold whitespace-nowrap shrink-0 cursor-pointer"
                        >
                          Open
                        </button>
                      </div>
                    </form>
                  )}
                </div>
              </div>
            )}
          </div>
        </div>
      </main>
    </div>
  );
};
