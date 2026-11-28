// Shrinks big photos and videos in the browser before upload. Pure planning functions first (tested in test/compress.test.js).
const MB = 1024 * 1024;
export const MAX_UPLOAD = 16 * MB;
const IMG_MAX_SIDE = 1600;
const IMG_SKIP_BYTES = 1 * MB;
const VIDEO_TARGET_BYTES = 15 * MB;
const AUDIO_BPS = 128_000;
const MIN_VIDEO_BPS = 300_000;
const LOW_VIDEO_BPS = 1_000_000;

/** Image plan: null when the photo is already small, else the target size (long side capped at 1600 px, never enlarged). */
export function planImage({ bytes, width, height }) {
  const long = Math.max(width, height);
  if (bytes <= IMG_SKIP_BYTES && long <= IMG_MAX_SIDE) return null;
  const k = Math.min(1, IMG_MAX_SIDE / long);
  return { width: Math.round(width * k), height: Math.round(height * k) };
}

/** Video plan: bitrate so the file fits ~15 MB, short side 720 (480 on a low bitrate). tooLong when under 300 kbps. */
export function planVideo({ duration, width, height }) {
  const videoBps = Math.floor((VIDEO_TARGET_BYTES * 8) / duration) - AUDIO_BPS;
  if (!(videoBps >= MIN_VIDEO_BPS)) return { tooLong: true };
  const shortSide = Math.min(videoBps < LOW_VIDEO_BPS ? 480 : 720, width, height);
  // encoders need even sizes; set only the short side and let the other follow the aspect ratio
  const even = (n) => Math.max(2, Math.round(n / 2) * 2);
  const [w, h] = width <= height ? [even(shortSide), undefined] : [undefined, even(shortSide)];
  return { videoBps, audioBps: AUDIO_BPS, width: w, height: h };
}

export const tooLongError = () => Object.assign(new Error('video too long'), { code: 'VIDEO_TOO_LONG' });

/** Returns the file to upload (the original when nothing helps or anything fails). Throws VIDEO_TOO_LONG only. */
export async function prepareFile(file, onProgress) {
  try {
    if (/^image\/(jpeg|png|webp)$/.test(file.type)) return await shrinkImage(file);
    if (file.type.startsWith('video/') && file.size > MAX_UPLOAD) return await shrinkVideo(file, onProgress);
  } catch (e) {
    if (e.code === 'VIDEO_TOO_LONG') throw e;
  }
  return file;
}

const canvasBlob = (cv, type, q) => new Promise((res) => cv.toBlob(res, type, q));
const renamed = (file, ext) => file.name.replace(/\.[^./\\]+$/, '') + ext;

async function shrinkImage(file) {
  const bmp = await createImageBitmap(file);
  const plan = planImage({ bytes: file.size, width: bmp.width, height: bmp.height });
  if (!plan) return file;
  const cv = document.createElement('canvas');
  cv.width = plan.width; cv.height = plan.height;
  const ctx = cv.getContext('2d');
  ctx.drawImage(bmp, 0, 0, plan.width, plan.height);
  bmp.close?.();
  if (file.type !== 'image/jpeg') { // keep see-through pixels as PNG when that stays under the upload limit
    const px = ctx.getImageData(0, 0, plan.width, plan.height).data;
    let alpha = false;
    for (let i = 3; i < px.length; i += 4) if (px[i] < 255) { alpha = true; break; }
    if (alpha) {
      const png = await canvasBlob(cv, 'image/png');
      if (png && png.size < MAX_UPLOAD) return png.size < file.size ? new File([png], renamed(file, '.png'), { type: 'image/png' }) : file;
    }
  }
  // JPEG has no transparency: paint white behind
  ctx.globalCompositeOperation = 'destination-over';
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, plan.width, plan.height);
  const jpg = await canvasBlob(cv, 'image/jpeg', 0.8);
  return jpg && jpg.size < file.size ? new File([jpg], renamed(file, '.jpg'), { type: 'image/jpeg' }) : file;
}

function videoInfo(file) {
  return new Promise((res, rej) => {
    const v = document.createElement('video');
    const url = URL.createObjectURL(file);
    v.preload = 'metadata';
    v.onloadedmetadata = () => { res({ duration: v.duration, width: v.videoWidth, height: v.videoHeight }); URL.revokeObjectURL(url); };
    v.onerror = () => { rej(new Error('unreadable video')); URL.revokeObjectURL(url); };
    v.src = url;
  });
}

async function shrinkVideo(file, onProgress) {
  if (typeof VideoEncoder === 'undefined') return file; // no WebCodecs: caller refuses the big file as before
  const info = await videoInfo(file);
  if (!(info.duration > 0) || !info.width) return file;
  const plan = planVideo(info);
  if (plan.tooLong) throw tooLongError();
  const mb = await import('./vendor/mediabunny.min.mjs'); // lazy: ~700 KB, only when a video needs it
  const input = new mb.Input({ source: new mb.BlobSource(file), formats: mb.ALL_FORMATS });
  const output = new mb.Output({ format: new mb.Mp4OutputFormat(), target: new mb.BufferTarget() });
  const conv = await mb.Conversion.init({
    input, output,
    video: { codec: 'avc', width: plan.width, height: plan.height, bitrate: plan.videoBps },
    audio: { codec: 'aac', bitrate: plan.audioBps },
  });
  if (!conv.isValid) return file;
  conv.onProgress = (p) => onProgress?.(Math.round(p * 100));
  await conv.execute();
  const out = new File([output.target.buffer], renamed(file, '.mp4'), { type: 'video/mp4' });
  return out.size < file.size ? out : file;
}
