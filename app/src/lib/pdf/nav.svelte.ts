// What a sidebar shows of a PDF on screen: its outline, its annotations
// and the page showing. The `PdfView` showing it keeps these up to date and
// does what the panels ask (go to an entry, delete an annotation). Part of
// the PDF module.
import { untrack } from "svelte";
import type { PdfAnnotation, PdfOutlineItem } from "./model";

interface PdfNavActions {
  goToOutline(item: PdfOutlineItem): void;
  goToAnnotation(annotation: PdfAnnotation): void;
  deleteAnnotation(annotation: PdfAnnotation): void;
}

export class PdfNav {
  /** The page showing (1-based). */
  page = $state(1);
  /** Null until read. */
  outline = $state.raw<PdfOutlineItem[] | null>(null);
  /** Null until read: they are read only while the Annotations panel shows. */
  annotations = $state.raw<PdfAnnotation[] | null>(null);
  /** How many panels want the annotations. */
  watching = $state(0);
  readonly actions: PdfNavActions;

  constructor(actions: PdfNavActions) {
    this.actions = actions;
  }

  /** Keep the annotations current until the returned function is called.
   *  (Safe in an effect: it doesn't make the effect depend on `watching`.) */
  watch(): () => void {
    untrack(() => this.watching++);
    return () => untrack(() => this.watching--);
  }
}

