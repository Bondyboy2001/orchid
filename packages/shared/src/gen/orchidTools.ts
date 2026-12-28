// Generated from app/src-tauri/src/copilot_tools.rs by `bun run bindings`. Do not edit.
// Orchid's tools for agents: how the chat shows each, and whether the window answers it.
export const ORCHID_TOOLS = {
  run_block: { title: "Run code block", kind: "execute", window: true },
  block_output: { title: "Read block output", kind: "read", window: true },
  typeset_errors: { title: "Check it compiles", kind: "read", window: true },
  page_errors: { title: "Check the page", kind: "read", window: true },
  lean_check: { title: "Check Lean file", kind: "read", window: true },
  search_vault: { title: "Search the vault", kind: "search", window: false },
  note_links: { title: "Read note links", kind: "read", window: false },
  pdf_annotations: { title: "Read PDF annotations", kind: "read", window: true },
  read_pdf_pages: { title: "Read PDF pages", kind: "read", window: false },
  extract_pdf_figure: { title: "Extract PDF figure", kind: "read", window: false },
  run_all_blocks: { title: "Run all code blocks", kind: "execute", window: true },
  restart_kernel: { title: "Restart kernel", kind: "execute", window: true },
  outline: { title: "Read outline", kind: "read", window: true },
  open_in_orchid: { title: "Open in Orchid", kind: "other", window: true },
  orchid_help: { title: "Read Orchid's guide", kind: "read", window: true },
  audit_textbook_note: { title: "Check textbook", kind: "read", window: false },
  fix_textbook_note: { title: "Clean up textbook", kind: "edit", window: false },
  repair_textbook_passages: { title: "Repair textbook passages", kind: "edit", window: false },
} as const;
