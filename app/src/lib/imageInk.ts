// Pictures drawn in dark ink on nothing (a transparent PNG or SVG made for a
// white page) can't be read on a dark theme. They're marked `data-dark-ink`,
// and app.css puts white behind just the picture there.

/** The longest side a picture is sampled at. */
const SAMPLE = 512;
const CLEAR = 24;

/** How near a pixel's clear neighbours are, either side, for it to be a line. */
const THIN = 4;

/** Whether the lines and text standing on a picture's transparent parts (RGBA
 *  pixels, `width` to a row) are mostly dark. Filled shapes don't count: they
 *  can be made out on any page. */
export function hasDarkInk(rgba: Uint8ClampedArray, width: number): boolean {
  const pixels = rgba.length / 4;
  const clear = (i: number) => rgba[i * 4 + 3] < CLEAR;
  const clearWithin = (i: number, step: number, room: number) => {
    for (let n = 1; n <= Math.min(THIN, room); n++) if (clear(i + n * step)) return true;
    return false;
  };
  let dark = 0;
  let light = 0;
  for (let i = 0; i < pixels; i++) {
    if (clear(i)) continue;
    const luma = 0.299 * rgba[i * 4] + 0.587 * rgba[i * 4 + 1] + 0.114 * rgba[i * 4 + 2];
    if (luma >= 90 && luma <= 180) continue;
    const x = i % width;
    const y = (i - x) / width;
    const thin = (clearWithin(i, -1, x) && clearWithin(i, 1, width - 1 - x))
      || (clearWithin(i, -width, y) && clearWithin(i, width, pixels / width - 1 - y));
    if (!thin) continue;
    if (luma < 90) dark++;
    else light++;
  }
  return dark > light;
}

/** A white rectangle of the picture's proportions: as a `contain`ed background
 *  it covers the picture, not the empty margins of its frame. */
function mark(img: HTMLImageElement, width: number, height: number) {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" preserveAspectRatio="none"><rect width="${width}" height="${height}" fill="#fff"/></svg>`;
  img.style.setProperty("--ink-page", `url("data:image/svg+xml,${encodeURIComponent(svg)}")`);
  img.dataset.darkInk = "";
}

function unmark(img: HTMLImageElement) {
  img.style.removeProperty("--ink-page");
  delete img.dataset.darkInk;
}

/** Check `img` each time it loads. Its pixels are read from a second copy,
 *  asked for with CORS; where a site refuses, white goes behind it anyway,
 *  which shows only if it's transparent. */
export function watchInk(img: HTMLImageElement): void {
  const check = () => {
    const { src, naturalWidth: width, naturalHeight: height } = img;
    unmark(img);
    if (!width || !height || /^data:image\/jpe?g|\.jpe?g(?:[?#]|$)/i.test(src)) return;
    const copy = new Image();
    copy.crossOrigin = "anonymous";
    copy.referrerPolicy = "no-referrer";
    const current = () => img.src === src;
    copy.onerror = () => current() && mark(img, width, height);
    copy.onload = () => {
      if (!current()) return;
      const scale = SAMPLE / Math.max(width, height);
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.round(width * scale));
      canvas.height = Math.max(1, Math.round(height * scale));
      const context = canvas.getContext("2d", { willReadFrequently: true });
      if (!context) return;
      try {
        context.drawImage(copy, 0, 0, canvas.width, canvas.height);
        if (hasDarkInk(context.getImageData(0, 0, canvas.width, canvas.height).data, canvas.width)) mark(img, width, height);
      } catch {
        mark(img, width, height); // Its pixels can't be read.
      }
    };
    copy.src = src;
  };
  img.addEventListener("load", check);
  if (img.complete && img.naturalWidth) check();
}
