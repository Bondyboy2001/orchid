// pdf.js's sharp part of a page zoomed in past the canvas limit (its "detail
// view"), drawn over the page's own blurry canvas: patches for vite.ts.
// pdf.js threw away the one being drawn whenever the page moved, and drew no
// more until the scroll stopped, so pages went blurry and sharp again all the
// way down. Part of the PDF module.

/** Each `[from, to]`, as `patch` in vite.ts takes them. */
export const SHARP_PART: string[][] = [
  // When to draw another: the part in view has left what is drawn, or there is
  // less of it left ahead, the way the page last moved, than behind.
  [
    `  #shouldRenderDifferentArea(visibleArea) {
    if (!this.#detailArea) {
      return true;
    }
    const minDetailX = this.#detailArea.minX;
    const minDetailY = this.#detailArea.minY;
    const maxDetailX = this.#detailArea.width + minDetailX;
    const maxDetailY = this.#detailArea.height + minDetailY;
    if (visibleArea.minX < minDetailX || visibleArea.minY < minDetailY || visibleArea.maxX > maxDetailX || visibleArea.maxY > maxDetailY) {
      return true;
    }
    const {
      width: maxWidth,
      height: maxHeight,
      scale
    } = this.pageView.viewport;
    if (this.#detailArea.scale !== scale) {
      return true;
    }
    const paddingLeftSize = visibleArea.minX - minDetailX;
    const paddingRightSize = maxDetailX - visibleArea.maxX;
    const paddingTopSize = visibleArea.minY - minDetailY;
    const paddingBottomSize = maxDetailY - visibleArea.maxY;
    const MOVEMENT_THRESHOLD = 0.5;
    const ratio = (1 + MOVEMENT_THRESHOLD) / MOVEMENT_THRESHOLD;
    if (minDetailX > 0 && paddingRightSize / paddingLeftSize > ratio || maxDetailX < maxWidth && paddingLeftSize / paddingRightSize > ratio || minDetailY > 0 && paddingBottomSize / paddingTopSize > ratio || maxDetailY < maxHeight && paddingTopSize / paddingBottomSize > ratio) {
      return true;
    }
    return false;
  }
`,
    `  #lastArea = null;
  #ahead = [0, 1];
  #waiting = false;
  #shouldRenderDifferentArea(visibleArea) {
    const area = this.#detailArea;
    const { width, height, scale } = this.pageView.viewport;
    if (!area || area.scale !== scale) return true;
    const maxX = area.minX + area.width;
    const maxY = area.minY + area.height;
    if (visibleArea.minX < area.minX || visibleArea.minY < area.minY || visibleArea.maxX > maxX || visibleArea.maxY > maxY) return true;
    const low = (ahead, behind, atEdge) => !atEdge && ahead < behind;
    const [x, y] = this.#ahead;
    if (y > 0) return low(maxY - visibleArea.maxY, visibleArea.minY - area.minY, maxY >= height);
    if (y < 0) return low(visibleArea.minY - area.minY, maxY - visibleArea.maxY, area.minY <= 0);
    if (x > 0) return low(maxX - visibleArea.maxX, visibleArea.minX - area.minX, maxX >= width);
    return low(visibleArea.minX - area.minX, maxX - visibleArea.maxX, area.minX <= 0);
  }
`,
  ],
  // What to draw: as much as the canvas limit allows, three quarters of what is
  // spare ahead. One being drawn is finished first, unless it is out of view.
  [
    `    if (underlyingViewUpdated) {
      this.cancelRendering();
      this.renderingState = RenderingStates.INITIAL;
      return;
    }
    if (!this.#shouldRenderDifferentArea(visibleArea)) {
      return;
    }
    const {
      viewport,
      maxCanvasPixels,
      capCanvasAreaFactor
    } = this.pageView;
    const visibleWidth = visibleArea.maxX - visibleArea.minX;
    const visibleHeight = visibleArea.maxY - visibleArea.minY;
    const visiblePixels = visibleWidth * visibleHeight * OutputScale.pixelRatio ** 2;
    const maxDetailToVisibleLinearRatio = Math.sqrt(OutputScale.capPixels(maxCanvasPixels, capCanvasAreaFactor) / visiblePixels);
    const maxOverflowScale = (maxDetailToVisibleLinearRatio - 1) / 2;
    let overflowScale = Math.min(1, maxOverflowScale);
    if (overflowScale < 0) {
      overflowScale = 0;
    }
    const overflowWidth = visibleWidth * overflowScale;
    const overflowHeight = visibleHeight * overflowScale;
    const minX = Math.max(0, visibleArea.minX - overflowWidth);
    const maxX = Math.min(viewport.width, visibleArea.maxX + overflowWidth);
    const minY = Math.max(0, visibleArea.minY - overflowHeight);
    const maxY = Math.min(viewport.height, visibleArea.maxY + overflowHeight);
    const width = maxX - minX;
    const height = maxY - minY;
    this.#detailArea = {
      minX,
      minY,
      width,
      height,
      scale: viewport.scale
    };
    this.reset({
      keepCanvas: true
    });
  }
`,
    `    if (underlyingViewUpdated) {
      this.cancelRendering();
      this.#waiting = false;
      this.renderingState = RenderingStates.INITIAL;
      return;
    }
    const last = this.#lastArea;
    this.#lastArea = visibleArea;
    const area = this.#detailArea;
    const { viewport, maxCanvasPixels, capCanvasAreaFactor } = this.pageView;
    if (last && area?.scale === viewport.scale) {
      const dx = visibleArea.minX - last.minX + (visibleArea.maxX - last.maxX);
      const dy = visibleArea.minY - last.minY + (visibleArea.maxY - last.maxY);
      if (dx || dy) this.#ahead = Math.abs(dy) >= Math.abs(dx) ? [0, Math.sign(dy)] : [Math.sign(dx), 0];
    }
    if (!this.#shouldRenderDifferentArea(visibleArea)) {
      return;
    }
    const drawing = this.renderingState === RenderingStates.RUNNING || this.renderingState === RenderingStates.PAUSED;
    if (drawing && area.scale === viewport.scale && visibleArea.minX < area.minX + area.width && visibleArea.maxX > area.minX && visibleArea.minY < area.minY + area.height && visibleArea.maxY > area.minY) {
      this.#waiting = true;
      return;
    }
    const most = OutputScale.capPixels(maxCanvasPixels, capCanvasAreaFactor) / OutputScale.pixelRatio ** 2;
    const grow = (min, max, end, room, ahead) => {
      const size = Math.min(end, Math.max(max - min, room));
      const extra = size - (max - min);
      const before = ahead > 0 ? extra / 4 : ahead < 0 ? extra * 3 / 4 : extra / 2;
      const from = Math.max(0, Math.min(end - size, min - before));
      return [from, size];
    };
    const { minX: x0, maxX: x1, minY: y0, maxY: y1 } = visibleArea;
    let minX, minY, width, height;
    if (this.#ahead[0]) {
      [minX, width] = grow(x0, x1, viewport.width, most / Math.max(1, y1 - y0), this.#ahead[0]);
      [minY, height] = grow(y0, y1, viewport.height, most / width, 0);
    } else {
      [minY, height] = grow(y0, y1, viewport.height, most / Math.max(1, x1 - x0), this.#ahead[1]);
      [minX, width] = grow(x0, x1, viewport.width, most / height, 0);
    }
    this.#detailArea = {
      minX,
      minY,
      width,
      height,
      scale: viewport.scale
    };
    this.reset({
      keepCanvas: true
    });
  }
`,
  ],
  // Then the next, if the page has moved on meanwhile.
  [
    `      this.pageView._refreshAnnotationLayer();
      this.dispatchPageRendered(false, true);
    });`,
    `      this.pageView._refreshAnnotationLayer();
      this.dispatchPageRendered(false, true);
      if (this.#waiting) {
        this.#waiting = false;
        this.update({
          visibleArea: this.#lastArea
        });
      }
    });`,
  ],
  [
    `    const renderingCancelled = this.renderingCancelled || this.renderingState === RenderingStates.RUNNING`,
    `    this.#waiting = false;
    const renderingCancelled = this.renderingCancelled || this.renderingState === RenderingStates.RUNNING`,
  ],
  // The page about to come into view has its edge drawn sharp already.
  [
    `        view.updateVisibleArea(null);
      }
    }
    this.renderingQueue.renderHighestPriority(visible);`,
    `        view.updateVisibleArea(this.#nearArea(view, visible));
      }
    }
    this.renderingQueue.renderHighestPriority(visible);`,
  ],
  [
    `  #switchToEditAnnotationMode() {`,
    `  #nearArea(view, { first, last }) {
    const next = view.id === last.id + 1;
    if (this._scrollMode !== ScrollMode.VERTICAL || this._spreadMode !== SpreadMode.NONE || !(next || view.id === first.id - 1)) return null;
    const by = next ? last : first;
    if (!by.visibleArea) return null;
    const { width, height } = by.view.viewport;
    const { minX, maxX, minY, maxY } = by.visibleArea;
    if ((next ? height - maxY : minY) > this.container.clientHeight / 2) return null;
    const own = view.viewport;
    return {
      minX: minX / width * own.width,
      maxX: maxX / width * own.width,
      minY: next ? 0 : own.height - 1,
      maxY: next ? 1 : own.height
    };
  }
  #switchToEditAnnotationMode() {`,
  ],
  // Those come after the pages in view, before whole pages further on.
  [
    `          return detailView;
        }
      }
    }`,
    `          return detailView;
        }
      }
      for (const near of scrolledDown ? [views[visible.last.id], views[visible.first.id - 2]] : [views[visible.first.id - 2], views[visible.last.id]]) {
        if (near?.detailView && this.isViewFinished(near) && !this.isViewFinished(near.detailView)) {
          return near.detailView;
        }
      }
    }`,
  ],
];
