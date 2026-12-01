import React, { useEffect, useRef, useState } from 'react';
import { Mic, MicOff, Phone, PhoneOff, Volume2 } from 'lucide-react';

export type CallState = 'idle' | 'calling' | 'ringing' | 'incoming' | 'connected';

interface VoiceCallBarProps {
  callState: CallState;
  peerName: string;
  muted: boolean;
  remoteStream: MediaStream | null;
  remoteTrackTick: number;
  error: string | null;
  onAccept: () => void;
  onDecline: () => void;
  onHangup: () => void;
  onToggleMute: () => void;
  onDismissError: () => void;
}

function formatCallTime(seconds: number): string {
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export const VoiceCallBar: React.FC<VoiceCallBarProps> = ({
  callState,
  peerName,
  muted,
  remoteStream,
  remoteTrackTick,
  error,
  onAccept,
  onDecline,
  onHangup,
  onToggleMute,
  onDismissError,
}) => {
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const [elapsedSec, setElapsedSec] = useState(0);
  const [audioBlocked, setAudioBlocked] = useState(false);

  // Bind remoteStream and re-trigger playback whenever a new remote audio track arrives
  useEffect(() => {
    const audioEl = audioRef.current;
    if (!audioEl || !remoteStream) return;

    audioEl.srcObject = remoteStream;
    audioEl.muted = false;
    audioEl.volume = 1;

    const tryPlay = () => {
      audioEl
        .play()
        .then(() => setAudioBlocked(false))
        .catch(() => setAudioBlocked(true));
    };

    if (remoteStream.getAudioTracks().length > 0) {
      tryPlay();
    }

    const onAddTrack = () => tryPlay();
    remoteStream.addEventListener('addtrack', onAddTrack);
    return () => {
      remoteStream.removeEventListener('addtrack', onAddTrack);
    };
  }, [remoteStream, remoteTrackTick, callState]);

  useEffect(() => {
    if (callState !== 'connected') {
      setElapsedSec(0);
      setAudioBlocked(false);
      return;
    }
    const id = window.setInterval(() => {
      setElapsedSec((s) => s + 1);
    }, 1000);
    return () => clearInterval(id);
  }, [callState]);

  const handleResumeAudio = () => {
    const audioEl = audioRef.current;
    if (!audioEl) return;
    audioEl.muted = false;
    audioEl.volume = 1;
    audioEl
      .play()
      .then(() => setAudioBlocked(false))
      .catch(() => setAudioBlocked(true));
  };

  // Always keep the exact same <audio> element mounted so playback gestures & tracks persist
  return (
    <>
      <audio ref={audioRef} autoPlay playsInline className="hidden" />

      {error ? (
        <div className="px-4 py-2 bg-red-500/10 border-b border-red-500/20 flex items-center justify-between gap-3 text-xs text-red-700 dark:text-red-300">
          <span>{error}</span>
          <button
            type="button"
            onClick={onDismissError}
            className="font-semibold hover:underline shrink-0 cursor-pointer"
          >
            Dismiss
          </button>
        </div>
      ) : callState === 'idle' ? null : (
        <div className="bg-[#075E54] dark:bg-[#102A26] text-white px-4 sm:px-6 py-2.5 border-b border-black/10 dark:border-white/10">
          <div className="max-w-3xl mx-auto flex items-center justify-between gap-3">
        <div className="flex items-center gap-3 min-w-0">
          <div className="w-9 h-9 rounded-full bg-white/15 flex items-center justify-center shrink-0">
            <Phone className="w-4 h-4" />
          </div>
          <div className="min-w-0">
            <p className="text-sm font-semibold truncate">{peerName}</p>
            <p className="text-xs text-emerald-100/85 font-mono tabular-nums">
              {callState === 'incoming' && 'Incoming encrypted voice call'}
              {callState === 'calling' && 'Calling...'}
              {callState === 'ringing' && 'Ringing...'}
              {callState === 'connected' && `Voice call · ${formatCallTime(elapsedSec)}`}
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          {audioBlocked && callState === 'connected' && (
            <button
              type="button"
              onClick={handleResumeAudio}
              className="min-h-[38px] px-3 py-1.5 rounded-full bg-amber-400 text-slate-950 text-xs font-semibold flex items-center gap-1.5 cursor-pointer"
            >
              <Volume2 className="w-3.5 h-3.5" />
              <span>Enable speaker</span>
            </button>
          )}

          {callState === 'incoming' ? (
            <>
              <button
                type="button"
                onClick={onDecline}
                aria-label="Decline call"
                className="min-h-[40px] px-3.5 py-2 rounded-full bg-red-600 hover:bg-red-500 text-white text-xs font-semibold flex items-center gap-1.5 cursor-pointer"
              >
                <PhoneOff className="w-3.5 h-3.5" />
                <span>Decline</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  handleResumeAudio();
                  onAccept();
                }}
                aria-label="Accept call"
                className="min-h-[40px] px-4 py-2 rounded-full bg-emerald-500 hover:bg-emerald-400 text-slate-950 text-xs font-semibold flex items-center gap-1.5 cursor-pointer"
              >
                <Phone className="w-3.5 h-3.5" />
                <span>Accept</span>
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                onClick={onToggleMute}
                aria-label={muted ? 'Unmute microphone' : 'Mute microphone'}
                className={`min-w-[40px] min-h-[40px] rounded-full flex items-center justify-center transition-colors cursor-pointer ${
                  muted
                    ? 'bg-white text-slate-900'
                    : 'bg-white/15 hover:bg-white/25 text-white'
                }`}
              >
                {muted ? <MicOff className="w-4 h-4" /> : <Mic className="w-4 h-4" />}
              </button>
              <button
                type="button"
                onClick={onHangup}
                aria-label="End voice call"
                className="min-h-[40px] px-4 py-2 rounded-full bg-red-600 hover:bg-red-500 text-white text-xs font-semibold flex items-center gap-1.5 cursor-pointer"
              >
                <PhoneOff className="w-3.5 h-3.5" />
                <span className="hidden sm:inline">End</span>
              </button>
            </>
          )}
        </div>
      </div>
        </div>
      )}
    </>
  );
};
