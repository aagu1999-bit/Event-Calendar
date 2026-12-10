// A tiny JPEG data URL of a slide, so the "Scheduled posts" screen can show what
// each queued post is without downloading the full images. Browser only.
export async function makeThumbDataUrl(blob, width = 110, quality = 0.6) {
  const url = URL.createObjectURL(blob);
  try {
    const img = await new Promise((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("thumbnail failed"));
      el.src = url;
    });
    const scale = width / img.width;
    const c = document.createElement("canvas");
    c.width = width;
    c.height = Math.max(1, Math.round(img.height * scale));
    c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
    return c.toDataURL("image/jpeg", quality);
  } catch {
    return "";
  } finally {
    URL.revokeObjectURL(url);
  }
}
