import React, { useEffect, useMemo, useState } from 'react';
import { decryptBinaryBytes } from '../lib/crypto';

interface ImageBubbleProps {
  roomId: string;
  token: string;
  cryptoKey: CryptoKey;
  mediaId?: string;
  mediaIv?: string;
  mimeType: string;
  width: number;
  height: number;
  caption: string;
  thumbBytes?: Uint8Array;
  initialImageBytes?: Uint8Array;
  onDecoded?: (bytes: Uint8Array) => void;
  onOpenLightbox: (bytes: Uint8Array) => void;
}

export const ImageBubble: React.FC<ImageBubbleProps> = ({
  roomId,
  token,
  cryptoKey,
  mediaId,
  mediaIv,
  mimeType,
  width,
  height,
  caption,
  thumbBytes,
  initialImageBytes,
  onDecoded,
  onOpenLightbox,
}) => {
  const [imageBytes, setImageBytes] = useState<Uint8Array | undefined>(initialImageBytes);
  const [loadError, setLoadError] = useState(false);

  useEffect(() => {
    if (initialImageBytes && initialImageBytes.byteLength > 0) {
      setImageBytes(initialImageBytes);
    }
  }, [initialImageBytes]);

  // Fetch and decrypt raw binary media blob directly (zero base64 overhead)
  useEffect(() => {
    if (imageBytes || !mediaId || !mediaIv) return;
    let cancelled = false;

    async function fetchAndDecrypt() {
      try {
        const res = await fetch(
          `/api/rooms/${encodeURIComponent(roomId)}/media/${encodeURIComponent(mediaId!)}`,
          {
            headers: {
              Authorization: `Bearer ${token}`,
            },
          },
        );
        if (!res.ok) throw new Error('Media fetch failed');
        const encryptedBuffer = await res.arrayBuffer();
        const decrypted = await decryptBinaryBytes(cryptoKey, mediaIv!, encryptedBuffer);
        if (!cancelled) {
          setImageBytes(decrypted);
          onDecoded?.(decrypted);
        }
      } catch {
        if (!cancelled) setLoadError(true);
      }
    }

    void fetchAndDecrypt();
    return () => {
      cancelled = true;
    };
  }, [imageBytes, mediaId, mediaIv, roomId, token, cryptoKey, onDecoded]);

  const thumbUrl = useMemo(() => {
    if (!thumbBytes || thumbBytes.byteLength === 0) return null;
    const copy = new Uint8Array(thumbBytes.byteLength);
    copy.set(thumbBytes);
    return URL.createObjectURL(new Blob([copy.buffer], { type: 'image/jpeg' }));
  }, [thumbBytes]);

  const fullUrl = useMemo(() => {
    if (!imageBytes || imageBytes.byteLength === 0) return null;
    const copy = new Uint8Array(imageBytes.byteLength);
    copy.set(imageBytes);
    return URL.createObjectURL(new Blob([copy.buffer], { type: mimeType }));
  }, [imageBytes, mimeType]);

  useEffect(() => {
    return () => {
      if (thumbUrl) URL.revokeObjectURL(thumbUrl);
    };
  }, [thumbUrl]);

  useEffect(() => {
    return () => {
      if (fullUrl) URL.revokeObjectURL(fullUrl);
    };
  }, [fullUrl]);

  const aspectRatio = width > 0 && height > 0 ? `${width} / ${height}` : '4 / 3';

  return (
    <div className="space-y-1.5">
      <button
        type="button"
        disabled={!imageBytes}
        onClick={() => {
          if (imageBytes) onOpenLightbox(imageBytes);
        }}
        style={{ aspectRatio }}
        className="relative block w-full max-w-[280px] sm:max-w-[320px] max-h-72 overflow-hidden rounded-xl bg-black/10 dark:bg-black/25 focus:outline-none focus:ring-2 focus:ring-emerald-500/50 cursor-pointer"
      >
        {fullUrl ? (
          <img
            src={fullUrl}
            alt={caption || 'Encrypted photo'}
            className="w-full h-full object-cover rounded-xl"
          />
        ) : thumbUrl ? (
          <img
            src={thumbUrl}
            alt="Loading encrypted photo"
            className="w-full h-full object-cover rounded-xl blur-md scale-105"
          />
        ) : (
          <div className="w-full h-full min-h-[140px] flex items-center justify-center text-xs text-slate-500">
            {loadError ? 'Photo unavailable' : 'Decrypting...'}
          </div>
        )}
      </button>

      {caption && (
        <p className="text-[14.5px] leading-snug whitespace-pre-wrap break-words px-0.5">
          {caption}
        </p>
      )}
    </div>
  );
};
