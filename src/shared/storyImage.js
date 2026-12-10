// Instagram Stories are 9:16. The feed slides are 4:5 or square, and when one
// of those is posted as a Story Instagram scales it to fill the tall frame and
// crops the sides, which is why Stories came out "super zoomed in". This builds
// a real 1080x1920 Story image instead: the whole slide stays visible, centred
// at full width over a soft blurred, darkened copy of itself.
//
// Browser only (canvas). The blur is made by shrinking and re-enlarging the
// image rather than ctx.filter, which not every browser supports.

export const STORY_W = 1080;
export const STORY_H = 1920;

function loadImage(blob) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error("Couldn't read the slide image for the Story.")); };
    img.src = url;
  });
}

// Where an image of (w, h) sits when drawn to cover a (cw, ch) box.
export function coverRect(w, h, cw, ch) {
  const s = Math.max(cw / w, ch / h);
  return { x: (cw - w * s) / 2, y: (ch - h * s) / 2, w: w * s, h: h * s };
}

// Where an image of (w, h) sits when fitted to the full width of a (cw, ch)
// box, centred vertically. A slide taller than the frame is scaled down to fit.
export function fitRect(w, h, cw, ch) {
  const s = Math.min(cw / w, ch / h);
  return { x: (cw - w * s) / 2, y: (ch - h * s) / 2, w: w * s, h: h * s };
}

export async function makeStoryBlob(slideBlob, { quality = 0.88 } = {}) {
  const img = await loadImage(slideBlob);
  const out = document.createElement("canvas");
  out.width = STORY_W;
  out.height = STORY_H;
  const ctx = out.getContext("2d");

  // Backdrop: draw the slide tiny (cover-fit), then scale it back up smooth.
  const small = document.createElement("canvas");
  small.width = Math.round(STORY_W / 20);
  small.height = Math.round(STORY_H / 20);
  const sctx = small.getContext("2d");
  sctx.imageSmoothingQuality = "high";
  const cv = coverRect(img.width, img.height, small.width, small.height);
  sctx.drawImage(img, cv.x, cv.y, cv.w, cv.h);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(small, 0, 0, STORY_W, STORY_H);
  ctx.fillStyle = "rgba(0,0,0,0.45)";
  ctx.fillRect(0, 0, STORY_W, STORY_H);

  // Foreground: the whole slide, uncropped.
  const f = fitRect(img.width, img.height, STORY_W, STORY_H);
  ctx.drawImage(img, f.x, f.y, f.w, f.h);

  return await new Promise((resolve) => out.toBlob(resolve, "image/jpeg", quality));
}
