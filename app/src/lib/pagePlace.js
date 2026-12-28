// Put first in every HTML page shown beside its editor (served by
// `pages.rs`, and by the mock). The preview draws the page again at each
// save; this keeps its place: it tells the preview where the page is
// scrolled, and the next page goes back there once it's laid out (the
// preview names its frame `orchid-place:<x>,<y>`).
(() => {
  const place = /^orchid-place:([\d.]+),([\d.]+)$/.exec(window.name);
  if (place) {
    window.name = "";
    addEventListener("load", () => scrollTo(Number(place[1]), Number(place[2])));
  }
  let frame = 0;
  addEventListener(
    "scroll",
    () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => parent.postMessage({ orchidPlace: [scrollX, scrollY] }, "*"));
    },
    { passive: true },
  );
  // Errors go to the preview: the last 20 different ones, 500 characters each.
  const sent = [];
  const report = (msg) => {
    if (!msg) return;
    const text = String(msg).slice(0, 500);
    if (sent.includes(text)) return;
    if (sent.length >= 20) sent.shift();
    sent.push(text);
    parent.postMessage({ orchidError: text }, "*");
  };
  const show = (v) => {
    if (v && typeof v === "object") {
      if ("message" in v) return String(v.message);
      try {
        return JSON.stringify(v);
      } catch {
        return String(v);
      }
    }
    return String(v);
  };
  addEventListener("error", (e) => {
    const loc = e.lineno ? ` (line ${e.lineno})` : "";
    report((e.message || "Script error") + loc);
  });
  addEventListener("unhandledrejection", (e) => {
    const r = e.reason;
    report(`Unhandled promise rejection: ${r ? show(r) : "no reason"}`);
  });
  // Shader compile logs from three.js / WebGL come through console.error.
  const logged = console.error;
  console.error = function (...args) {
    try {
      report(`console.error: ${args.map(show).join(" ")}`);
    } catch {
      // Reporting must never break the page's own logging.
    }
    return logged.apply(this, args);
  };
})();
