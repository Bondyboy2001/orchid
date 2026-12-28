// How a tab's split view shares out its width: the file's text on the left,
// what it shows on the right (a note's reading view, an HTML page, Typst or
// LaTeX pages, a manim scene). One share for every file and every kind of
// preview, so they all match, kept across launches (SplitView.svelte).
import { defaultStorage, writeJson } from "../storage";

const KEY = "orchid:split";
const FULL_KEY = "orchid:split-full";
/** Neither side is squeezed narrower than this share of the tab. */
export const SPLIT_MIN = 0.15;
export const SPLIT_DEFAULT = 0.5;

function clampSplit(share: number) {
  return Number.isFinite(share) ? Math.min(1 - SPLIT_MIN, Math.max(SPLIT_MIN, share)) : SPLIT_DEFAULT;
}

function loadFull() {
  try {
    return defaultStorage()?.getItem(FULL_KEY) === "1";
  } catch {
    return false;
  }
}

function load() {
  try {
    const saved = defaultStorage()?.getItem(KEY);
    return saved ? clampSplit(Number(saved)) : SPLIT_DEFAULT;
  } catch {
    return SPLIT_DEFAULT;
  }
}

class SplitShare {
  /** The left side's share of the tab's width, 0–1. */
  value = $state(load());
  /** The preview fills the whole tab, the text hidden (the share is kept
   *  for when it comes back). */
  full = $state(loadFull());

  set(share: number) {
    this.value = clampSplit(share);
  }

  /** Keep it for next launch. */
  save() {
    writeJson(defaultStorage(), KEY, this.value);
    writeJson(defaultStorage(), FULL_KEY, this.full ? 1 : 0);
  }
}

export const splitShare = new SplitShare();
