// Data behind the search panel. No DOM.
import { detailOf, type Backend, type ExactSearch, type SearchHit, type VaultEvent } from "../ipc";
import { SvelteSet } from "svelte/reactivity";
import { isPdf, movedPath, under } from "../paths";
import { type Frame, nextFrame } from "../frame";
import { splitTagQuery } from "../tags";
import { OPEN_TASK, OPEN_TASKS_QUERY } from "../openTasks";

/** Whether `query` is worth searching: two letters or digits, or a tag
 *  filter (`#a`, `tag:a`), which may be a single letter. */
export function searchable(query: string): boolean {
  return splitTagQuery(query).tags.length > 0 || query.replace(/[^\p{L}\p{N}]/gu, "").length >= 2;
}

export class SearchPanel {
  query = $state("");
  hits = $state.raw<SearchHit[]>([]);
  running = $state(false);
  error = $state<string | null>(null);
  /** Match case / whole word / regex; any on scans the notes' text. */
  options = $state<ExactSearch>({ matchCase: false, wholeWord: false, regex: false });
  /** The Replace row is open: the search is exact then, so the list is what
   *  would be replaced. */
  replacing = $state(false);
  replacement = $state("");
  /** Where the results list was scrolled to, restored when the panel returns. */
  scrollTop = 0;
  /** The files with all their matches listed, not the first few. */
  readonly expanded = new SvelteSet<string>();
  /** Active result type filter, preserved when switching sidebar tabs. */
  scope = $state<"all" | "notes" | "pdfs">("all");
  #seq = 0;
  #backend: Backend;
  #frame: Frame;

  constructor(backend: Backend, { frame = nextFrame }: { frame?: Frame } = {}) {
    this.#backend = backend;
    this.#frame = frame;
  }

  /** Search; hits stream into `hits`. A newer call cancels the older one's
   *  output. Into an empty list the first hit shows at once; the rest are added
   *  once per frame (one re-render per frame, not per hit). The last search's
   *  hits stay until then, so the files that still match keep their rows. */
  async run(query: string) {
    const seq = ++this.#seq;
    this.scrollTop = 0;
    this.expanded.clear();
    this.query = query;
    this.error = null;
    const exact = this.tasks ? { matchCase: false, wholeWord: false, regex: true } : this.exact;
    if (exact ? !query : !searchable(query)) {
      this.hits = [];
      this.running = false;
      return;
    }
    this.running = true;
    let stale = this.hits.length > 0;
    let pending: SearchHit[] = [];
    let scheduled = false;
    const flush = () => {
      scheduled = false;
      if (seq === this.#seq && pending.length) {
        this.hits = stale ? pending : this.hits.concat(pending);
        stale = false;
      }
      pending = [];
    };
    try {
      await this.#backend.search(this.tasks ? OPEN_TASK : query, 100, (hit) => {
        if (seq !== this.#seq) return;
        if (!stale && this.hits.length === 0 && pending.length === 0) {
          this.hits = [hit];
          return;
        }
        pending.push(hit);
        if (!scheduled) {
          scheduled = true;
          this.#frame(flush);
        }
      }, exact);
    } catch (e) {
      if (seq === this.#seq) this.error = detailOf(e); // "Invalid regex", not "Internal error: …"
    } finally {
      flush();
      if (seq === this.#seq) {
        if (stale) this.hits = []; // nothing found
        // With no PDFs found their tab isn't there to leave.
        if (this.scope === "pdfs" && !this.hits.some((h) => isPdf(h.path))) this.scope = "all";
        this.running = false;
      }
    }
  }

  get exact(): ExactSearch | undefined {
    const o = this.options;
    return this.replacing || o.matchCase || o.wholeWord || o.regex ? { ...o } : undefined;
  }

  /** Whether what's listed is the open tasks, not a search. */
  get tasks(): boolean {
    return !this.replacing && this.query.trim() === OPEN_TASKS_QUERY;
  }

  toggleReplace(query = this.query) {
    this.replacing = !this.replacing;
    void this.run(query);
  }

  toggle(option: keyof ExactSearch, query = this.query) {
    this.options[option] = !this.options[option];
    void this.run(query);
  }

  /** Keep the results pointing at real files: follow renames, drop deletions. */
  changed(event: VaultEvent) {
    if (event.type === "renamed") {
      const { from, to } = event;
      if (!this.hits.some((h) => under(h.path, from))) return;
      this.hits = this.hits.map((h) => {
        const path = movedPath(h.path, from, to);
        return path === null ? h : { ...h, path };
      });
    } else if (event.type === "removed") {
      if (this.hits.some((h) => under(h.path, event.path))) this.hits = this.hits.filter((h) => !under(h.path, event.path));
    }
  }
}
