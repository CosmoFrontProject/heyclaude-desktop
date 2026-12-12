import type { MobileImage } from "../../../../shared/mobile-protocol";
export function fitWithin(w: number, h: number, max = 2000) {
  const scale = Math.min(1, max / Math.max(w, h));
  return { width: Math.max(1, Math.round(w * scale)), height: Math.max(1, Math.round(h * scale)) };
}
export async function compressImage(file: File): Promise<MobileImage> {
  let bitmap: ImageBitmap;
  try { bitmap = await createImageBitmap(file, { imageOrientation: "from-image" }); }
  catch { throw new Error("这张图片无法读取，请换一张 JPEG 或 PNG 图片"); }
  const canvas = document.createElement("canvas");
  Object.assign(canvas, fitWithin(bitmap.width, bitmap.height));
  try {
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("浏览器无法处理图片");
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  } finally { bitmap.close(); }
  const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, "image/jpeg", 0.85));
  if (blob?.type !== "image/jpeg") throw new Error("图片转换失败，请重新选择");
  if (blob.size > 5 * 1024 * 1024) throw new Error("单张图片不能超过 5 MB");
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve({ data: String(reader.result).split(",")[1] });
    reader.onerror = () => reject(new Error("读取图片失败"));
    reader.readAsDataURL(blob);
  });
}
