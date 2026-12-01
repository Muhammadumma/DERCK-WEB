const MAX_EDGE_PX = 1080; // WhatsApp standard fast photo resolution
const THUMB_EDGE_PX = 24;
const MAX_RAW_BYTES = 4 * 1024 * 1024;

export interface PreparedImage {
  bytes: Uint8Array;
  thumbBytes: Uint8Array;
  mimeType: string;
  width: number;
  height: number;
  previewUrl: string;
}

function encodeCanvas(
  canvas: HTMLCanvasElement,
  mime: string,
  quality: number,
): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (res) => (res ? resolve(res) : reject(new Error('Image encoding failed.'))),
      mime,
      quality,
    );
  });
}

export async function prepareImageForEncryption(file: File): Promise<PreparedImage> {
  if (!file.type.startsWith('image/')) {
    throw new Error('Please choose a valid image file.');
  }

  // Fast decode via createImageBitmap when available (hardware accelerated)
  let sourceWidth = 0;
  let sourceHeight = 0;
  let bitmap: ImageBitmap | null = null;
  let fallbackImg: HTMLImageElement | null = null;
  let tempUrl: string | null = null;

  try {
    if (typeof createImageBitmap === 'function') {
      bitmap = await createImageBitmap(file);
      sourceWidth = bitmap.width;
      sourceHeight = bitmap.height;
    } else {
      tempUrl = URL.createObjectURL(file);
      fallbackImg = await new Promise<HTMLImageElement>((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = () => reject(new Error('Could not decode selected image.'));
        el.src = tempUrl!;
      });
      sourceWidth = fallbackImg.naturalWidth || fallbackImg.width;
      sourceHeight = fallbackImg.naturalHeight || fallbackImg.height;
    }

    const drawSource = bitmap ?? fallbackImg!;

    // 1. Generate ultra-tiny blurred micro-thumbnail (< 1 KB) for instant WhatsApp-style preview
    const thumbScale = Math.min(1, THUMB_EDGE_PX / Math.max(sourceWidth, sourceHeight, 1));
    const thumbW = Math.max(1, Math.round(sourceWidth * thumbScale));
    const thumbH = Math.max(1, Math.round(sourceHeight * thumbScale));
    const thumbCanvas = document.createElement('canvas');
    thumbCanvas.width = thumbW;
    thumbCanvas.height = thumbH;
    const thumbCtx = thumbCanvas.getContext('2d');
    let thumbBytes = new Uint8Array();
    if (thumbCtx) {
      thumbCtx.drawImage(drawSource, 0, 0, thumbW, thumbH);
      const thumbBlob = await encodeCanvas(thumbCanvas, 'image/jpeg', 0.45);
      thumbBytes = new Uint8Array(await thumbBlob.arrayBuffer());
    }

    // Keep animated GIFs intact if reasonably sized
    if (file.type === 'image/gif' && file.size <= 3 * 1024 * 1024) {
      const buffer = await file.arrayBuffer();
      const previewUrl = URL.createObjectURL(file);
      return {
        bytes: new Uint8Array(buffer),
        thumbBytes,
        mimeType: 'image/gif',
        width: sourceWidth,
        height: sourceHeight,
        previewUrl,
      };
    }

    // 2. Compress main image to crisp 1080px WebP (falls back to JPEG if WebP unsupported)
    const scale = Math.min(1, MAX_EDGE_PX / Math.max(sourceWidth, sourceHeight, 1));
    const targetW = Math.max(1, Math.round(sourceWidth * scale));
    const targetH = Math.max(1, Math.round(sourceHeight * scale));

    const canvas = document.createElement('canvas');
    canvas.width = targetW;
    canvas.height = targetH;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      throw new Error('Canvas unavailable to optimize image.');
    }
    ctx.drawImage(drawSource, 0, 0, targetW, targetH);

    // Try WebP first for smallest size & fastest upload (like WhatsApp), fallback to JPEG
    let blob = await encodeCanvas(canvas, 'image/webp', 0.78);
    let outMime = blob.type === 'image/webp' ? 'image/webp' : 'image/jpeg';
    if (outMime !== 'image/webp') {
      blob = await encodeCanvas(canvas, 'image/jpeg', 0.8);
    }

    if (blob.size > MAX_RAW_BYTES) {
      blob = await encodeCanvas(canvas, 'image/jpeg', 0.65);
      outMime = 'image/jpeg';
    }

    const bytes = new Uint8Array(await blob.arrayBuffer());
    const previewUrl = URL.createObjectURL(blob);

    return {
      bytes,
      thumbBytes,
      mimeType: outMime,
      width: targetW,
      height: targetH,
      previewUrl,
    };
  } finally {
    bitmap?.close();
    if (tempUrl) URL.revokeObjectURL(tempUrl);
  }
}
