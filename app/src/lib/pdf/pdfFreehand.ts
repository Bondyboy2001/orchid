import { finishedEnd, growBox } from "./freehand";

type Box = [number, number, number, number];

function pxBox(raw: Box, w: number, h: number): Box | null {
  if (!Number.isFinite(raw[0])) return null;
  const x0 = Math.min(Math.max(Math.floor(raw[0] * w) - 2, 0), w);
  const y0 = Math.min(Math.max(Math.floor(raw[1] * h) - 2, 0), h);
  const x1 = Math.min(Math.max(Math.ceil(raw[2] * w) + 2, 0), w);
  const y1 = Math.min(Math.max(Math.ceil(raw[3] * h) + 2, 0), h);
  return x1 > x0 && y1 > y0 ? [x0, y0, x1, y1] : null;
}

function unionBoxes(...boxes: (Box | null)[]): Box | null {
  let out: Box | null = null;
  for (const b of boxes) {
    if (!b) continue;
    out = out
      ? [Math.min(out[0], b[0]), Math.min(out[1], b[1]), Math.max(out[2], b[2]), Math.max(out[3], b[3])]
      : [b[0], b[1], b[2], b[3]];
  }
  return out;
}

/** Paint a freehand stroke live onto a 2D canvas positioned over the PDF page,
 *  multiplying against pdf.js's page canvas incrementally per dirty rect rather
 *  than cloning and repainting the whole stroke every frame, until pdf.js
 *  commits the finished ink annotation. */
export function startFreehand(
  page: HTMLElement,
  isClosed: () => boolean,
  registerStop: (stop: (() => void) | null) => void,
) {
  const layer = page.querySelector<HTMLElement>(":scope > .textLayer");
  const wrapper = page.querySelector<HTMLElement>(":scope > .canvasWrapper");
  if (!layer || !wrapper) return;
  type LiveFreehand = {
    ctx: CanvasRenderingContext2D;
    mask: HTMLCanvasElement;
    maskCtx: CanvasRenderingContext2D;
    scratch: HTMLCanvasElement | null;
    scratchCtx: CanvasRenderingContext2D | null;
    path: SVGPathElement;
    colour: string;
    opacity: number;
    sheet: HTMLCanvasElement | null;
    keptLen: number;
    prevTipBox: Box | null;
  };
  let live: LiveFreehand | null = null;
  let painted: string | null = null;
  let rafId = 0;
  const dispose = () => {
    cancelAnimationFrame(rafId);
    rafId = 0;
    if (live) {
      live.ctx.canvas.width = live.ctx.canvas.height = 0;
      live.ctx.canvas.remove();
      live.mask.width = live.mask.height = 0;
      if (live.scratch) live.scratch.width = live.scratch.height = 0;
      live = null;
    }
    registerStop(null);
  };
  registerStop(dispose);
  const frame = () => {
    // pdf.js marks the text layer `free` from the press to the let go.
    if (isClosed() || !layer.classList.contains("free")) return dispose();
    if (!live) {
      const svg = [...wrapper.querySelectorAll<SVGSVGElement>(":scope > svg.highlight.free")].at(-1);
      const path = svg?.querySelector<SVGPathElement>("defs path");
      if (!svg || !path) return void (rafId = requestAnimationFrame(frame));
      // The path is in 0–1 of the text layer's box as the stroke began.
      const box = layer.getBoundingClientRect();
      const at = page.getBoundingClientRect();
      // At most 2× while drawn live: sharper costs every frame, not detail anyone sees.
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const width = Math.round(box.width * dpr);
      const height = Math.round(box.height * dpr);
      const canvas = document.createElement("canvas");
      canvas.className = "freehand-live";
      canvas.width = width;
      canvas.height = height;
      Object.assign(canvas.style, {
        left: `${box.left - at.left - page.clientLeft}px`,
        top: `${box.top - at.top - page.clientTop}px`,
        width: `${box.width}px`,
        height: `${box.height}px`,
      });
      wrapper.after(canvas);
      const mask = document.createElement("canvas");
      mask.width = width;
      mask.height = height;
      const maskCtx = mask.getContext("2d")!;
      maskCtx.setTransform(width, 0, 0, height, 0, 0);
      maskCtx.fillStyle = "#000";
      const style = getComputedStyle(svg);
      live = {
        ctx: canvas.getContext("2d")!,
        mask,
        maskCtx,
        scratch: null,
        scratchCtx: null,
        path,
        colour: style.fill,
        opacity: Number(style.fillOpacity) || 1,
        sheet: wrapper.querySelector(":scope > canvas"),
        keptLen: 0,
        prevTipBox: null,
      };
    }
    const { ctx, mask, maskCtx, path, colour, opacity, sheet } = live;
    const { width: W, height: H } = ctx.canvas;
    const d = path.getAttribute("d");
    if (d && d !== painted) {
      painted = d;
      if (d.length < live.keptLen) {
        maskCtx.save();
        maskCtx.setTransform(1, 0, 0, 1, 0, 0);
        maskCtx.clearRect(0, 0, W, H);
        maskCtx.restore();
        ctx.clearRect(0, 0, W, H);
        live.keptLen = 0;
        live.prevTipBox = null;
      }
      const stableEnd = finishedEnd(d);
      let addedBox: Box | null = null;
      if (stableEnd > live.keptLen) {
        const added = d.slice(live.keptLen, stableEnd);
        maskCtx.fill(new Path2D(added));
        const rawAdded: Box = [Infinity, Infinity, -Infinity, -Infinity];
        growBox(added, rawAdded);
        addedBox = pxBox(rawAdded, W, H);
        live.keptLen = stableEnd;
      }
      const tip = d.slice(live.keptLen);
      let curTipBox: Box | null = null;
      if (tip) {
        const rawTip: Box = [Infinity, Infinity, -Infinity, -Infinity];
        growBox(tip, rawTip);
        curTipBox = pxBox(rawTip, W, H);
      }
      const dirty = unionBoxes(live.prevTipBox, curTipBox, addedBox);
      live.prevTipBox = curTipBox;
      if (dirty) {
        const [x0, y0, x1, y1] = dirty;
        const [w, h] = [x1 - x0, y1 - y0];
        ctx.save();
        ctx.beginPath();
        ctx.rect(x0, y0, w, h);
        ctx.clip();
        ctx.clearRect(x0, y0, w, h);
        ctx.drawImage(mask, x0, y0, w, h, x0, y0, w, h);
        if (tip) {
          ctx.setTransform(W, 0, 0, H, 0, 0);
          ctx.fillStyle = "#000";
          ctx.fill(new Path2D(tip));
          ctx.setTransform(1, 0, 0, 1, 0, 0);
        }
        ctx.globalCompositeOperation = "source-in";
        if (sheet) {
          if (!live.scratch || live.scratch.width < w || live.scratch.height < h) {
            live.scratch ??= document.createElement("canvas");
            live.scratch.width = Math.max(live.scratch.width, w);
            live.scratch.height = Math.max(live.scratch.height, h);
            live.scratchCtx = live.scratch.getContext("2d")!;
          }
          const sctx = live.scratchCtx!;
          const [kx, ky] = [sheet.width / W, sheet.height / H];
          sctx.globalCompositeOperation = "source-over";
          sctx.globalAlpha = 1;
          sctx.clearRect(0, 0, w, h);
          sctx.drawImage(sheet, x0 * kx, y0 * ky, w * kx, h * ky, 0, 0, w, h);
          sctx.globalCompositeOperation = "multiply";
          sctx.fillStyle = colour;
          sctx.globalAlpha = opacity;
          sctx.fillRect(0, 0, w, h);
          ctx.drawImage(live.scratch, 0, 0, w, h, x0, y0, w, h);
        } else {
          ctx.fillStyle = colour;
          ctx.globalAlpha = opacity;
          ctx.fillRect(x0, y0, w, h);
        }
        ctx.restore();
      }
    }
    rafId = requestAnimationFrame(frame);
  };
  rafId = requestAnimationFrame(frame);
}
