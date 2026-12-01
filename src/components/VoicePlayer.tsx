import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Mic, Pause, Play } from 'lucide-react';

interface VoicePlayerProps {
  audioBytes: Uint8Array;
  mimeType: string;
  durationMs: number;
  peaks: number[];
  senderName: string;
  isOwn: boolean;
}

const SPEEDS = [1, 1.5, 2] as const;

function formatCompactDuration(ms: number): string {
  const totalSeconds = Math.max(0, Math.round(ms / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${String(seconds).padStart(2, '0')}`;
}

export const VoicePlayer: React.FC<VoicePlayerProps> = ({
  audioBytes,
  mimeType,
  durationMs,
  peaks,
  senderName,
  isOwn,
}) => {
  const [playing, setPlaying] = useState(false);
  const [currentTimeMs, setCurrentTimeMs] = useState(0);
  const [totalMs, setTotalMs] = useState(durationMs);
  const [speedIdx, setSpeedIdx] = useState(0);
  const audioRef = useRef<HTMLAudioElement | null>(null);

  const objectUrl = useMemo(() => {
    const copy = new Uint8Array(audioBytes.byteLength);
    copy.set(audioBytes);
    const blob = new Blob([copy.buffer], { type: mimeType });
    return URL.createObjectURL(blob);
  }, [audioBytes, mimeType]);

  useEffect(() => {
    return () => {
      URL.revokeObjectURL(objectUrl);
    };
  }, [objectUrl]);

  useEffect(() => {
    const audio = audioRef.current;
    if (!audio) return;

    const onTimeUpdate = () => setCurrentTimeMs(audio.currentTime * 1000);
    const onLoadedMeta = () => {
      if (Number.isFinite(audio.duration) && audio.duration > 0) {
        setTotalMs(Math.round(audio.duration * 1000));
      }
    };
    const onEnded = () => {
      setPlaying(false);
      setCurrentTimeMs(0);
    };
    const onPause = () => setPlaying(false);
    const onPlay = () => setPlaying(true);

    audio.addEventListener('timeupdate', onTimeUpdate);
    audio.addEventListener('loadedmetadata', onLoadedMeta);
    audio.addEventListener('ended', onEnded);
    audio.addEventListener('pause', onPause);
    audio.addEventListener('play', onPlay);

    return () => {
      audio.removeEventListener('timeupdate', onTimeUpdate);
      audio.removeEventListener('loadedmetadata', onLoadedMeta);
      audio.removeEventListener('ended', onEnded);
      audio.removeEventListener('pause', onPause);
      audio.removeEventListener('play', onPlay);
    };
  }, [objectUrl]);

  const togglePlayback = async () => {
    const audio = audioRef.current;
    if (!audio) return;
    if (audio.paused) {
      audio.playbackRate = SPEEDS[speedIdx];
      await audio.play().catch(() => {});
    } else {
      audio.pause();
    }
  };

  const cycleSpeed = () => {
    const nextIdx = (speedIdx + 1) % SPEEDS.length;
    setSpeedIdx(nextIdx);
    if (audioRef.current) {
      audioRef.current.playbackRate = SPEEDS[nextIdx];
    }
  };

  const handleSeek = (ratio: number) => {
    const audio = audioRef.current;
    if (!audio) return;
    const durSec =
      Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : totalMs / 1000;
    if (durSec > 0) {
      audio.currentTime = Math.max(0, Math.min(durSec, durSec * ratio));
      setCurrentTimeMs(audio.currentTime * 1000);
    }
  };

  const progress = totalMs > 0 ? Math.min(1, currentTimeMs / totalMs) : 0;
  const initial = (senderName.trim()[0] || 'M').toUpperCase();

  const avatarBadge = (
    <div className="relative shrink-0">
      <div
        className={`w-10 h-10 rounded-full flex items-center justify-center text-sm font-semibold ${
          isOwn
            ? 'bg-emerald-700/15 dark:bg-white/15 text-emerald-900 dark:text-white'
            : 'bg-slate-200 dark:bg-slate-700 text-slate-700 dark:text-slate-100'
        }`}
      >
        {initial}
      </div>
      <span
        className={`absolute -bottom-0.5 -right-0.5 w-4 h-4 rounded-full flex items-center justify-center ${
          isOwn
            ? 'bg-[#D9FDD3] dark:bg-[#005C4B] text-sky-600 dark:text-sky-400'
            : 'bg-white dark:bg-[#202C33] text-sky-600 dark:text-sky-400'
        }`}
      >
        <Mic className="w-2.5 h-2.5" />
      </span>
    </div>
  );

  return (
    <div className="flex items-center gap-2.5 min-w-[235px] sm:min-w-[270px]">
      <audio ref={audioRef} src={objectUrl} preload="metadata" />

      {isOwn && avatarBadge}

      <button
        type="button"
        onClick={() => void togglePlayback()}
        aria-label={playing ? 'Pause voice note' : 'Play voice note'}
        className={`min-w-[40px] min-h-[40px] rounded-full flex items-center justify-center shrink-0 transition-colors cursor-pointer ${
          isOwn
            ? 'text-slate-700 dark:text-slate-100 hover:bg-black/5 dark:hover:bg-white/10'
            : 'text-slate-600 dark:text-slate-200 hover:bg-black/5 dark:hover:bg-white/10'
        }`}
      >
        {playing ? <Pause className="w-5 h-5 fill-current" /> : <Play className="w-5 h-5 fill-current ml-0.5" />}
      </button>

      <div className="flex-1 min-w-0">
        <div
          className="relative flex items-center gap-[2px] h-7 cursor-pointer"
          role="slider"
          aria-label="Voice note playback progress"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(progress * 100)}
          tabIndex={0}
          onClick={(e) => {
            const rect = e.currentTarget.getBoundingClientRect();
            const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
            handleSeek(ratio);
          }}
          onKeyDown={(e) => {
            if (e.key === 'ArrowRight') handleSeek(Math.min(1, progress + 0.1));
            if (e.key === 'ArrowLeft') handleSeek(Math.max(0, progress - 0.1));
          }}
        >
          {peaks.map((peak, idx) => {
            const barRatio = (idx + 0.5) / peaks.length;
            const active = barRatio <= progress;
            return (
              <span
                key={idx}
                className={`flex-1 rounded-full transition-colors ${
                  active
                    ? 'bg-sky-500 dark:bg-sky-400'
                    : isOwn
                      ? 'bg-emerald-900/25 dark:bg-white/30'
                      : 'bg-slate-300 dark:bg-slate-500/70'
                }`}
                style={{ height: `${Math.round(Math.max(0.18, peak) * 100)}%` }}
              />
            );
          })}
          <span
            className="w-2.5 h-2.5 rounded-full bg-sky-500 dark:bg-sky-400 absolute top-1/2 -translate-y-1/2 pointer-events-none"
            style={{ left: `calc(${progress * 100}% - 5px)` }}
          />
        </div>

        <div
          className={`mt-0.5 flex items-center justify-between text-[11px] font-mono tabular-nums ${
            isOwn
              ? 'text-slate-600 dark:text-emerald-100/75'
              : 'text-slate-500 dark:text-slate-400'
          }`}
        >
          <span>
            {playing || currentTimeMs > 0
              ? formatCompactDuration(currentTimeMs)
              : formatCompactDuration(totalMs)}
          </span>
          <button
            type="button"
            onClick={cycleSpeed}
            className={`px-1.5 py-0.5 rounded text-[10px] font-semibold cursor-pointer ${
              isOwn
                ? 'bg-black/8 dark:bg-white/15 text-slate-700 dark:text-white'
                : 'bg-slate-100 dark:bg-slate-700 text-slate-700 dark:text-slate-200'
            }`}
          >
            {SPEEDS[speedIdx]}x
          </button>
        </div>
      </div>

      {!isOwn && avatarBadge}
    </div>
  );
};
