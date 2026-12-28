// Find in a live website (⌘F), as the note editor finds: every match painted,
// the one gone to stronger and counted. Painting with highlights leaves the
// page's own elements alone. Gives `{ current, total }`; `current` counts from
// 1, and is 0 on none of them.
(() => {
  /** Matches painted either side of the current one: a letter can have 100,000. */
  const PAINTED = 500;
  const NOT_TEXT = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "TEXTAREA", "SELECT", "IFRAME", "OBJECT", "VIDEO", "AUDIO", "CANVAS", "HEAD"]);
  const sheet = new CSSStyleSheet();
  /** The match last gone to. The page may have changed since. */
  let at = null;

  /** The page's text as it reads: spaces run together as they are drawn, a
   *  line break between blocks. `nodes[i]`'s text starts at `starts[i]`;
   *  `maps[i]` has each character's place in the node, where they differ. */
  function read() {
    const page = { text: "", starts: [], nodes: [], maps: [], roots: [document] };
    const pieces = [];
    let length = 0;
    let last = "\n";
    const put = (piece) => {
      pieces.push(piece);
      length += piece.length;
      last = piece[piece.length - 1];
    };
    const breakLine = () => {
      if (last !== "\n") put("\n");
    };
    const add = (node, kept) => {
      let text = node.data;
      let map = null;
      if (/[\n\t\r\f\u00a0\u00ad\u200b]| {2}/.test(text) || (text[0] === " " && !kept && /\s/.test(last))) {
        const out = [];
        map = [];
        let before = last;
        for (let i = 0; i < text.length; i++) {
          let c = text[i];
          if (c === "\u00ad" || c === "\u200b") continue;
          if (c === "\u00a0") c = " ";
          else if (/[ \n\t\r\f]/.test(c)) {
            if (kept) c = c === "\n" ? c : " ";
            else if (before === " " || before === "\n") continue;
            else c = " ";
          }
          out.push(c);
          map.push(i);
          before = c;
        }
        text = out.join("");
      }
      if (!text) return;
      page.starts.push(length);
      page.nodes.push(node);
      page.maps.push(map);
      put(text);
    };
    const walk = (nodes, shown, kept) => {
      for (const node of nodes) {
        if (node.nodeType === Node.TEXT_NODE) {
          if (shown) add(node, kept);
          continue;
        }
        if (node.nodeType !== Node.ELEMENT_NODE || NOT_TEXT.has(node.tagName)) continue;
        if (node.tagName === "BR") {
          breakLine();
          continue;
        }
        const style = getComputedStyle(node);
        if (style.display === "none" || style.contentVisibility === "hidden") continue;
        const inline = /^(inline|contents|ruby)/.test(style.display);
        if (!inline) breakLine();
        const root = node.shadowRoot;
        if (root) page.roots.push(root);
        const slotted = node.tagName === "SLOT" ? node.assignedNodes() : [];
        const shut = node.tagName === "DETAILS" && !node.open;
        const inside = slotted.length ? slotted : shut ? [node.querySelector(":scope > summary")].filter(Boolean) : (root ?? node).childNodes;
        walk(inside, style.visibility === "visible", /^(pre|break)/.test(style.whiteSpace));
        if (!inline) breakLine();
      }
    };
    if (document.body) walk([document.body], true, false);
    page.text = pieces.join("");
    return page;
  }

  /** The index of the last of the ascending `values` that is at most `value`. */
  function lastUpTo(values, value) {
    let lo = 0;
    let hi = values.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (values[mid] <= value) lo = mid + 1;
      else hi = mid;
    }
    return lo - 1;
  }

  /** The range of the text from `from` to `to`. */
  function rangeOf(page, from, to) {
    const place = (i) => {
      const n = lastUpTo(page.starts, i);
      const offset = i - page.starts[n];
      return [page.nodes[n], page.maps[n]?.[offset] ?? offset];
    };
    const [startContainer, startOffset] = place(from);
    const [endContainer, end] = place(to - 1);
    return { startContainer, startOffset, endContainer, endOffset: end + 1 };
  }

  function live({ startContainer, startOffset, endContainer, endOffset }) {
    const range = document.createRange();
    range.setStart(startContainer, startOffset);
    range.setEnd(endContainer, endOffset);
    return range;
  }

  function matchesIn(text, { query, caseSensitive, wholeWord, regexp }) {
    const found = { from: [], to: [] };
    // Typed quotes find the curly ones pages are set with.
    const source = regexp
      ? query
      : query.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&").replace(/\s+/g, " +").replace(/['‘’]/g, "['‘’]").replace(/["“”]/g, "[\"“”]");
    let pattern;
    try {
      pattern = new RegExp(source, caseSensitive ? "gmu" : "gimu");
    } catch {
      return found;
    }
    const word = (i) => /[\p{L}\p{N}_]/u.test(text[i] ?? "");
    const inWord = (i) => word(i - 1) && word(i);
    for (const match of text.matchAll(pattern)) {
      const from = match.index;
      const to = from + match[0].length;
      if (from === to) continue;
      if (wholeWord && (inWord(from) || inWord(to))) continue;
      found.from.push(from);
      found.to.push(to);
    }
    return found;
  }

  /** The first match not scrolled past, or 0. */
  function firstInView(page, { from, to }) {
    let looked = -1;
    let passed = -1;
    for (let i = 0; i < from.length; i++) {
      const n = lastUpTo(page.starts, from[i]);
      if (n === passed) continue;
      if (n !== looked) {
        looked = n;
        const whole = document.createRange();
        whole.selectNodeContents(page.nodes[n]);
        if (whole.getBoundingClientRect().bottom <= 0) {
          passed = n;
          continue;
        }
      }
      if (live(rangeOf(page, from[i], to[i])).getBoundingClientRect().bottom > 0) return i;
    }
    return 0;
  }

  /** Scroll whatever holds `range` until it shows, to the middle if it didn't. */
  function reveal(range) {
    const bring = (scroller, box) => {
      const r = range.getBoundingClientRect();
      // Room for a header that stays at the top.
      const room = Math.min(80, (box.bottom - box.top) / 4);
      const top = r.top < box.top + room || r.bottom > box.bottom - room / 2 ? (r.top + r.bottom - box.top - box.bottom) / 2 : 0;
      const left = r.left < box.left || r.right > box.right ? (r.left + r.right - box.left - box.right) / 2 : 0;
      if (top || left) scroller.scrollBy({ top, left, behavior: "instant" });
    };
    const page = document.scrollingElement ?? document.documentElement;
    let el = range.startContainer.parentElement ?? range.startContainer.getRootNode().host;
    while (el && el !== page) {
      const style = getComputedStyle(el);
      if (el !== document.body && /auto|scroll/.test(style.overflow)) bring(el, el.getBoundingClientRect());
      if (style.position === "fixed") return;
      el = el.assignedSlot ?? el.parentElement ?? el.getRootNode().host;
    }
    bring(page, { top: 0, left: 0, bottom: innerHeight, right: innerWidth });
  }

  function paint(page, { from, to }, current, colours) {
    sheet.replaceSync(
      `::highlight(orchid-find){background-color:${colours[0]}}::highlight(orchid-find-current){background-color:${colours[1]}}`,
    );
    for (const root of page.roots) {
      if (!root.adoptedStyleSheets.includes(sheet)) root.adoptedStyleSheets = [...root.adoptedStyleSheets, sheet];
    }
    const others = new Highlight();
    const near = Math.max(0, current);
    for (let i = Math.max(0, near - PAINTED); i < Math.min(from.length, near + PAINTED); i++) {
      if (i !== current) others.add(new StaticRange(rangeOf(page, from[i], to[i])));
    }
    CSS.highlights.set("orchid-find", others);
    if (current < 0) CSS.highlights.delete("orchid-find-current");
    else CSS.highlights.set("orchid-find-current", new Highlight(new StaticRange(at)));
  }

  function clear() {
    CSS.highlights.delete("orchid-find");
    CSS.highlights.delete("orchid-find-current");
  }

  /** `step`: "type" goes to the first match from the last one gone to on (or
   *  from what's in view), "next" and "previous" on from it; "show" stays put.
   *  "close" leaves the match selected, as the editor does. */
  window.__orchidFind = ({ step, colours, ...search }) => {
    if (at && !(at.startContainer.isConnected && at.startOffset < at.startContainer.data.length)) at = null;
    if (step === "close" || !search.query) {
      clear();
      if (step === "close" && at && at.endContainer.isConnected && at.endOffset <= at.endContainer.data.length) {
        getSelection()?.setBaseAndExtent(at.startContainer, at.startOffset, at.endContainer, at.endOffset);
      }
      return { current: 0, total: 0 };
    }
    const page = read();
    const found = matchesIn(page.text, search);
    const total = found.from.length;
    if (!total) {
      clear();
      return { current: 0, total };
    }
    // Where the last match gone to is now: on match `here`, or just before match `after`.
    let here = -1;
    let after = -1;
    const n = at ? page.nodes.indexOf(at.startContainer) : -1;
    if (n >= 0) {
      const map = page.maps[n];
      const offset = map ? Math.max(0, map.findIndex((o) => o >= at.startOffset)) : at.startOffset;
      const place = page.starts[n] + offset;
      const before = lastUpTo(found.from, place);
      if (found.from[before] === place) here = before;
      after = here >= 0 ? here : before + 1;
    } else if (step !== "show") {
      after = firstInView(page, found);
    }
    let current = here;
    if (step === "type") current = after % total;
    else if (step === "next") current = (here >= 0 ? here + 1 : after) % total;
    else if (step === "previous") current = (after - 1 + total) % total;
    if (current >= 0) {
      at = rangeOf(page, found.from[current], found.to[current]);
      if (step !== "show") reveal(live(at));
    }
    paint(page, found, current, colours);
    return { current: current + 1, total };
  };
})();
