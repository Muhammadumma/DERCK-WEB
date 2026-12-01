import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Camera,
  Check,
  CheckCheck,
  Copy,
  CornerUpLeft,
  Link2,
  Lock,
  Mic,
  Moon,
  MoreVertical,
  Phone,
  Search,
  Send,
  ShieldCheck,
  Sun,
  Trash2,
  X,
} from 'lucide-react';
import { AuthGate, type UnlockedSession } from './components/AuthGate';
import { VoiceRecorder } from './components/VoiceRecorder';
import { VoicePlayer } from './components/VoicePlayer';
import { ImageBubble } from './components/ImageBubble';
import { ImageLightbox } from './components/ImageLightbox';
import { VoiceCallBar, type CallState } from './components/VoiceCallBar';
import { RoomInfoModal } from './components/RoomInfoModal';
import {
  base64ToBytes,
  bytesToBase64,
  decryptJson,
  decryptVoiceNote,
  encryptBinaryBytes,
  encryptJson,
  encryptVoiceNote,
  sanitizeImageMimeType,
} from './lib/crypto';
import { prepareImageForEncryption, type PreparedImage } from './lib/image';
import { deleteDeviceKeyRecord, loadDeviceKeyRecord } from './lib/vaultStorage';
import type {
  DecryptedImageMessage,
  DecryptedMessage,
  EncryptedMessageRecord,
  ReplyPreview,
  RoomMetaResponse,
  SeatNumber,
  SeatRecord,
} from './types/chat';

type SocketStatus = 'connecting' | 'connected' | 'reconnecting' | 'disconnected';

interface DecryptedSeatInfo {
  seat: SeatNumber;
  claimed: boolean;
  online: boolean;
  name: string;
}

interface ParsedRoute {
  roomId: string | null;
  memberId: string | null;
}

const RTC_CONFIG: RTCConfiguration = {
  iceCandidatePoolSize: 4,
  iceServers: [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
    { urls: 'stun:stun.cloudflare.com:3478' },
  ],
};

function parseRouteFromPath(pathname: string): ParsedRoute {
  const personal = pathname.match(/^\/c\/([A-Za-z0-9_-]{8,32})\/([A-Za-z0-9_-]{8,32})\/?$/);
  if (personal) {
    return { roomId: personal[1], memberId: personal[2] };
  }
  const guest = pathname.match(/^\/r\/([A-Za-z0-9_-]{8,32})\/?$/);
  if (guest) {
    return { roomId: guest[1], memberId: null };
  }
  return { roomId: null, memberId: null };
}

function formatTime(ms: number): string {
  return new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function formatDateHeading(ms: number): string {
  const target = new Date(ms);
  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startOfTarget = new Date(
    target.getFullYear(),
    target.getMonth(),
    target.getDate(),
  ).getTime();

  if (startOfTarget === startOfToday) return 'Today';
  if (startOfToday - startOfTarget === 86_400_000) return 'Yesterday';
  return target.toLocaleDateString([], { month: 'short', day: 'numeric', year: 'numeric' });
}

function buildReplyPreview(msg: DecryptedMessage, isOwn: boolean): ReplyPreview {
  const senderName = isOwn ? 'You' : msg.senderName;
  if (msg.kind === 'text') {
    return { id: msg.id, senderName, kind: 'text', preview: msg.text.slice(0, 100) };
  }
  if (msg.kind === 'voice') {
    return { id: msg.id, senderName, kind: 'voice', preview: 'Voice message' };
  }
  return {
    id: msg.id,
    senderName,
    kind: 'image',
    preview: msg.caption ? `Photo · ${msg.caption.slice(0, 80)}` : 'Photo',
  };
}

export default function App() {
  const [theme, setTheme] = useState<'dark' | 'light'>('light');
  const [route, setRoute] = useState<ParsedRoute>(() =>
    parseRouteFromPath(window.location.pathname),
  );
  const [roomMeta, setRoomMeta] = useState<RoomMetaResponse | null>(null);
  const [bootstrapping, setBootstrapping] = useState<boolean>(() =>
    Boolean(parseRouteFromPath(window.location.pathname).roomId),
  );
  const [roomNotFound, setRoomNotFound] = useState(false);

  const [session, setSession] = useState<UnlockedSession | null>(null);
  const [messages, setMessages] = useState<DecryptedMessage[]>([]);
  const [seats, setSeats] = useState<DecryptedSeatInfo[]>([]);
  const [socketStatus, setSocketStatus] = useState<SocketStatus>('disconnected');
  const [peerTyping, setPeerTyping] = useState(false);
  const [peerSeenAt, setPeerSeenAt] = useState<number>(0);

  const [draft, setDraft] = useState('');
  const [recordingVoice, setRecordingVoice] = useState(false);
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const [noticeBanner, setNoticeBanner] = useState<string | null>(null);

  const [replyTarget, setReplyTarget] = useState<ReplyPreview | null>(null);
  const [pendingImage, setPendingImage] = useState<PreparedImage | null>(null);
  const [lightboxImage, setLightboxImage] = useState<{
    bytes: Uint8Array;
    mimeType: string;
    caption: string;
    senderName: string;
  } | null>(null);

  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [menuOpen, setMenuOpen] = useState(false);
  const [infoModalOpen, setInfoModalOpen] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  // WebRTC Voice Call state
  const [callState, setCallState] = useState<CallState>('idle');
  const [callMuted, setCallMuted] = useState(false);
  const [callError, setCallError] = useState<string | null>(null);
  const [remoteStream, setRemoteStream] = useState<MediaStream | null>(null);
  const [remoteTrackTick, setRemoteTrackTick] = useState(0);

  const timelineEndRef = useRef<HTMLDivElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const typingTimeoutRef = useRef<number | null>(null);
  const sessionRef = useRef<UnlockedSession | null>(null);

  const pcRef = useRef<RTCPeerConnection | null>(null);
  const localStreamRef = useRef<MediaStream | null>(null);
  const incomingOfferRef = useRef<RTCSessionDescriptionInit | null>(null);
  const pendingIceRef = useRef<RTCIceCandidateInit[]>([]);

  useEffect(() => {
    sessionRef.current = session;
  }, [session]);

  useEffect(() => {
    const root = document.documentElement;
    if (theme === 'dark') {
      root.classList.add('dark');
    } else {
      root.classList.remove('dark');
    }
  }, [theme]);

  useEffect(() => {
    const onPopState = () => {
      const next = parseRouteFromPath(window.location.pathname);
      setRoute(next);
      setSession((curr) => (curr && curr.roomId === next.roomId ? curr : null));
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);

  const cleanupCall = useCallback(() => {
    if (pcRef.current) {
      pcRef.current.onicecandidate = null;
      pcRef.current.ontrack = null;
      pcRef.current.onconnectionstatechange = null;
      pcRef.current.oniceconnectionstatechange = null;
      pcRef.current.close();
      pcRef.current = null;
    }
    if (localStreamRef.current) {
      localStreamRef.current.getTracks().forEach((t) => t.stop());
      localStreamRef.current = null;
    }
    incomingOfferRef.current = null;
    pendingIceRef.current = [];
    setRemoteStream(null);
    setRemoteTrackTick(0);
    setCallMuted(false);
    setCallState('idle');
  }, []);

  useEffect(() => {
    return () => cleanupCall();
  }, [cleanupCall]);

  const decryptSeatsList = useCallback(
    async (rawSeats: SeatRecord[], key: CryptoKey): Promise<DecryptedSeatInfo[]> => {
      return Promise.all(
        rawSeats.map(async (s) => {
          let name = s.seat === 1 ? 'Creator' : 'Friend';
          if (s.labelIv && s.labelCiphertext) {
            try {
              const decoded = await decryptJson<{ name?: string }>(
                key,
                s.labelIv,
                s.labelCiphertext,
              );
              if (decoded?.name) name = decoded.name;
            } catch {
              name = s.seat === 1 ? 'Creator' : 'Friend';
            }
          }
          return {
            seat: s.seat,
            claimed: s.claimed,
            online: s.online,
            name,
          };
        }),
      );
    },
    [],
  );

  const decryptSingleRecord = useCallback(
    async (record: EncryptedMessageRecord, key: CryptoKey): Promise<DecryptedMessage> => {
      if (record.kind === 'text') {
        try {
          const payload = await decryptJson<{
            text?: string;
            senderName?: string;
            replyTo?: ReplyPreview;
          }>(key, record.iv, record.ciphertext);
          return {
            id: record.id,
            seat: record.seat,
            kind: 'text',
            senderName: payload.senderName || `Member ${record.seat}`,
            text: typeof payload.text === 'string' ? payload.text : '',
            replyTo: payload.replyTo,
            createdAt: record.createdAt,
          };
        } catch {
          return {
            id: record.id,
            seat: record.seat,
            kind: 'text',
            senderName: `Member ${record.seat}`,
            text: 'Unable to decrypt this message with the current key.',
            createdAt: record.createdAt,
            decryptionError: true,
          };
        }
      }

      if (record.kind === 'image') {
        try {
          const meta = await decryptJson<{
            senderName?: string;
            mimeType?: string;
            width?: number;
            height?: number;
            caption?: string;
            mediaId?: string;
            mediaIv?: string;
            thumbBase64?: string;
            replyTo?: ReplyPreview;
          }>(key, record.iv, record.ciphertext);

          return {
            id: record.id,
            seat: record.seat,
            kind: 'image',
            senderName: meta.senderName || `Member ${record.seat}`,
            mimeType: sanitizeImageMimeType(meta.mimeType || 'image/webp'),
            width: typeof meta.width === 'number' ? meta.width : 0,
            height: typeof meta.height === 'number' ? meta.height : 0,
            caption: typeof meta.caption === 'string' ? meta.caption : '',
            mediaId: meta.mediaId,
            mediaIv: meta.mediaIv,
            thumbBytes: meta.thumbBase64 ? base64ToBytes(meta.thumbBase64) : undefined,
            replyTo: meta.replyTo,
            createdAt: record.createdAt,
          };
        } catch {
          return {
            id: record.id,
            seat: record.seat,
            kind: 'image',
            senderName: `Member ${record.seat}`,
            mimeType: 'image/jpeg',
            width: 0,
            height: 0,
            caption: 'Unable to decrypt photo with the current key.',
            createdAt: record.createdAt,
            decryptionError: true,
          };
        }
      }

      try {
        const voice = await decryptVoiceNote(key, record.iv, record.ciphertext);
        return {
          id: record.id,
          seat: record.seat,
          kind: 'voice',
          senderName: voice.senderName,
          mimeType: voice.mimeType,
          durationMs: voice.durationMs,
          peaks: voice.peaks,
          audioBytes: voice.audioBytes,
          replyTo: voice.replyTo,
          createdAt: record.createdAt,
        };
      } catch {
        return {
          id: record.id,
          seat: record.seat,
          kind: 'voice',
          senderName: `Member ${record.seat}`,
          mimeType: 'audio/webm',
          durationMs: 0,
          peaks: [0.2, 0.2, 0.2],
          audioBytes: new Uint8Array(),
          createdAt: record.createdAt,
          decryptionError: true,
        };
      }
    },
    [],
  );

  const handleUnlocked = useCallback(
    async (unlocked: UnlockedSession) => {
      const [decodedSeats, decodedMsgs] = await Promise.all([
        decryptSeatsList(unlocked.seats, unlocked.cryptoKey),
        Promise.all(unlocked.messages.map((m) => decryptSingleRecord(m, unlocked.cryptoKey))),
      ]);
      setRoute({ roomId: unlocked.roomId, memberId: unlocked.memberId });
      setSeats(decodedSeats);
      setMessages(decodedMsgs);
      setSession(unlocked);
    },
    [decryptSeatsList, decryptSingleRecord],
  );

  // Auto-restore session from HttpOnly cookie + IndexedDB CryptoKey when reopening tab
  const loadRoomAndTryAutoRestore = useCallback(
    async (roomId: string, memberId: string | null) => {
      setBootstrapping(true);
      setRoomNotFound(false);
      setRoomMeta(null);

      try {
        const metaQuery = memberId ? `?memberId=${encodeURIComponent(memberId)}` : '';
        const metaRes = await fetch(`/api/rooms/${encodeURIComponent(roomId)}/meta${metaQuery}`);
        if (!metaRes.ok) {
          setRoomNotFound(true);
          return;
        }
        const meta = (await metaRes.json()) as RoomMetaResponse;
        setRoomMeta(meta);

        // Try restoring session seamlessly via HttpOnly cookie + IndexedDB non-extractable key
        const sessQuery = memberId ? `?memberId=${encodeURIComponent(memberId)}` : '';
        const sessRes = await fetch(`/api/rooms/${encodeURIComponent(roomId)}/session${sessQuery}`);
        if (sessRes.ok) {
          const sessData = (await sessRes.json()) as {
            roomId: string;
            memberId: string;
            seat: SeatNumber;
            token: string;
            roomSalt: string;
            seats: SeatRecord[];
            messages: EncryptedMessageRecord[];
          };

          const storedKey = await loadDeviceKeyRecord(sessData.roomId, sessData.memberId);
          if (storedKey) {
            if (!memberId) {
              window.history.replaceState({}, '', `/c/${sessData.roomId}/${sessData.memberId}`);
            }
            await handleUnlocked({
              roomId: sessData.roomId,
              memberId: sessData.memberId,
              token: sessData.token,
              seat: sessData.seat,
              displayName: storedKey.displayName,
              roomSalt: sessData.roomSalt,
              cryptoKey: storedKey.cryptoKey,
              fingerprint: storedKey.fingerprint,
              seats: sessData.seats,
              messages: sessData.messages,
            });
          }
        }
      } catch {
        setRoomNotFound(true);
      } finally {
        setBootstrapping(false);
      }
    },
    [handleUnlocked],
  );

  useEffect(() => {
    if (route.roomId && (!session || session.roomId !== route.roomId)) {
      void loadRoomAndTryAutoRestore(route.roomId, route.memberId);
    } else if (!route.roomId) {
      setRoomMeta(null);
      setRoomNotFound(false);
      setBootstrapping(false);
    }
  }, [route.roomId, route.memberId, session, loadRoomAndTryAutoRestore]);

  const navigateHome = useCallback(() => {
    cleanupCall();
    window.history.pushState({}, '', '/');
    setRoute({ roomId: null, memberId: null });
    setSession(null);
    setRoomMeta(null);
    setRoomNotFound(false);
  }, [cleanupCall]);

  const navigateToUrl = useCallback((path: string) => {
    window.history.pushState({}, '', path);
    setRoute(parseRouteFromPath(path));
  }, []);

  const syncFullRoomState = useCallback(
    async (activeSession: UnlockedSession) => {
      try {
        const res = await fetch(
          `/api/rooms/${encodeURIComponent(activeSession.roomId)}/state`,
          {
            headers: { Authorization: `Bearer ${activeSession.token}` },
          },
        );
        if (res.status === 401 || res.status === 403) {
          cleanupCall();
          setSession(null);
          void loadRoomAndTryAutoRestore(activeSession.roomId, activeSession.memberId);
          return;
        }
        if (!res.ok) return;
        const data = (await res.json()) as {
          seats: SeatRecord[];
          messages: EncryptedMessageRecord[];
        };
        const [decodedSeats, decodedMsgs] = await Promise.all([
          decryptSeatsList(data.seats, activeSession.cryptoKey),
          Promise.all(data.messages.map((m) => decryptSingleRecord(m, activeSession.cryptoKey))),
        ]);
        setSeats(decodedSeats);
        setMessages(decodedMsgs);
      } catch {
        // Retry on next reconnect
      }
    },
    [cleanupCall, decryptSeatsList, decryptSingleRecord, loadRoomAndTryAutoRestore],
  );

  const sendWsSignal = useCallback((payload: Record<string, unknown>) => {
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(payload));
    }
  }, []);

  // WebSocket real-time connection & WebRTC call signaling
  useEffect(() => {
    if (!session) return;

    let cancelled = false;
    let reconnectTimer: number | null = null;
    let attempt = 0;

    const connect = () => {
      if (cancelled || !sessionRef.current) return;
      setSocketStatus(attempt === 0 ? 'connecting' : 'reconnecting');

      const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const ws = new WebSocket(`${protocol}//${window.location.host}/ws`);
      wsRef.current = ws;

      ws.onopen = () => {
        if (cancelled) {
          ws.close();
          return;
        }
        ws.send(JSON.stringify({ type: 'auth', token: sessionRef.current!.token }));
      };

      ws.onmessage = async (event) => {
        const currentSession = sessionRef.current;
        if (!currentSession) return;

        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(String(event.data)) as Record<string, unknown>;
        } catch {
          return;
        }

        if (msg.type === 'auth:ok') {
          const isReconnect = attempt > 0;
          attempt = 0;
          setSocketStatus('connected');
          ws.send(JSON.stringify({ type: 'messages:seen' }));
          if (isReconnect) {
            void syncFullRoomState(currentSession);
          }
          return;
        }

        if (msg.type === 'seats:updated' && Array.isArray(msg.seats)) {
          const decodedSeats = await decryptSeatsList(
            msg.seats as SeatRecord[],
            currentSession.cryptoKey,
          );
          setSeats(decodedSeats);
          const peer = decodedSeats.find((s) => s.seat !== currentSession.seat);
          if (peer?.online) {
            setPeerSeenAt(Date.now());
          }
          return;
        }

        if (msg.type === 'messages:seen' && msg.seat !== currentSession.seat) {
          setPeerSeenAt(Date.now());
          return;
        }

        if (msg.type === 'room:key-rotated') {
          setNoticeBanner(
            'Your friend updated the room password. Your current session remains active.',
          );
          return;
        }

        if (msg.type === 'message:created' && msg.message) {
          const record = msg.message as EncryptedMessageRecord;
          const decoded = await decryptSingleRecord(record, currentSession.cryptoKey);
          setMessages((prev) => {
            const existsIdx = prev.findIndex((m) => m.id === decoded.id);
            if (existsIdx >= 0) {
              const existing = prev[existsIdx];
              const next = [...prev];
              // Preserve local instant bytes if optimistic upload just resolved
              if (
                existing.kind === 'image' &&
                decoded.kind === 'image' &&
                existing.imageBytes &&
                !decoded.imageBytes
              ) {
                next[existsIdx] = { ...decoded, imageBytes: existing.imageBytes };
              } else {
                next[existsIdx] = decoded;
              }
              return next;
            }
            return [...prev, decoded];
          });
          if (record.seat !== currentSession.seat) {
            setPeerTyping(false);
            ws.send(JSON.stringify({ type: 'messages:seen' }));
          }
          return;
        }

        if (msg.type === 'message:deleted' && typeof msg.id === 'string') {
          setMessages((prev) => prev.filter((m) => m.id !== msg.id));
          return;
        }

        if (msg.type === 'room:cleared') {
          setMessages([]);
          return;
        }

        if (msg.type === 'peer:typing' && msg.seat !== currentSession.seat) {
          setPeerTyping(Boolean(msg.isTyping));
          return;
        }

        // WebRTC Voice Call Signaling
        if (msg.type === 'call:offer' && msg.sdp) {
          incomingOfferRef.current = msg.sdp as RTCSessionDescriptionInit;
          pendingIceRef.current = [];
          setCallError(null);
          setCallState('incoming');
          ws.send(JSON.stringify({ type: 'call:ringing' }));
          return;
        }

        if (msg.type === 'call:ringing') {
          setCallState((curr) => (curr === 'calling' ? 'ringing' : curr));
          return;
        }

        if (msg.type === 'call:answer' && msg.sdp && pcRef.current) {
          try {
            await pcRef.current.setRemoteDescription(
              new RTCSessionDescription(msg.sdp as RTCSessionDescriptionInit),
            );
            for (const cand of pendingIceRef.current) {
              await pcRef.current.addIceCandidate(new RTCIceCandidate(cand)).catch(() => {});
            }
            pendingIceRef.current = [];
            setCallState('connected');
          } catch {
            cleanupCall();
            setCallError('Could not connect voice call audio.');
          }
          return;
        }

        if (msg.type === 'call:ice' && msg.candidate) {
          const candidate = msg.candidate as RTCIceCandidateInit;
          if (pcRef.current && pcRef.current.remoteDescription) {
            await pcRef.current.addIceCandidate(new RTCIceCandidate(candidate)).catch(() => {});
          } else {
            pendingIceRef.current.push(candidate);
          }
          return;
        }

        if (msg.type === 'call:decline' || msg.type === 'call:hangup') {
          cleanupCall();
          return;
        }
      };

      ws.onclose = (ev) => {
        if (cancelled) return;
        wsRef.current = null;
        if (ev.code === 4001 || ev.code === 4002) {
          cleanupCall();
          setSocketStatus('disconnected');
          setSession(null);
          setSendError(
            ev.code === 4002
              ? 'Your seat was opened in another tab or device.'
              : 'Session expired. Please unlock again.',
          );
          void loadRoomAndTryAutoRestore(currentSessionOrRouteRoomId(), route.memberId);
          return;
        }
        setSocketStatus('reconnecting');
        attempt += 1;
        const delayMs = Math.min(8000, 800 * Math.pow(1.6, attempt));
        reconnectTimer = window.setTimeout(connect, delayMs);
      };

      function currentSessionOrRouteRoomId() {
        return sessionRef.current?.roomId || route.roomId || '';
      }
    };

    connect();

    return () => {
      cancelled = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      if (wsRef.current) {
        wsRef.current.close();
        wsRef.current = null;
      }
      setSocketStatus('disconnected');
    };
  }, [
    session,
    route.roomId,
    route.memberId,
    cleanupCall,
    decryptSeatsList,
    decryptSingleRecord,
    syncFullRoomState,
    loadRoomAndTryAutoRestore,
  ]);

  useEffect(() => {
    timelineEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages.length, peerTyping]);

  // WebRTC Peer Connection Setup
  const createPeerConnection = useCallback(
    (stream: MediaStream) => {
      const pc = new RTCPeerConnection(RTC_CONFIG);

      stream.getAudioTracks().forEach((track) => {
        pc.addTrack(track, stream);
      });

      const outboundStream = new MediaStream();
      setRemoteStream(outboundStream);

      pc.ontrack = (ev) => {
        const incomingTracks = ev.streams[0]?.getAudioTracks() ?? [ev.track];
        incomingTracks.forEach((track) => {
          if (!outboundStream.getTracks().some((t) => t.id === track.id)) {
            outboundStream.addTrack(track);
          }
        });
        setRemoteStream(new MediaStream(outboundStream.getTracks()));
        setRemoteTrackTick((t) => t + 1);
      };

      pc.onicecandidate = (ev) => {
        if (ev.candidate) {
          sendWsSignal({ type: 'call:ice', candidate: ev.candidate.toJSON() });
        }
      };

      pc.oniceconnectionstatechange = () => {
        if (pc.iceConnectionState === 'connected' || pc.iceConnectionState === 'completed') {
          setCallState('connected');
        } else if (pc.iceConnectionState === 'failed') {
          cleanupCall();
          setCallError('Voice call connection failed across networks.');
        }
      };

      pc.onconnectionstatechange = () => {
        if (pc.connectionState === 'connected') {
          setCallState('connected');
        } else if (
          pc.connectionState === 'failed' ||
          pc.connectionState === 'closed'
        ) {
          cleanupCall();
        }
      };

      pcRef.current = pc;
      return pc;
    },
    [cleanupCall, sendWsSignal],
  );

  const peerSeat = useMemo(() => {
    if (!session) return undefined;
    return seats.find((s) => s.seat !== session.seat);
  }, [seats, session]);

  const handleStartCall = async () => {
    if (!session || callState !== 'idle') return;
    setCallError(null);

    if (!peerSeat?.online) {
      setCallError('Your friend is offline right now. Leave a voice note or message instead.');
      return;
    }
    if (!navigator.mediaDevices?.getUserMedia || typeof RTCPeerConnection === 'undefined') {
      setCallError('Voice calls are not supported in this browser.');
      return;
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });
      localStreamRef.current = stream;
      const pc = createPeerConnection(stream);
      const offer = await pc.createOffer({ offerToReceiveAudio: true });
      await pc.setLocalDescription(offer);
      setCallState('calling');
      sendWsSignal({
        type: 'call:offer',
        sdp: pc.localDescription,
        callerName: session.displayName,
      });
    } catch {
      cleanupCall();
      setCallError('Microphone permission is required to place a voice call.');
    }
  };

  const handleAcceptCall = async () => {
    if (!incomingOfferRef.current) return;
    setCallError(null);

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });
      localStreamRef.current = stream;
      const pc = createPeerConnection(stream);
      await pc.setRemoteDescription(new RTCSessionDescription(incomingOfferRef.current));
      for (const cand of pendingIceRef.current) {
        await pc.addIceCandidate(new RTCIceCandidate(cand)).catch(() => {});
      }
      pendingIceRef.current = [];
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      sendWsSignal({ type: 'call:answer', sdp: pc.localDescription });
      setCallState('connected');
    } catch {
      sendWsSignal({ type: 'call:decline' });
      cleanupCall();
      setCallError('Microphone access was denied.');
    }
  };

  const handleDeclineCall = () => {
    sendWsSignal({ type: 'call:decline' });
    cleanupCall();
  };

  const handleHangupCall = () => {
    sendWsSignal({ type: 'call:hangup' });
    cleanupCall();
  };

  const handleToggleMute = () => {
    const stream = localStreamRef.current;
    if (!stream) return;
    const nextMuted = !callMuted;
    stream.getAudioTracks().forEach((track) => {
      track.enabled = !nextMuted;
    });
    setCallMuted(nextMuted);
  };

  // Messaging & High-Speed Binary Photo Upload
  const handleDraftChange = (value: string) => {
    setDraft(value);
    sendWsSignal({ type: 'typing', isTyping: value.trim().length > 0 });
    if (typingTimeoutRef.current) clearTimeout(typingTimeoutRef.current);
    if (value.trim().length > 0) {
      typingTimeoutRef.current = window.setTimeout(
        () => sendWsSignal({ type: 'typing', isTyping: false }),
        2000,
      );
    }
  };

  const handlePickImage = async (file: File) => {
    setSendError(null);
    try {
      const prepared = await prepareImageForEncryption(file);
      if (pendingImage) {
        URL.revokeObjectURL(pendingImage.previewUrl);
      }
      setPendingImage(prepared);
    } catch (err) {
      setSendError(err instanceof Error ? err.message : 'Could not prepare image.');
    }
  };

  const handleCancelPendingImage = () => {
    if (pendingImage) {
      URL.revokeObjectURL(pendingImage.previewUrl);
      setPendingImage(null);
    }
  };

  const handleSend = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (!session || sending) return;

    if (pendingImage) {
      setSendError(null);
      setSending(true);
      sendWsSignal({ type: 'typing', isTyping: false });

      const caption = draft.trim();
      const imageCopy = pendingImage;
      const currentReply = replyTarget || undefined;
      const id = crypto.randomUUID();
      const createdAt = Date.now();

      const optimistic: DecryptedImageMessage = {
        id,
        seat: session.seat,
        kind: 'image',
        senderName: session.displayName,
        mimeType: imageCopy.mimeType,
        width: imageCopy.width,
        height: imageCopy.height,
        caption,
        thumbBytes: imageCopy.thumbBytes,
        imageBytes: imageCopy.bytes,
        replyTo: currentReply,
        createdAt,
        pending: true,
      };

      setPendingImage(null);
      setDraft('');
      setReplyTarget(null);
      setMessages((prev) => [...prev, optimistic]);

      try {
        // 1. Encrypt image binary directly (zero base64 overhead) and upload as raw octet-stream
        const { ivBase64: mediaIv, encryptedBytes } = await encryptBinaryBytes(
          session.cryptoKey,
          imageCopy.bytes,
        );
        const bodySlice = new Uint8Array(encryptedBytes.byteLength);
        bodySlice.set(encryptedBytes);

        const mediaRes = await fetch(
          `/api/rooms/${encodeURIComponent(session.roomId)}/media`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/octet-stream',
              'X-Media-Iv': mediaIv,
              'X-Requested-With': 'CipherTwo',
              Authorization: `Bearer ${session.token}`,
            },
            body: bodySlice.buffer,
          },
        );
        if (!mediaRes.ok) throw new Error('Media upload failed');
        const { mediaId } = (await mediaRes.json()) as { mediaId: string };

        // 2. Send compact encrypted message pointer + instant blurred micro-thumbnail (<1KB)
        const encryptedMeta = await encryptJson(session.cryptoKey, {
          senderName: session.displayName,
          mimeType: imageCopy.mimeType,
          width: imageCopy.width,
          height: imageCopy.height,
          caption,
          mediaId,
          mediaIv,
          thumbBase64:
            imageCopy.thumbBytes.byteLength > 0
              ? bytesToBase64(imageCopy.thumbBytes)
              : undefined,
          replyTo: currentReply,
        });

        const msgRes = await fetch(
          `/api/rooms/${encodeURIComponent(session.roomId)}/messages`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'X-Requested-With': 'CipherTwo',
              Authorization: `Bearer ${session.token}`,
            },
            body: JSON.stringify({
              id,
              kind: 'image',
              iv: encryptedMeta.iv,
              ciphertext: encryptedMeta.ciphertext,
            }),
          },
        );

        if (!msgRes.ok) throw new Error('Message store failed');
        const data = (await msgRes.json()) as { message: EncryptedMessageRecord };
        URL.revokeObjectURL(imageCopy.previewUrl);

        setMessages((prev) =>
          prev.map((m) =>
            m.id === id && m.kind === 'image'
              ? { ...m, mediaId, mediaIv, createdAt: data.message.createdAt, pending: false }
              : m,
          ),
        );
      } catch {
        setMessages((prev) => prev.filter((m) => m.id !== id));
        setPendingImage(imageCopy);
        setDraft(caption);
        setSendError('Could not encrypt and send photo. Please try again.');
      } finally {
        setSending(false);
      }
      return;
    }

    const text = draft.trim();
    if (!text) return;

    setSendError(null);
    setSending(true);
    sendWsSignal({ type: 'typing', isTyping: false });

    const currentReply = replyTarget || undefined;
    const id = crypto.randomUUID();
    const createdAt = Date.now();
    const optimistic: DecryptedMessage = {
      id,
      seat: session.seat,
      kind: 'text',
      senderName: session.displayName,
      text,
      replyTo: currentReply,
      createdAt,
      pending: true,
    };

    setDraft('');
    setReplyTarget(null);
    setMessages((prev) => [...prev, optimistic]);

    try {
      const encrypted = await encryptJson(session.cryptoKey, {
        text,
        senderName: session.displayName,
        replyTo: currentReply,
      });

      const res = await fetch(`/api/rooms/${encodeURIComponent(session.roomId)}/messages`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'CipherTwo',
          Authorization: `Bearer ${session.token}`,
        },
        body: JSON.stringify({
          id,
          kind: 'text',
          iv: encrypted.iv,
          ciphertext: encrypted.ciphertext,
        }),
      });

      if (!res.ok) throw new Error('Failed to send message');

      const data = (await res.json()) as { message: EncryptedMessageRecord };
      setMessages((prev) =>
        prev.map((m) =>
          m.id === id ? { ...m, createdAt: data.message.createdAt, pending: false } : m,
        ),
      );
    } catch {
      setMessages((prev) => prev.filter((m) => m.id !== id));
      setDraft(text);
      setSendError('Could not encrypt and send message. Please try again.');
    } finally {
      setSending(false);
    }
  };

  const handleSendVoice = async (payload: {
    audioBytes: Uint8Array;
    mimeType: string;
    durationMs: number;
    peaks: number[];
  }) => {
    if (!session) return;
    setSendError(null);

    const currentReply = replyTarget || undefined;
    const id = crypto.randomUUID();
    const optimistic: DecryptedMessage = {
      id,
      seat: session.seat,
      kind: 'voice',
      senderName: session.displayName,
      mimeType: payload.mimeType,
      durationMs: payload.durationMs,
      peaks: payload.peaks,
      audioBytes: payload.audioBytes,
      replyTo: currentReply,
      createdAt: Date.now(),
      pending: true,
    };

    setRecordingVoice(false);
    setReplyTarget(null);
    setMessages((prev) => [...prev, optimistic]);

    try {
      const encrypted = await encryptVoiceNote(
        session.cryptoKey,
        {
          senderName: session.displayName,
          mimeType: payload.mimeType,
          durationMs: payload.durationMs,
          peaks: payload.peaks,
          replyTo: currentReply,
        },
        payload.audioBytes,
      );

      const res = await fetch(`/api/rooms/${encodeURIComponent(session.roomId)}/messages`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'CipherTwo',
          Authorization: `Bearer ${session.token}`,
        },
        body: JSON.stringify({
          id,
          kind: 'voice',
          iv: encrypted.iv,
          ciphertext: encrypted.ciphertext,
        }),
      });

      if (!res.ok) throw new Error('Failed to upload voice note');

      const data = (await res.json()) as { message: EncryptedMessageRecord };
      setMessages((prev) =>
        prev.map((m) =>
          m.id === id ? { ...m, createdAt: data.message.createdAt, pending: false } : m,
        ),
      );
    } catch {
      setMessages((prev) => prev.filter((m) => m.id !== id));
      setSendError('Could not send encrypted voice note.');
    }
  };

  const handleDeleteMessage = async (id: string) => {
    if (!session) return;
    try {
      const res = await fetch(
        `/api/rooms/${encodeURIComponent(session.roomId)}/messages/${encodeURIComponent(id)}`,
        {
          method: 'DELETE',
          headers: {
            'X-Requested-With': 'CipherTwo',
            Authorization: `Bearer ${session.token}`,
          },
        },
      );
      if (res.ok) {
        setMessages((prev) => prev.filter((m) => m.id !== id));
      }
    } catch {
      setSendError('Could not delete message.');
    }
  };

  const handleCopyText = async (id: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(id);
      setTimeout(() => setCopiedId((curr) => (curr === id ? null : curr)), 1800);
    } catch {
      // Ignore clipboard failure
    }
  };

  const handleUpdateDisplayName = async (nextName: string) => {
    if (!session) return;
    const encryptedLabel = await encryptJson(session.cryptoKey, { name: nextName });
    const res = await fetch(
      `/api/rooms/${encodeURIComponent(session.roomId)}/seat-label`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'CipherTwo',
          Authorization: `Bearer ${session.token}`,
        },
        body: JSON.stringify(encryptedLabel),
      },
    );
    if (res.ok) {
      const data = (await res.json()) as { seats: SeatRecord[] };
      const decodedSeats = await decryptSeatsList(data.seats, session.cryptoKey);
      setSeats(decodedSeats);
      setSession((prev) => (prev ? { ...prev, displayName: nextName } : prev));
    }
  };

  const handleClearHistory = async () => {
    if (!session) return;
    const res = await fetch(`/api/rooms/${encodeURIComponent(session.roomId)}/clear`, {
      method: 'POST',
      headers: {
        'X-Requested-With': 'CipherTwo',
        Authorization: `Bearer ${session.token}`,
      },
    });
    if (res.ok) {
      setMessages([]);
    }
  };

  const handleLockVault = async () => {
    const active = session;
    cleanupCall();
    wsRef.current?.close();
    wsRef.current = null;
    setSession(null);
    setMessages([]);
    setSeats([]);
    setDraft('');
    setRecordingVoice(false);
    handleCancelPendingImage();
    setReplyTarget(null);
    setMenuOpen(false);

    if (active) {
      await deleteDeviceKeyRecord(active.roomId, active.memberId);
      await fetch(`/api/rooms/${encodeURIComponent(active.roomId)}/logout`, {
        method: 'POST',
        headers: { 'X-Requested-With': 'CipherTwo' },
      }).catch(() => {});
      void loadRoomAndTryAutoRestore(active.roomId, active.memberId);
    }
  };

  const filteredMessages = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return messages;
    return messages.filter((msg) => {
      if (msg.kind === 'text') {
        return msg.text.toLowerCase().includes(q) || msg.senderName.toLowerCase().includes(q);
      }
      if (msg.kind === 'image') {
        return msg.caption.toLowerCase().includes(q) || msg.senderName.toLowerCase().includes(q);
      }
      return msg.senderName.toLowerCase().includes(q) || 'voice note'.includes(q);
    });
  }, [messages, searchQuery]);

  if (bootstrapping && !session) {
    return (
      <div className="min-h-screen bg-slate-50 dark:bg-[#0B141A] flex items-center justify-center p-6">
        <div className="w-full max-w-md space-y-4">
          <div className="h-8 w-36 rounded-lg bg-slate-200 dark:bg-slate-800 animate-pulse" />
          <div className="h-64 w-full rounded-2xl bg-slate-200 dark:bg-slate-800/70 animate-pulse" />
        </div>
      </div>
    );
  }

  if (!session) {
    return (
      <AuthGate
        routeRoomId={route.roomId}
        routeMemberId={route.memberId}
        roomMeta={roomMeta}
        roomNotFound={roomNotFound}
        theme={theme}
        onToggleTheme={() => setTheme((t) => (t === 'dark' ? 'light' : 'dark'))}
        onNavigateHome={navigateHome}
        onNavigateToUrl={navigateToUrl}
        onUnlocked={(unlocked) => void handleUnlocked(unlocked)}
      />
    );
  }

  const peerDisplayName = peerSeat?.name || 'Friend';
  const peerInitial = (peerDisplayName.trim()[0] || 'F').toUpperCase();
  const peerStatusText = peerTyping
    ? 'typing...'
    : peerSeat?.online
      ? 'online'
      : peerSeat?.claimed
        ? 'offline · encrypted'
        : 'waiting for friend';

  return (
    <div className="h-dvh flex flex-col bg-[#EFEAE2] dark:bg-[#0B141A] text-slate-900 dark:text-[#E9EDEF] overflow-hidden">
      {/* Clean Minimal WhatsApp-Style Header */}
      <header className="h-14 shrink-0 bg-white dark:bg-[#202C33] border-b border-slate-200/80 dark:border-white/5 px-3 sm:px-5 flex items-center justify-between gap-3 z-20">
        <div className="flex items-center gap-2.5 min-w-0">
          <button
            type="button"
            onClick={() => void handleLockVault()}
            aria-label="Lock chat"
            title="Lock chat"
            className="min-w-[40px] min-h-[40px] rounded-full hover:bg-slate-100 dark:hover:bg-white/10 text-slate-600 dark:text-slate-300 flex items-center justify-center shrink-0 cursor-pointer"
          >
            <Lock className="w-4 h-4" />
          </button>

          <div className="relative shrink-0">
            <div className="w-9 h-9 rounded-full bg-[#00A884] text-white flex items-center justify-center text-sm font-semibold">
              {peerInitial}
            </div>
            {peerSeat?.online && (
              <span
                className="absolute bottom-0 right-0 w-2.5 h-2.5 rounded-full bg-emerald-400 ring-2 ring-white dark:ring-[#202C33]"
                aria-hidden="true"
              />
            )}
          </div>

          <div className="min-w-0">
            <h1 className="text-[15px] font-semibold leading-tight text-slate-900 dark:text-white truncate">
              {peerDisplayName}
            </h1>
            <p className="text-xs text-slate-500 dark:text-[#8696A0] truncate leading-tight">
              {socketStatus === 'reconnecting' ? 'reconnecting...' : peerStatusText}
            </p>
          </div>
        </div>

        <div className="flex items-center gap-1 shrink-0 relative">
          <button
            type="button"
            onClick={() => void handleStartCall()}
            aria-label="Start encrypted voice call"
            title="Voice call"
            className="min-w-[42px] min-h-[42px] rounded-full hover:bg-slate-100 dark:hover:bg-white/10 text-slate-700 dark:text-slate-200 flex items-center justify-center cursor-pointer"
          >
            <Phone className="w-5 h-5" />
          </button>

          <button
            type="button"
            onClick={() => {
              setSearchOpen((prev) => !prev);
              if (searchOpen) setSearchQuery('');
            }}
            aria-label="Search messages"
            title="Search"
            className="min-w-[42px] min-h-[42px] rounded-full hover:bg-slate-100 dark:hover:bg-white/10 text-slate-700 dark:text-slate-200 flex items-center justify-center cursor-pointer"
          >
            <Search className="w-5 h-5" />
          </button>

          <button
            type="button"
            onClick={() => setMenuOpen((prev) => !prev)}
            aria-label="Chat menu"
            aria-expanded={menuOpen}
            className="min-w-[42px] min-h-[42px] rounded-full hover:bg-slate-100 dark:hover:bg-white/10 text-slate-700 dark:text-slate-200 flex items-center justify-center cursor-pointer"
          >
            <MoreVertical className="w-5 h-5" />
          </button>

          {menuOpen && (
            <>
              <div className="fixed inset-0 z-30" onClick={() => setMenuOpen(false)} />
              <div className="absolute right-0 top-12 z-40 w-60 rounded-xl bg-white dark:bg-[#233138] border border-slate-200 dark:border-white/10 shadow-lg py-1.5 text-sm">
                <button
                  type="button"
                  onClick={() => {
                    setMenuOpen(false);
                    setInfoModalOpen(true);
                  }}
                  className="w-full px-4 py-2.5 text-left hover:bg-slate-100 dark:hover:bg-white/5 flex items-center gap-3 text-slate-800 dark:text-slate-100 cursor-pointer"
                >
                  <Link2 className="w-4 h-4 text-slate-500 dark:text-slate-400" />
                  <span>Links &amp; change password</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setTheme((t) => (t === 'dark' ? 'light' : 'dark'));
                    setMenuOpen(false);
                  }}
                  className="w-full px-4 py-2.5 text-left hover:bg-slate-100 dark:hover:bg-white/5 flex items-center gap-3 text-slate-800 dark:text-slate-100 cursor-pointer"
                >
                  {theme === 'dark' ? (
                    <Sun className="w-4 h-4 text-slate-500 dark:text-slate-400" />
                  ) : (
                    <Moon className="w-4 h-4 text-slate-500 dark:text-slate-400" />
                  )}
                  <span>{theme === 'dark' ? 'Light theme' : 'Dark theme'}</span>
                </button>
                <button
                  type="button"
                  onClick={() => void handleLockVault()}
                  className="w-full px-4 py-2.5 text-left hover:bg-slate-100 dark:hover:bg-white/5 flex items-center gap-3 text-red-600 dark:text-red-400 cursor-pointer"
                >
                  <Lock className="w-4 h-4" />
                  <span>Lock &amp; sign out</span>
                </button>
              </div>
            </>
          )}
        </div>
      </header>

      {searchOpen && (
        <div className="shrink-0 bg-white dark:bg-[#111B21] border-b border-slate-200 dark:border-white/10 px-4 py-2">
          <div className="max-w-3xl mx-auto flex items-center gap-2">
            <Search className="w-4 h-4 text-slate-400 shrink-0" />
            <input
              type="search"
              autoFocus
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search encrypted messages..."
              className="flex-1 bg-transparent text-sm text-slate-900 dark:text-white placeholder:text-slate-400 focus:outline-none"
            />
            <button
              type="button"
              onClick={() => {
                setSearchQuery('');
                setSearchOpen(false);
              }}
              aria-label="Close search"
              className="p-1 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>
      )}

      {noticeBanner && (
        <div className="px-4 py-2 bg-emerald-600/10 border-b border-emerald-500/20 flex items-center justify-between gap-3 text-xs text-emerald-800 dark:text-emerald-200">
          <span>{noticeBanner}</span>
          <button
            type="button"
            onClick={() => setNoticeBanner(null)}
            className="font-semibold hover:underline shrink-0 cursor-pointer"
          >
            Dismiss
          </button>
        </div>
      )}

      <VoiceCallBar
        callState={callState}
        peerName={peerDisplayName}
        muted={callMuted}
        remoteStream={remoteStream}
        remoteTrackTick={remoteTrackTick}
        error={callError}
        onAccept={() => void handleAcceptCall()}
        onDecline={handleDeclineCall}
        onHangup={handleHangupCall}
        onToggleMute={handleToggleMute}
        onDismissError={() => setCallError(null)}
      />

      <main
        className="flex-1 overflow-y-auto px-3 sm:px-6 py-4"
        onDragOver={(e) => e.preventDefault()}
        onDrop={(e) => {
          e.preventDefault();
          const file = e.dataTransfer.files?.[0];
          if (file && file.type.startsWith('image/')) {
            void handlePickImage(file);
          }
        }}
      >
        <div className="max-w-3xl mx-auto space-y-2.5">
          {filteredMessages.length === 0 ? (
            <div className="py-16 text-center space-y-3">
              <div className="inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-white/90 dark:bg-[#182229] text-xs text-slate-600 dark:text-[#8696A0] shadow-2xs">
                <ShieldCheck className="w-4 h-4 text-[#00A884] shrink-0" />
                <span>
                  {messages.length === 0
                    ? 'Messages, photos, and voice notes are end-to-end encrypted.'
                    : 'No messages match your search.'}
                </span>
              </div>
              {messages.length === 0 && (
                <div>
                  <button
                    type="button"
                    onClick={() => setInfoModalOpen(true)}
                    className="text-xs font-medium text-emerald-700 dark:text-emerald-400 hover:underline cursor-pointer"
                  >
                    Share invite link or change password
                  </button>
                </div>
              )}
            </div>
          ) : (
            filteredMessages.map((msg, idx) => {
              const isOwn = msg.seat === session.seat;
              const prev = idx > 0 ? filteredMessages[idx - 1] : null;
              const currentHeading = formatDateHeading(msg.createdAt);
              const prevHeading = prev ? formatDateHeading(prev.createdAt) : null;
              const showDateDivider = currentHeading !== prevHeading;
              const seenByPeer =
                isOwn && !msg.pending && (peerSeat?.online || peerSeenAt >= msg.createdAt);

              return (
                <React.Fragment key={msg.id}>
                  {showDateDivider && (
                    <div className="flex justify-center py-2">
                      <span className="px-3 py-1 rounded-lg bg-white/90 dark:bg-[#182229] text-[11px] font-medium text-slate-600 dark:text-[#8696A0] shadow-2xs">
                        {currentHeading}
                      </span>
                    </div>
                  )}

                  <div className={`flex ${isOwn ? 'justify-end' : 'justify-start'}`}>
                    <div
                      className={`group relative max-w-[85%] sm:max-w-[72%] rounded-2xl px-3 py-2 shadow-2xs ${
                        msg.decryptionError
                          ? 'bg-red-500/15 border border-red-500/30 text-red-800 dark:text-red-200'
                          : isOwn
                            ? 'bg-[#D9FDD3] dark:bg-[#005C4B] text-[#111B21] dark:text-[#E9EDEF] rounded-tr-xs'
                            : 'bg-white dark:bg-[#202C33] text-[#111B21] dark:text-[#E9EDEF] rounded-tl-xs'
                      }`}
                    >
                      {msg.replyTo && (
                        <div
                          className={`mb-1.5 px-2.5 py-1.5 rounded-lg text-xs ${
                            isOwn
                              ? 'bg-black/6 dark:bg-black/20'
                              : 'bg-slate-100 dark:bg-[#111B21]/70'
                          }`}
                        >
                          <p className="font-semibold text-emerald-700 dark:text-emerald-400 truncate">
                            {msg.replyTo.senderName}
                          </p>
                          <p className="text-slate-600 dark:text-slate-300 truncate">
                            {msg.replyTo.preview}
                          </p>
                        </div>
                      )}

                      {msg.kind === 'text' && (
                        <p className="text-[14.5px] leading-snug whitespace-pre-wrap break-words">
                          {msg.text}
                        </p>
                      )}

                      {msg.kind === 'voice' && !msg.decryptionError && (
                        <VoicePlayer
                          audioBytes={msg.audioBytes}
                          mimeType={msg.mimeType}
                          durationMs={msg.durationMs}
                          peaks={msg.peaks}
                          senderName={isOwn ? session.displayName : msg.senderName}
                          isOwn={isOwn}
                        />
                      )}

                      {msg.kind === 'image' && !msg.decryptionError && (
                        <ImageBubble
                          roomId={session.roomId}
                          token={session.token}
                          cryptoKey={session.cryptoKey}
                          mediaId={msg.mediaId}
                          mediaIv={msg.mediaIv}
                          mimeType={msg.mimeType}
                          width={msg.width}
                          height={msg.height}
                          caption={msg.caption}
                          thumbBytes={msg.thumbBytes}
                          initialImageBytes={msg.imageBytes}
                          onDecoded={(bytes) => {
                            setMessages((prev) =>
                              prev.map((item) =>
                                item.id === msg.id && item.kind === 'image'
                                  ? { ...item, imageBytes: bytes }
                                  : item,
                              ),
                            );
                          }}
                          onOpenLightbox={(bytes) =>
                            setLightboxImage({
                              bytes,
                              mimeType: msg.mimeType,
                              caption: msg.caption,
                              senderName: isOwn ? 'You' : msg.senderName,
                            })
                          }
                        />
                      )}

                      {msg.decryptionError && (
                        <p className="text-xs">
                          {msg.kind === 'image'
                            ? msg.caption
                            : msg.kind === 'text'
                              ? msg.text
                              : 'Unable to decrypt voice note.'}
                        </p>
                      )}

                      <div className="mt-1 flex items-center justify-end gap-2">
                        {!msg.pending && (
                          <div className="flex items-center gap-1.5 opacity-70 sm:opacity-0 sm:group-hover:opacity-100 focus-within:opacity-100 transition-opacity mr-auto">
                            <button
                              type="button"
                              onClick={() => setReplyTarget(buildReplyPreview(msg, isOwn))}
                              aria-label="Reply"
                              className="p-1 rounded hover:bg-black/5 dark:hover:bg-white/10 text-slate-500 dark:text-slate-300 cursor-pointer"
                            >
                              <CornerUpLeft className="w-3 h-3" />
                            </button>
                            {msg.kind === 'text' && !msg.decryptionError && (
                              <button
                                type="button"
                                onClick={() => void handleCopyText(msg.id, msg.text)}
                                aria-label="Copy text"
                                className="p-1 rounded hover:bg-black/5 dark:hover:bg-white/10 text-slate-500 dark:text-slate-300 cursor-pointer"
                              >
                                {copiedId === msg.id ? (
                                  <Check className="w-3 h-3 text-emerald-600" />
                                ) : (
                                  <Copy className="w-3 h-3" />
                                )}
                              </button>
                            )}
                            {isOwn && (
                              <button
                                type="button"
                                onClick={() => void handleDeleteMessage(msg.id)}
                                aria-label="Delete message"
                                className="p-1 rounded hover:bg-black/5 dark:hover:bg-white/10 text-slate-500 dark:text-slate-300 cursor-pointer"
                              >
                                <Trash2 className="w-3 h-3" />
                              </button>
                            )}
                          </div>
                        )}

                        <span
                          className={`text-[11px] font-mono tabular-nums ${
                            isOwn
                              ? 'text-[#667781] dark:text-[#99BEB7]'
                              : 'text-[#667781] dark:text-[#8696A0]'
                          }`}
                        >
                          {formatTime(msg.createdAt)}
                        </span>

                        {isOwn && (
                          <CheckCheck
                            className={`w-3.5 h-3.5 ${
                              msg.pending
                                ? 'text-slate-400'
                                : seenByPeer
                                  ? 'text-[#53BDEB]'
                                  : 'text-[#667781] dark:text-[#99BEB7]'
                            }`}
                          />
                        )}
                      </div>
                    </div>
                  </div>
                </React.Fragment>
              );
            })
          )}

          <div ref={timelineEndRef} />
        </div>
      </main>

      <footer className="shrink-0 px-2.5 sm:px-4 pb-2.5 pt-1.5 bg-[#EFEAE2] dark:bg-[#0B141A]">
        <div className="max-w-3xl mx-auto space-y-2">
          {sendError && (
            <div className="flex items-center justify-between gap-2 px-3.5 py-2 rounded-xl bg-red-500/15 border border-red-500/30 text-xs text-red-800 dark:text-red-200">
              <span>{sendError}</span>
              <button
                type="button"
                onClick={() => setSendError(null)}
                className="font-semibold hover:underline cursor-pointer"
              >
                Dismiss
              </button>
            </div>
          )}

          {replyTarget && (
            <div className="flex items-center justify-between gap-3 px-3.5 py-2 rounded-2xl bg-white dark:bg-[#202C33] shadow-2xs">
              <div className="min-w-0">
                <p className="text-xs font-semibold text-emerald-700 dark:text-emerald-400 truncate">
                  Replying to {replyTarget.senderName}
                </p>
                <p className="text-xs text-slate-600 dark:text-slate-300 truncate">
                  {replyTarget.preview}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setReplyTarget(null)}
                aria-label="Cancel reply"
                className="p-1.5 rounded-full hover:bg-slate-100 dark:hover:bg-white/10 text-slate-500 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          )}

          {pendingImage && (
            <div className="flex items-center gap-3 p-2.5 rounded-2xl bg-white dark:bg-[#202C33] shadow-2xs">
              <img
                src={pendingImage.previewUrl}
                alt="Selected photo preview"
                className="w-16 h-16 rounded-xl object-cover shrink-0"
              />
              <div className="flex-1 min-w-0">
                <p className="text-xs font-semibold text-slate-900 dark:text-white">
                  Photo compressed &amp; ready ({Math.max(1, Math.round(pendingImage.bytes.byteLength / 1024))} KB)
                </p>
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  Add a caption or tap send
                </p>
              </div>
              <button
                type="button"
                onClick={handleCancelPendingImage}
                aria-label="Remove selected photo"
                className="min-w-[36px] min-h-[36px] rounded-full hover:bg-slate-100 dark:hover:bg-white/10 text-slate-500 flex items-center justify-center shrink-0 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          )}

          {recordingVoice ? (
            <VoiceRecorder
              onCancel={() => setRecordingVoice(false)}
              onSendVoice={handleSendVoice}
            />
          ) : (
            <form onSubmit={handleSend} className="flex items-end gap-2">
              <input
                ref={fileInputRef}
                type="file"
                accept="image/*"
                className="hidden"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  e.target.value = '';
                  if (file) void handlePickImage(file);
                }}
              />

              <div className="flex-1 flex items-end gap-1.5 px-3 py-1 rounded-[24px] bg-white dark:bg-[#202C33] shadow-2xs min-h-[46px]">
                <textarea
                  rows={1}
                  value={draft}
                  onChange={(e) => handleDraftChange(e.target.value)}
                  onPaste={(e) => {
                    const imgFile = Array.from(e.clipboardData.files).find((f) =>
                      f.type.startsWith('image/'),
                    );
                    if (imgFile) {
                      e.preventDefault();
                      void handlePickImage(imgFile);
                    }
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.shiftKey) {
                      e.preventDefault();
                      void handleSend();
                    }
                  }}
                  placeholder={pendingImage ? 'Add a caption...' : 'Message'}
                  className="flex-1 max-h-28 py-2.5 pl-1 bg-transparent text-[15px] text-slate-900 dark:text-white placeholder:text-slate-400 dark:placeholder:text-[#8696A0] focus:outline-none resize-none leading-snug"
                />

                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  aria-label="Upload encrypted photo"
                  title="Send photo"
                  className="min-w-[40px] min-h-[40px] mb-0.5 rounded-full hover:bg-slate-100 dark:hover:bg-white/10 text-slate-500 dark:text-[#8696A0] flex items-center justify-center shrink-0 cursor-pointer"
                >
                  <Camera className="w-5 h-5" />
                </button>
              </div>

              {draft.trim().length > 0 || pendingImage ? (
                <button
                  type="submit"
                  disabled={sending}
                  aria-label="Send encrypted message"
                  className="w-[46px] h-[46px] rounded-full bg-[#00A884] hover:bg-[#009474] disabled:opacity-60 text-white flex items-center justify-center shrink-0 transition-colors cursor-pointer"
                >
                  <Send className="w-5 h-5 ml-0.5" />
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => setRecordingVoice(true)}
                  aria-label="Record encrypted voice note"
                  className="w-[46px] h-[46px] rounded-full bg-[#00A884] hover:bg-[#009474] text-white flex items-center justify-center shrink-0 transition-colors cursor-pointer"
                >
                  <Mic className="w-5 h-5" />
                </button>
              )}
            </form>
          )}
        </div>
      </footer>

      {lightboxImage && (
        <ImageLightbox
          imageBytes={lightboxImage.bytes}
          mimeType={lightboxImage.mimeType}
          caption={lightboxImage.caption}
          senderName={lightboxImage.senderName}
          onClose={() => setLightboxImage(null)}
        />
      )}

      <RoomInfoModal
        open={infoModalOpen}
        onClose={() => setInfoModalOpen(false)}
        roomId={session.roomId}
        memberId={session.memberId}
        token={session.token}
        roomSalt={session.roomSalt}
        seat={session.seat}
        displayName={session.displayName}
        fingerprint={session.fingerprint}
        peerClaimed={Boolean(peerSeat?.claimed)}
        messages={messages}
        onUpdateDisplayName={handleUpdateDisplayName}
        onKeyRotated={(newFingerprint) => {
          setSession((prev) => (prev ? { ...prev, fingerprint: newFingerprint } : prev));
        }}
        onClearHistory={handleClearHistory}
      />
    </div>
  );
}
