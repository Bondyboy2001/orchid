/** Run `flush` before the next repaint. */
export type Frame = (flush: () => void) => void;

export const nextFrame: Frame = (flush) => void requestAnimationFrame(flush);
