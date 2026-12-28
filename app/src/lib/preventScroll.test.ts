import { describe, expect, it } from "vitest";
import { installPreventScrollGuard, isAppleWebKit } from "./preventScroll";

describe("preventScroll guard", () => {
  it("restores ancestor scroll positions when native focus ignores preventScroll", () => {
    const scroller = document.createElement("div");
    const content = document.createElement("div");
    scroller.appendChild(content);
    document.body.appendChild(scroller);

    scroller.scrollTop = 420;
    scroller.scrollLeft = 18;

    const proto: Pick<HTMLElement, "focus"> = {
      focus(this: HTMLElement) {
        // Simulate macOS 26/27 WKWebView ignoring { preventScroll: true }.
        scroller.scrollTop = 9999;
        scroller.scrollLeft = 200;
      },
    };
    const restore = installPreventScrollGuard(proto);
    try {
      proto.focus.call(content, { preventScroll: true });
      expect(scroller.scrollTop).toBe(420);
      expect(scroller.scrollLeft).toBe(18);
    } finally {
      restore();
      scroller.remove();
    }
  });

  it("allows scrolling when preventScroll is not requested", () => {
    const scroller = document.createElement("div");
    const content = document.createElement("div");
    scroller.appendChild(content);
    document.body.appendChild(scroller);

    scroller.scrollTop = 100;

    const proto = {
      focus(this: HTMLElement) {
        scroller.scrollTop = 500;
      },
    };
    const restore = installPreventScrollGuard(proto);
    try {
      proto.focus.call(content);
      expect(scroller.scrollTop).toBe(500);
    } finally {
      restore();
      scroller.remove();
    }
  });

  it("detects Apple WebKit by navigator.vendor (including WKWebView without Version/ in UA)", () => {
    expect(isAppleWebKit({ vendor: "Apple Computer, Inc." })).toBe(true);
    expect(isAppleWebKit({ vendor: "Google Inc." })).toBe(false);
    expect(isAppleWebKit({ vendor: "" })).toBe(false);
  });
});
