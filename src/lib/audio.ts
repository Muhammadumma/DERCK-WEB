export function pickSupportedAudioMimeType(): string {
  if (typeof MediaRecorder === 'undefined') {
    return 'audio/webm';
  }
  const candidates = [
    'audio/webm;codecs=opus',
    'audio/webm',
    'audio/mp4',
    'audio/ogg;codecs=opus',
  ];
  for (const type of candidates) {
    if (MediaRecorder.isTypeSupported(type)) {
      return type;
    }
  }
  return '';
}

export function formatDuration(ms: number): string {
  const totalSeconds = Math.max(0, Math.round(ms / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
}

export async function extractWaveformPeaks(
  blob: Blob,
  fallbackDurationMs: number,
  barCount = 32,
): Promise<{ peaks: number[]; durationMs: number }> {
  try {
    const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) {
      throw new Error('AudioContext unavailable');
    }
    const ctx = new AudioCtx();
    try {
      const arrayBuffer = await blob.arrayBuffer();
      const audioBuffer = await ctx.decodeAudioData(arrayBuffer.slice(0));
      const channel = audioBuffer.getChannelData(0);
      const step = Math.max(1, Math.floor(channel.length / barCount));
      const rawPeaks: number[] = [];

      for (let i = 0; i < barCount; i += 1) {
        const start = i * step;
        const end = Math.min(channel.length, start + step);
        let maxVal = 0;
        for (let j = start; j < end; j += 1) {
          const abs = Math.abs(channel[j] ?? 0);
          if (abs > maxVal) maxVal = abs;
        }
        rawPeaks.push(maxVal);
      }

      const globalMax = Math.max(...rawPeaks, 0.01);
      const normalized = rawPeaks.map((p) => Number(Math.max(0.14, Math.min(1, p / globalMax)).toFixed(2)));
      const durationMs = Math.round(audioBuffer.duration * 1000) || fallbackDurationMs;
      return { peaks: normalized, durationMs };
    } finally {
      await ctx.close().catch(() => {});
    }
  } catch {
    const fallback = Array.from({ length: barCount }, (_, idx) =>
      Number((0.25 + 0.55 * Math.abs(Math.sin(idx * 0.65))).toFixed(2)),
    );
    return { peaks: fallback, durationMs: fallbackDurationMs };
  }
}
