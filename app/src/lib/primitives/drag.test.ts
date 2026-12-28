import { expect, it, vi } from "vitest";
import { followPointer } from "./drag";

it("follows the pointer until it's let go, once", () => {
  const el = document.createElement("div");
  el.setPointerCapture = vi.fn();
  const move = vi.fn();
  const up = vi.fn();
  el.addEventListener("pointerdown", (e) => followPointer(e, move, up));
  el.dispatchEvent(new PointerEvent("pointerdown", { pointerId: 3, cancelable: true }));
  expect(el.setPointerCapture).toHaveBeenCalledWith(3);
  el.dispatchEvent(new PointerEvent("pointermove"));
  el.dispatchEvent(new PointerEvent("pointerup"));
  el.dispatchEvent(new PointerEvent("lostpointercapture"));
  el.dispatchEvent(new PointerEvent("pointermove"));
  expect(move).toHaveBeenCalledTimes(1);
  expect(up).toHaveBeenCalledTimes(1);
});
