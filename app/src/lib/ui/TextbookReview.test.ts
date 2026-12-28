import { flushSync, mount, unmount } from "svelte";
import { expect, test, vi } from "vitest";
import type { Orchid } from "../app.svelte";
import TextbookReview from "./TextbookReview.svelte";

const textbookPreview = vi.fn(async () => ({
    stable: true, preservation:{bodyRetention:100,captionChecks:2},
    chapters:[{title:"Chapter 1",originalLine:1,line:2,structural:2,quality:1}],
    evidence: [["old token", "new token", 5]],
    candidate: "repaired", sections: [], findings: [{line: 1, page: 2, message: "Check sign"}],
    changes: [{line: 1, before: "original", after: "repaired"}], pdf: {path:"Books/.pdf/book.pdf"},
}));

test.each([true, false])("preview protects concurrent edits (%s) and supports undo", async (concurrent) => {
  const target = document.createElement("div");
  const doc = {text:"original"};
  const app = {
    workspace:{activePath:"Books/Book.md"}, ui:{overlay:{kind:"textbook-review"}}, locked:new Set(),
    docs:{ peek:()=>doc, openText:()=>doc.text, flush:async()=>{},
      edit:(_path:string,fn:()=>string)=>{doc.text=fn();return true;} },
    backend:{textbookPreview, keepNoteVersion:vi.fn(async()=>{if(concurrent)doc.text="external";})},
  } as unknown as Orchid;
  const view = mount(TextbookReview,{target,props:{app}});
  try {
    flushSync();
    await vi.waitFor(()=>expect(target.querySelector("footer button")).toBeTruthy());
    const checkbox = target.querySelector<HTMLInputElement>("input")!;
    checkbox.checked = true;
    checkbox.dispatchEvent(new Event("change", {bubbles:true}));
    flushSync();
    expect(textbookPreview).toHaveBeenLastCalledWith("Books/Book.md", "original", false);
    await vi.waitFor(()=>expect(target.querySelector("footer button")).toBeTruthy());
    const button = target.querySelector<HTMLButtonElement>("footer button")!;
    target.querySelectorAll<HTMLButtonElement>("nav button")[1].click();
    flushSync();
    expect(target.textContent).toContain("2 structural flags");
    expect(target.textContent).toContain("100.000% normalized body words retained");
    expect(doc.text).toBe("original");
    button.click();
    await vi.waitFor(()=>expect(doc.text).toBe(concurrent ? "external" : "repaired"));
    if (!concurrent) {
      button.click();
      await vi.waitFor(()=>expect(doc.text).toBe("original"));
    }
  } finally {await unmount(view);}
});

test("a notebook never reaches document access or preview", async () => {
  const target = document.createElement("div");
  const docs = {peek:vi.fn(), openText:vi.fn()};
  const app = {workspace:{activePath:"Books/study.notebook"},docs} as unknown as Orchid;
  const view = mount(TextbookReview,{target,props:{app}});
  try {
    flushSync();
    expect(docs.peek).not.toHaveBeenCalled();
    expect(docs.openText).not.toHaveBeenCalled();
    expect(target.textContent).toContain("Open a Markdown book first");
  } finally {await unmount(view);}
});

test("all review tabs open the corresponding source line or PDF page", async () => {
  const target = document.createElement("div");
  const path = "Books/Book.md";
  const open = vi.fn();
  const app = {
    workspace: { activePath: path }, ui: { overlay: { kind: "textbook-review" } }, locked: new Set(),
    docs: { peek: () => ({}), openText: () => "original" },
    backend: { textbookPreview },
    vault: { loadCompanionPdf: vi.fn(async () => {}) },
    open, closeOverlay: vi.fn(),
  } as unknown as Orchid;
  const view = mount(TextbookReview, { target, props: { app } });
  try {
    flushSync();
    const tabs = () => Array.from(target.querySelectorAll<HTMLButtonElement>("nav button"));
    await vi.waitFor(() => expect(tabs()).toHaveLength(4));
    for (const [index, name] of ["Review", "Chapters", "Changes", "PDF evidence"].entries()) {
      expect(tabs()[index].textContent).toContain(name);
      tabs()[index].click();
      flushSync();
      const buttons = target.querySelectorAll<HTMLButtonElement>("article button");
      buttons[0].click();
      if (index === 3) {
        expect(app.vault.loadCompanionPdf).toHaveBeenCalledWith("Books/.pdf/book.pdf");
        await vi.waitFor(() => expect(open).toHaveBeenLastCalledWith("Books/.pdf/book.pdf", { newTab: true, page: 5 }));
      } else {
        expect(open).toHaveBeenLastCalledWith(path, { line: 1 });
      }
      if (index === 0) {
        buttons[1].click();
        expect(app.vault.loadCompanionPdf).toHaveBeenCalledWith("Books/.pdf/book.pdf");
        await vi.waitFor(() => expect(open).toHaveBeenLastCalledWith("Books/.pdf/book.pdf", { newTab: true, page: 2 }));
      }
    }
  } finally {
    await unmount(view);
  }
});
