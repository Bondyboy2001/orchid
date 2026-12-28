<script lang="ts">
  import { onMount, tick } from "svelte";
  import { LANGUAGES } from "@orchid/shared/gen/languages";
  import type { Orchid } from "../app.svelte";
  import { fileIcon } from "../icons/fileIcons";
  import type { FolderEnv } from "../ipc";
  import { canonicalLanguage, notebookLanguage } from "../notebook/notebook";
  import { extensionOf, fileName, isNotebook, parentOf } from "../paths";
  import { errorMessage } from "../primitives/errorMessage";
  import FileKindIcon from "./FileKindIcon.svelte";
  import Icon from "./Icon.svelte";
  import Modal from "./Modal.svelte";

  let { app, folder }: { app: Orchid; folder: string } = $props();

  const FIELDS = {
    python: { version: "Python version", packages: "Packages", noun: "Packages", example: "pygame" },
    julia: { version: "", packages: "Packages", noun: "Packages", example: "DataFrames" },
    r: { version: "", packages: "Packages", noun: "Packages", example: "ggplot2" },
    rust: { version: "Rust edition", packages: "Crates", noun: "Crates", example: "serde" },
    c: { version: "C standard", packages: "Libraries and flags", noun: "Libraries", example: "sqlite3" },
    cpp: { version: "C++ standard", packages: "Libraries and flags", noun: "Libraries", example: "sdl2" },
  } as const;
  type Language = keyof typeof FIELDS;
  const languages = Object.keys(FIELDS) as Language[];
  const rowOf = (lang: Language) => LANGUAGES.find((row) => row.id === lang);

  function initialLanguage(forFolder: string): Language {
    function sourceLanguage(path: string) {
      const ext = extensionOf(path).slice(1).toLowerCase();
      return languages.find((lang) => rowOf(lang)?.environment?.includes(ext));
    }

    const active = app.workspace.activePath;
    if (active && (parentOf(active) === forFolder || (forFolder && active.startsWith(forFolder + "/")))) {
      const lang = isNotebook(active)
        ? canonicalLanguage(notebookLanguage(app.docs.openText(active) ?? "") ?? "")
        : sourceLanguage(active);
      const match = languages.find((candidate) => candidate === lang);
      if (match) return match;
    }
    const counts = new Map<Language, number>();
    for (const path of app.vault?.files() ?? []) {
      if (forFolder ? !path.startsWith(forFolder + "/") : parentOf(path)) continue;
      const lang = sourceLanguage(path);
      if (lang) counts.set(lang, (counts.get(lang) ?? 0) + 1);
    }
    return languages.reduce((best, lang) => (counts.get(lang) ?? 0) > (counts.get(best) ?? 0) ? lang : best);
  }

  // svelte-ignore state_referenced_locally -- the language picked when opened
  let language = $state<Language>(initialLanguage(folder));
  const drafts = $state<Partial<Record<Language, FolderEnv>>>({});
  const draft = $derived(drafts[language]);
  const fields = $derived(FIELDS[language]);
  const name = $derived(rowOf(language)?.name ?? language);
  const scope = $derived(/^books\//i.test(folder) ? "book" : /^courses\//i.test(folder) ? "course" : null);
  const packageList = $derived(
    (draft?.packages ?? "")
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith("#")),
  );
  const autoTitle = $derived(
    draft?.version.trim()
      ? language === "rust"
        ? `Rust ${draft.version.trim()}`
        : language === "python"
          ? `Python ${draft.version.trim()}`
          : draft.version.trim().toUpperCase()
      : name,
  );
  let customizing = $state(false);
  let saving = $state(false);
  let error = $state("");
  let dialogEl = $state<HTMLDivElement>();

  let loadSeq = 0;
  async function load(lang: Language) {
    const seq = ++loadSeq;
    error = "";
    if (drafts[lang]) return;
    try {
      const settings = await app.backend.folderEnvSettings(folder, lang);
      if (seq === loadSeq) drafts[lang] = settings;
    } catch (reason) {
      if (seq === loadSeq) error = errorMessage(reason);
    }
  }

  function pickLanguage(lang: Language) {
    if (saving || lang === language) return;
    language = lang;
    void load(lang);
  }

  onMount(() => {
    void load(language);
    void tick().then(() => dialogEl?.focus());
    return () => void loadSeq++;
  });

  function close() {
    if (!saving) app.closeOverlay();
  }

  function onKey(event: KeyboardEvent) {
    if (event.key === "Escape") {
      event.preventDefault();
      close();
    }
    event.stopPropagation();
  }

  async function submit(event: SubmitEvent) {
    event.preventDefault();
    if (!draft || saving) return;
    saving = true;
    error = "";
    try {
      await app.backend.setupFolderEnv(folder, language, draft.version.trim(), draft.packages.trim());
      app.closeOverlay();
      app.notify(
        `${name} environment ready for ${folder ? fileName(folder) : "the vault root"}`,
      );
    } catch (reason) {
      error = errorMessage(reason);
    } finally {
      saving = false;
    }
  }
</script>

<Modal
  class="modal setup"
  aria-labelledby="environment-setup-title"
  tabindex={-1}
  bind:el={dialogEl}
  onkeydown={onKey}
  onclose={close}
>
  <header>
    <h2 id="environment-setup-title">Environment</h2>
    <p class="folder">
      <span class="folder-icon" aria-hidden="true">
        <FileKindIcon icon={fileIcon(folder || "Vault", "folder", false)} />
      </span>
      <span>{folder || "Vault root"}</span>
    </p>
    {#if scope}
      <p class="scope">All {name} notebooks and source files in this {scope} share this environment.</p>
    {/if}
  </header>

  <form onsubmit={submit}>
    <div class="segmented languages" role="radiogroup" aria-label="Language">
      {#each languages as lang (lang)}
        <button
          type="button"
          role="radio"
          aria-checked={lang === language}
          disabled={saving}
          onclick={() => pickLanguage(lang)}
        >
          {rowOf(lang)?.name}
        </button>
      {/each}
    </div>

    {#if draft}
      <div class="summary">
        <div class="summary-head">
          <span class="summary-title">{autoTitle}</span>
          <span class="badge" class:ready={draft.configured}>
            {#if draft.configured}<Icon name="check" />{/if}
            {draft.configured ? "Ready" : "Automatic"}
          </span>
        </div>
        {#if packageList.length}
          <ul class="pills" aria-label={fields.packages}>
            {#each packageList as pkg (pkg)}
              <li>{pkg}</li>
            {/each}
          </ul>
          {#if draft.detected.length}
            <p class="note">
              {draft.detected.length} {draft.detected.length === 1 ? "dependency" : "dependencies"} detected in this folder.
            </p>
          {/if}
        {:else}
          <p class="note">
            {fields.noun} and settings are handled automatically on run — no setup needed.
          </p>
        {/if}
      </div>

      <button
        type="button"
        class="customize-toggle"
        aria-expanded={customizing}
        disabled={saving}
        onclick={() => (customizing = !customizing)}
      >
        <Icon name={customizing ? "chevron-down" : "chevron-right"} />
        <span>Customize</span>
      </button>

      {#if customizing}
        <div class="custom">
          {#if fields.version}
            <label class="inline-field">
              <span>{fields.version}</span>
              <input
                value={draft.version}
                oninput={(event) => { if (draft) draft.version = event.currentTarget.value; }}
                required
                disabled={saving}
                spellcheck="false"
              />
            </label>
          {/if}
          <label class="stack-field">
            <span class="field-label">{fields.packages} <small>(one per line)</small></span>
            <textarea
              value={draft.packages}
              oninput={(event) => { if (draft) draft.packages = event.currentTarget.value; }}
              rows="3"
              disabled={saving}
              placeholder={fields.example}
              spellcheck="false"
            ></textarea>
          </label>
        </div>
      {/if}
    {:else if !error}
      <div class="summary loading">
        <p role="status" class="note">Checking {name} dependencies…</p>
      </div>
    {/if}

    {#if error}<p role="alert" class="error">{error}</p>{/if}

    <div class="actions">
      <button class="button" type="button" onclick={close} disabled={saving}>Cancel</button>
      {#if error && !draft}
        <button class="button primary" type="button" onclick={() => void load(language)}>Retry</button>
      {:else}
        <button class="button primary" type="submit" disabled={!draft || saving || (!!fields.version && !draft.version.trim())}>
          {saving ? "Saving…" : draft?.configured ? "Update" : "Save"}
        </button>
      {/if}
    </div>
  </form>
</Modal>

<style>
  :global(.modal.setup) {
    top: 50%;
    transform: translate(-50%, -50%);
    width: min(calc(25rem * var(--ui-scale)), 92vw);
    max-height: 88vh;
    overflow-y: auto;
    scrollbar-width: thin;
    padding: 18px;
    gap: 14px;
    outline: none;
  }
  header {
    display: grid;
    gap: 4px;
  }
  h2 {
    margin: 0;
    font-size: calc(16px * var(--ui-scale));
    font-weight: 700;
    line-height: 1.35;
    color: var(--fg);
  }
  p {
    margin: 0;
    line-height: 1.45;
    overflow-wrap: anywhere;
  }
  .folder {
    display: flex;
    align-items: center;
    gap: 6px;
    color: var(--fg-muted);
  }
  .folder-icon {
    display: flex;
    flex-shrink: 0;
    color: var(--fg-faint);
  }
  .scope {
    margin-top: 2px;
    color: var(--fg-faint);
    font-size: calc(12px * var(--ui-scale));
  }
  form {
    display: grid;
    gap: 12px;
  }
  .languages {
    display: flex;
    width: 100%;
  }
  .languages > button {
    flex: 1 1 0;
    min-width: 0;
    padding: 0 6px;
  }
  .summary {
    display: grid;
    gap: 8px;
    padding: 12px 14px;
    border-radius: var(--radius-lg);
    background: var(--soft);
  }
  .summary.loading {
    min-height: 58px;
    align-content: center;
  }
  .summary-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }
  .summary-title {
    font-weight: 600;
    color: var(--fg);
  }
  .badge {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    font-size: calc(12px * var(--ui-scale));
    color: var(--fg-faint);
  }
  .badge :global(svg.icon) {
    --icon-size: calc(13px * var(--ui-scale));
  }
  .badge.ready {
    color: var(--success);
  }
  .pills {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .pills li {
    padding: 2px 8px;
    border-radius: var(--radius-sm);
    background: var(--chip);
    box-shadow: var(--chip-shadow);
    color: var(--fg);
    font-family: var(--font-mono);
    font-size: calc(12px * var(--ui-scale));
  }
  .note {
    color: var(--fg-muted);
    font-size: calc(12.5px * var(--ui-scale));
  }
  .customize-toggle {
    justify-self: start;
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 4px 8px 4px 4px;
    margin: -4px 0;
    border: 0;
    border-radius: var(--radius-md);
    background: none;
    color: var(--fg-muted);
    font-size: calc(12.5px * var(--ui-scale));
    cursor: pointer;
  }
  .customize-toggle:hover:not(:disabled) {
    color: var(--fg);
  }
  .customize-toggle :global(svg.icon) {
    --icon-size: calc(14px * var(--ui-scale));
  }
  .custom {
    display: grid;
    gap: 10px;
  }
  .inline-field {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    color: var(--fg-muted);
  }
  .inline-field input {
    width: 8rem;
    height: calc(var(--field) * var(--ui-scale));
    padding: 0 10px;
  }
  .stack-field {
    display: grid;
    gap: 6px;
  }
  .field-label {
    color: var(--fg-muted);
  }
  .field-label small {
    color: var(--fg-faint);
    font-size: 0.92em;
  }
  input,
  textarea {
    min-width: 0;
    border: 0;
    border-radius: var(--radius-md);
    background: var(--soft);
    color: var(--fg);
    font: inherit;
    font-family: var(--font-mono);
    font-size: calc(12.5px * var(--ui-scale));
  }
  textarea {
    padding: 8px 10px;
    resize: vertical;
  }
  input:focus,
  textarea:focus {
    background: var(--bg);
    box-shadow: 0 0 0 2px var(--accent);
    outline: none;
  }
  .error {
    color: var(--danger);
    font-size: calc(12.5px * var(--ui-scale));
    max-height: 10rem;
    overflow: auto;
    white-space: pre-wrap;
  }
  .actions {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: var(--gap);
    margin-top: 4px;
  }
</style>
