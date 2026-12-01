import React, { useEffect, useRef, useState } from 'react';
import { Send, Trash2 } from 'lucide-react';
import { extractWaveformPeaks, pickSupportedAudioMimeType } from '../lib/audio';

interface VoiceRecorderProps {
  onCancel: () => void;
  onSendVoice: (payload: {
    audioBytes: Uint8Array;
    mimeType: string;
    durationMs: number;
    peaks: number[];
  }) => Promise<void>;
}

const MAX_RECORDING_MS = 180_000;

function formatCompactTimer(ms: number): string {
  const totalSeconds = Math.max(0, Math.round(ms / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${String(seconds).padStart(2, '0')}`;
}

export const VoiceRecorder: React.FC<VoiceRecorderProps> = ({ onCancel, onSendVoice }) => {
  const [elapsedMs, setElapsedMs] = useState(0);
  const [levels, setLevels] = useState<number[]>(() => Array(24).fill(0.18));
  const [error, setError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);

  const recorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const chunksRef = useRef<BlobPart[]>([]);
  const startedAtRef = useRef<number>(0);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const rafRef = useRef<number | null>(null);
  const cancelledRef = useRef(false);
  const mimeTypeRef = useRef<string>('audio/webm');

  useEffect(() => {
    let mounted = true;
    let timerId: number | undefined;

    async function startRecording() {
      if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
        setError('Microphone recording is not supported in this browser.');
        return;
      }

      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          audio: {
            echoCancellation: true,
            noiseSuppression: true,
          },
        });
        if (!mounted) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }
        streamRef.current = stream;

        const preferredMime = pickSupportedAudioMimeType();
        const recorder = preferredMime
          ? new MediaRecorder(stream, { mimeType: preferredMime })
          : new MediaRecorder(stream);

        mimeTypeRef.current = recorder.mimeType || preferredMime || 'audio/webm';
        chunksRef.current = [];

        recorder.ondataavailable = (ev) => {
          if (ev.data && ev.data.size > 0) {
            chunksRef.current.push(ev.data);
          }
        };

        recorder.start(200);
        recorderRef.current = recorder;
        startedAtRef.current = Date.now();

        timerId = window.setInterval(() => {
          const elapsed = Date.now() - startedAtRef.current;
          setElapsedMs(elapsed);
          if (elapsed >= MAX_RECORDING_MS) {
            void finishAndSend();
          }
        }, 200);

        const AudioCtx =
          window.AudioContext ||
          (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
        if (AudioCtx) {
          const ctx = new AudioCtx();
          audioCtxRef.current = ctx;
          const source = ctx.createMediaStreamSource(stream);
          const analyser = ctx.createAnalyser();
          analyser.fftSize = 64;
          source.connect(analyser);
          const data = new Uint8Array(analyser.frequencyBinCount);

          const tick = () => {
            if (!mounted) return;
            analyser.getByteFrequencyData(data);
            const sliceSize = Math.max(1, Math.floor(data.length / 24));
            const nextLevels: number[] = [];
            for (let i = 0; i < 24; i += 1) {
              const val = data[Math.min(data.length - 1, i * sliceSize)] ?? 0;
              nextLevels.push(Math.max(0.16, Math.min(1, val / 200)));
            }
            setLevels(nextLevels);
            rafRef.current = requestAnimationFrame(tick);
          };
          rafRef.current = requestAnimationFrame(tick);
        }
      } catch {
        if (mounted) {
          setError('Microphone permission denied. Allow mic access to send voice notes.');
        }
      }
    }

    void startRecording();

    return () => {
      mounted = false;
      cancelledRef.current = true;
      if (timerId) clearInterval(timerId);
      if (rafRef.current) cancelAnimationFrame(rafRef.current);
      if (recorderRef.current && recorderRef.current.state !== 'inactive') {
        recorderRef.current.stop();
      }
      streamRef.current?.getTracks().forEach((t) => t.stop());
      audioCtxRef.current?.close().catch(() => {});
    };
  }, []);

  const stopTracks = () => {
    if (rafRef.current) cancelAnimationFrame(rafRef.current);
    streamRef.current?.getTracks().forEach((t) => t.stop());
    audioCtxRef.current?.close().catch(() => {});
  };

  const handleCancel = () => {
    cancelledRef.current = true;
    if (recorderRef.current && recorderRef.current.state !== 'inactive') {
      recorderRef.current.stop();
    }
    stopTracks();
    onCancel();
  };

  const finishAndSend = async () => {
    if (sending) return;
    const recorder = recorderRef.current;
    if (!recorder || recorder.state === 'inactive') {
      onCancel();
      return;
    }

    setSending(true);
    cancelledRef.current = false;
    const durationFallback = Math.max(500, Date.now() - startedAtRef.current);

    await new Promise<void>((resolve) => {
      recorder.onstop = () => resolve();
      recorder.stop();
    });

    stopTracks();

    if (cancelledRef.current) return;

    const blob = new Blob(chunksRef.current, { type: mimeTypeRef.current });
    if (blob.size < 256) {
      setError('Recording was too short.');
      setSending(false);
      return;
    }

    try {
      const { peaks, durationMs } = await extractWaveformPeaks(blob, durationFallback, 30);
      const buffer = await blob.arrayBuffer();
      await onSendVoice({
        audioBytes: new Uint8Array(buffer),
        mimeType: mimeTypeRef.current,
        durationMs,
        peaks,
      });
    } catch {
      setError('Could not encrypt and send voice note.');
      setSending(false);
    }
  };

  if (error) {
    return (
      <div className="flex items-center justify-between gap-3 px-4 py-2.5 rounded-2xl border border-red-500/30 bg-red-500/10 text-xs text-red-700 dark:text-red-300">
        <span>{error}</span>
        <button
          type="button"
          onClick={onCancel}
          className="px-3 py-1.5 rounded-lg bg-red-600 text-white text-xs font-medium whitespace-nowrap shrink-0 cursor-pointer"
        >
          Dismiss
        </button>
      </div>
    );
  }

  return (
    <div className="flex items-center gap-2.5">
      <div className="flex-1 flex items-center gap-2.5 px-3 py-1.5 rounded-full bg-white dark:bg-[#202C33] border border-slate-200 dark:border-slate-700/70 min-h-[46px]">
        <button
          type="button"
          onClick={handleCancel}
          disabled={sending}
          aria-label="Discard voice recording"
          className="min-w-[38px] min-h-[38px] rounded-full flex items-center justify-center text-slate-500 hover:text-red-500 hover:bg-red-500/10 transition-colors shrink-0 cursor-pointer"
        >
          <Trash2 className="w-4 h-4" />
        </button>

        <span className="w-2 h-2 rounded-full bg-red-500 shrink-0" aria-hidden="true" />
        <span className="font-mono text-xs font-semibold tabular-nums text-slate-800 dark:text-slate-100 shrink-0">
          {formatCompactTimer(elapsedMs)}
        </span>

        <div className="flex-1 flex items-center gap-[3px] h-6 overflow-hidden px-1" aria-hidden="true">
          {levels.map((lvl, idx) => (
            <span
              key={idx}
              className="flex-1 rounded-full bg-emerald-500/80 transition-transform duration-75"
              style={{ height: '100%', transform: `scaleY(${lvl})` }}
            />
          ))}
        </div>
      </div>

      <button
        type="button"
        onClick={() => void finishAndSend()}
        disabled={sending}
        aria-label="Send voice note"
        className="w-[46px] h-[46px] rounded-full bg-[#00A884] hover:bg-[#009474] disabled:opacity-60 text-white flex items-center justify-center shrink-0 transition-colors cursor-pointer"
      >
        <Send className="w-4 h-4 ml-0.5" />
      </button>
    </div>
  );
};
