import React, { useEffect, useMemo } from 'react';
import { Download, X } from 'lucide-react';

interface ImageLightboxProps {
  imageBytes: Uint8Array;
  mimeType: string;
  caption?: string;
  senderName: string;
  onClose: () => void;
}

export const ImageLightbox: React.FC<ImageLightboxProps> = ({
  imageBytes,
  mimeType,
  caption,
  senderName,
  onClose,
}) => {
  const objectUrl = useMemo(() => {
    const copy = new Uint8Array(imageBytes.byteLength);
    copy.set(imageBytes);
    const blob = new Blob([copy.buffer], { type: mimeType });
    return URL.createObjectURL(blob);
  }, [imageBytes, mimeType]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      URL.revokeObjectURL(objectUrl);
    };
  }, [objectUrl, onClose]);

  const handleDownload = () => {
    const ext = mimeType.split('/')[1] || 'jpg';
    const a = document.createElement('a');
    a.href = objectUrl;
    a.download = `ciphertwo-photo.${ext}`;
    a.click();
  };

  return (
    <div
      className="fixed inset-0 z-50 bg-black/90 flex flex-col"
      role="dialog"
      aria-modal="true"
      aria-label="Encrypted photo viewer"
    >
      <div className="flex items-center justify-between px-4 sm:px-6 py-3 text-white">
        <span className="text-sm font-medium truncate">{senderName}</span>
        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={handleDownload}
            aria-label="Save photo"
            className="min-w-[40px] min-h-[40px] rounded-full hover:bg-white/10 flex items-center justify-center cursor-pointer"
          >
            <Download className="w-5 h-5" />
          </button>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close photo viewer"
            className="min-w-[40px] min-h-[40px] rounded-full hover:bg-white/10 flex items-center justify-center cursor-pointer"
          >
            <X className="w-5 h-5" />
          </button>
        </div>
      </div>

      <div
        className="flex-1 flex items-center justify-center p-4 min-h-0"
        onClick={onClose}
      >
        <img
          src={objectUrl}
          alt={caption || 'Decrypted photo'}
          onClick={(e) => e.stopPropagation()}
          className="max-w-full max-h-full object-contain rounded-lg"
        />
      </div>

      {caption && (
        <div className="px-6 py-4 text-center text-sm text-slate-200 bg-black/50">
          {caption}
        </div>
      )}
    </div>
  );
};
