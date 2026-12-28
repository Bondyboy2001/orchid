<script lang="ts">
  // Settings (⌘,): a tab per area, under a search that finds settings in every
  // tab and shows them, working, in place of the tab. Changes apply at once; a
  // value that can't be taken shows why and isn't applied. Escape clears the
  // search, then closes Settings. Hotkeys has a row per command: its shortcut
  // is clicked, then the new one pressed (⌫ for none, Escape to keep it).
  import { errorMessage } from "../primitives/errorMessage";
  import { primaryKey } from "../platform";
  import { onMount } from "svelte";
  import Icon, { type IconName } from "./Icon.svelte";
  import Marked from "./Marked.svelte";
  import type { Orchid } from "../app.svelte";
  import type { DiagnosticsReport, ToolCheck } from "../ipc/backend";
  import { Copied, writeClipboard } from "./copied.svelte";
  import { matchesSection, SETTINGS_TABS, searchSettings, type SettingRow, type SettingsTab } from "../settingsIndex";
  import { matchParts, type Command } from "../state/palette.svelte";
  import { eventLabel, labelKeys } from "../state/hotkeys.svelte";
  import { isSwitch, LINE_LENGTH, type SettingsValues } from "../state/settings.svelte";
  import Slider from "../primitives/Slider.svelte";
  import type { ViewMode } from "../state/workspace.svelte";
  import FontSizeSlider from "./FontSizeSlider.svelte";
  import FontSelect from "./FontSelect.svelte";
  import SettingsSample from "./SettingsSample.svelte";
  import SettingsCopilot from "./SettingsCopilot.svelte";
  import SettingsSystem from "./SettingsSystem.svelte";
  import SettingsVaults from "./SettingsVaults.svelte";
  import { fontsFor, type FontId, type FontKind } from "../fonts/fonts";
  import { isDark, THEMES, type ThemeId } from "../themes";
  import Modal from "./Modal.svelte";

  let { app }: { app: Orchid } = $props();

  const VIEWS: { mode: ViewMode; label: string; icon: IconName }[] = [
    { mode: "read", label: "Reading", icon: "book-open" },
    { mode: "edit", label: "Editing", icon: "pencil" },
    { mode: "raw", label: "Raw", icon: "code" },
  ];

  let tab = $state<SettingsTab["id"]>("editor");
  let query = $state("");
  let input: HTMLInputElement;
  const searching = $derived(query.trim() !== "");
  const COPILOT = SETTINGS_TABS.find((t) => t.id === "copilot")!;
  const VAULTS = SETTINGS_TABS.find((t) => t.id === "vaults")!;
  const HOTKEYS = SETTINGS_TABS.find((t) => t.id === "hotkeys")!;
  const SYSTEM = SETTINGS_TABS.find((t) => t.id === "system")!;
  const foundVaults = $derived(
    searching ? app.recent.filter((v) => matchesSection("vaults", query, `${v.name} ${v.root}`)) : app.recent,
  );
  const vaultsMatch = $derived(foundVaults.length > 0 || matchesSection("vaults", query));
  const systemMatch = $derived(matchesSection("system", query));
  /** Every command, by name, with its shortcut. */
  const commands = $derived(app.commands().sort((a, b) => a.title.localeCompare(b.title)));
  const defaults = $derived(app.defaultShortcuts());
  const foundCommands = $derived(searching ? commands.filter((c) => matchesSection("hotkeys", query, c.title)) : commands);
  const sections = $derived.by(() => {
    if (!searching) return SETTINGS_TABS.filter((t) => t.id === tab).map((t) => ({ tab: t, rows: t.rows }));
    const found = searchSettings(query).filter((f) => f.tab.id !== "hotkeys" && f.tab.id !== "vaults" && f.tab.id !== "system");
    if (matchesSection("copilot", query)) found.push({ tab: COPILOT, rows: [] });
    if (vaultsMatch) found.push({ tab: VAULTS, rows: [] });
    if (foundCommands.length) found.push({ tab: HOTKEYS, rows: [] });
    if (systemMatch) found.push({ tab: SYSTEM, rows: [] });
    return found;
  });

  let snippetsBusy = $state(false);
  let modelsLoading = $state(false);
  const copilotShown = $derived(sections.some((f) => f.tab.id === "copilot"));
  const systemShown = $derived(sections.some((f) => f.tab.id === "system"));

  let diag = $state<DiagnosticsReport | null>(null);
  let diagLoading = $state(false);
  const diagCopied = new Copied();

  async function loadDiagnostics() {
    if (diagLoading) return;
    diagLoading = true;
    try {
      diag = await app.backend.diagnosticsReport();
    } catch (e) {
      app.notify(errorMessage(e));
    } finally {
      diagLoading = false;
    }
  }

  $effect(() => {
    if (systemShown && !diag && !diagLoading) {
      void loadDiagnostics();
    }
  });

  function formatTool(t: ToolCheck): string {
    return `- ${t.name} (${t.command}): ${t.found ? t.path : "not found"}`;
  }

  async function copyDiagnostics() {
    if (!diag) return;
    const kernels = diag.kernels;
    const kernelsFound = kernels.filter((k) => k.found).length;
    const compilers = diag.tools.filter((t) => t.category === "compiler");
    const compilersFound = compilers.filter((t) => t.found).length;
    const scripting = diag.tools.filter((t) => t.category === "scripting");
    const scriptingFound = scripting.filter((t) => t.found).length;
    const lines = [
      `Orchid ${diag.version} (${diag.os}/${diag.arch})`,
      `Vault entries: ${app.vault.entryCount}`,
      `CSS snippets: ${app.snippets.length ? app.snippets.join(", ") : "none"}`,
      "",
      `Kernels (${kernelsFound}/${kernels.length}):`,
      ...kernels.map((k) => `- ${k.name} (${k.language}): ${k.found ? `${k.kernelName ?? k.language} — ${k.path}` : "not found"}`),
      "",
      `Compiled & Export (${compilersFound}/${compilers.length}):`,
      ...compilers.map(formatTool),
      "",
      `Scripting & Documents (${scriptingFound}/${scripting.length}):`,
      ...scripting.map(formatTool),
    ];
    await diagCopied.copy(() => writeClipboard(lines.join("\n")), true, 1800);
    if (!diagCopied.on) app.notify("Couldn't copy diagnostics to clipboard.");
  }

  async function refreshModels(force = false) {
    if (modelsLoading) return;
    modelsLoading = true;
    try {
      const copilot = await app.loadCopilot();
      await copilot.surveyModels(force);
    } finally {
      modelsLoading = false;
    }
  }

  let snippetPicker: HTMLInputElement;

  async function reloadSnippets(file?: File) {
    snippetsBusy = true;
    try {
      if (file) {
        snippetPicker.value = "";
        const root = app.vault.info?.root;
        if (!root) throw new Error("Open a vault to upload CSS snippets");
        if (!/^[^.].*\.css$/i.test(file.name) || file.size > 512 * 1024) {
          throw new Error("Choose a .css file up to 512 KB");
        }
        await app.backend.importSnippet(root, file.name.slice(0, -4), await file.text());
      }
      const names = await app.reloadSnippets();
      app.notify(names.length ? `Loaded ${names.length} CSS snippet${names.length === 1 ? "" : "s"}` : "No CSS snippets found in .orchid/snippets/");
    } catch (error) {
      app.notify(errorMessage(error));
    } finally {
      snippetsBusy = false;
    }
  }

  /** The command whose new shortcut is being pressed. */
  let recording = $state<string | null>(null);
  function record(id: string | null) {
    recording = id;
    app.hotkeys.recording = id !== null;
  }
  $effect(() => () => (app.hotkeys.recording = false));

  /** A key pressed for the shortcut being recorded. */
  function recordKey(e: KeyboardEvent) {
    e.preventDefault();
    const id = recording!;
    if (e.key === "Escape") return record(null);
    const label = (e.key === "Backspace" || e.key === "Delete") && !primaryKey(e) ? "" : eventLabel(e);
    // Modifiers alone, or keys no shortcut uses: still waiting.
    if (label === null) return;
    record(null);
    app.setHotkey(id, label);
  }

  let errors = $state<Partial<Record<SettingRow["id"], string>>>({});

  const values = $derived(app.settings.values);

  function save(id: SettingRow["id"], change: Partial<SettingsValues>) {
    const error = app.saveSettings({ ...app.settings.values, ...change });
    errors = { ...errors, [id]: error ?? undefined };
  }

  /** The rows that choose a font, by kind. */
  const FONT_ROWS: Partial<Record<SettingRow["id"], FontKind>> = { interfaceFont: "interface", fileFont: "file", codeFont: "code" };
  const appearanceRows = SETTINGS_TABS.find((t) => t.id === "appearance")!.rows;
  const appearanceRow = (id: SettingRow["id"]) => appearanceRows.find((r) => r.id === id)!;
  const FONT_TABLE: { kind: FontKind; title: string; font: SettingRow }[] = [
    { kind: "interface", title: "Interface", font: appearanceRow("interfaceFont") },
    { kind: "file", title: "Text", font: appearanceRow("fileFont") },
    { kind: "code", title: "Code", font: appearanceRow("codeFont") },
  ];

  function openTab(id: SettingsTab["id"]) {
    tab = id;
    query = "";
  }

  function onKey(e: KeyboardEvent) {
    if (recording) recordKey(e);
    else if (e.key === "Escape") {
      e.preventDefault();
      if (query) {
        query = "";
        input.focus();
      } else app.closeOverlay();
    }
    // Settings answers its own keys; shortcuts behind it wait.
    e.stopPropagation();
  }

  onMount(() => {
    input.focus();
    void app.refreshVaults();
  });
</script>

{#snippet name(row: SettingRow)}
  <span class="name" id="setting-{row.id}">
    <Marked parts={matchParts(searching ? query : "", row.label)} />
  </span>
{/snippet}

{#snippet hotkey(command: Command)}
  {@const changed = (command.shortcut ?? "") !== (defaults[command.id] ?? "")}
  <div class="row">
    <span class="name" id="hotkey-{command.id}">
      <Marked parts={matchParts(searching ? query : "", command.title)} />
    </span>
    <div class="hotkey">
      {#if changed}
        <button class="icon-button" aria-label="Reset {command.title}" onclick={() => app.setHotkey(command.id, { reset: true })}>
          <Icon name="rotate-ccw" />
        </button>
      {/if}
      <button
        class="shortcut"
        class:recording={recording === command.id}
        aria-label="Shortcut for {command.title}: {recording === command.id ? 'press keys' : (command.shortcut ?? 'none')}"
        onclick={() => record(recording === command.id ? null : command.id)}
        onblur={() => recording === command.id && record(null)}
      >
        {#if recording === command.id}
          Press keys
        {:else if command.shortcut}
          <span class="keys">{#each labelKeys(command.shortcut) as key, j (j)}<kbd class="key">{key}</kbd>{/each}</span>
        {:else}
          <Icon name="plus" />
        {/if}
      </button>
    </div>
  </div>
{/snippet}

{#snippet setting(row: SettingRow)}
  <div class="row">
    {@render name(row)}
    {#if row.id === "defaultView"}
      <div class="segmented" role="radiogroup" aria-labelledby="setting-{row.id}">
        {#each VIEWS as view (view.mode)}
          <button role="radio" aria-checked={values.defaultView === view.mode} onclick={() => save(row.id, { defaultView: view.mode })}>
            <Icon name={view.icon} />
            {view.label}
          </button>
        {/each}
      </div>
    {:else if isSwitch(row.id)}
      {@const id = row.id}
      <button
        class="switch"
        role="switch"
        aria-checked={values[id]}
        aria-labelledby="setting-{row.id}"
        onclick={() => save(id, { [id]: !values[id] })}
      ></button>
    {:else if row.id === "lineLength"}
      <div class="length">
        <span class="track">
          <Slider
            min={LINE_LENGTH.min}
            max={LINE_LENGTH.max}
            value={values.lineLength}
            disabled={!values.readableLineLength}
            labelledby="setting-{row.id}"
            onchange={(n) => save(row.id, { lineLength: n })}
          />
        </span>
        <output>{values.lineLength}</output>
      </div>
    {:else if row.id === "theme"}
      <FontSelect items={THEMES} value={app.theme} onpick={(id) => app.setTheme(id as ThemeId)} label={row.label} />
    {:else if row.id === "matchSystem"}
      <button
        class="switch"
        role="switch"
        aria-checked={app.matchSystem}
        aria-labelledby="setting-{row.id}"
        onclick={() => app.setMatchSystem(!app.matchSystem)}
      ></button>
    {:else if row.id === "lightTheme" || row.id === "darkTheme"}
      {@const side = row.id === "lightTheme" ? "light" : "dark"}
      <FontSelect items={THEMES.filter((t) => isDark(t.id) === (side === "dark"))} value={app.systemThemes[side]} onpick={(id) => app.setSystemTheme(side, id as ThemeId)} label={row.label} />
    {:else if FONT_ROWS[row.id]}
      {@render fontSelect(FONT_ROWS[row.id]!, row.label)}
    {:else if row.id === "zoom"}
      <div class="zoom" role="group" aria-labelledby="setting-{row.id}">
        <button class="icon-button" aria-label="Zoom out" disabled={!app.canZoomOut} onclick={() => app.stepZoom(-1)}><Icon name="minus" /></button>
        <output>{app.zoomPercent}</output>
        <button class="icon-button" aria-label="Zoom in" disabled={!app.canZoomIn} onclick={() => app.stepZoom(1)}><Icon name="plus" /></button>
      </div>
    {:else if row.id === "defaultZoom"}
      <div class="zoom" role="group" aria-labelledby="setting-{row.id}">
        <button class="icon-button" aria-label="Default zoom smaller" disabled={!app.canStepDefaultZoom(-1)} onclick={() => app.stepDefaultZoom(-1)}><Icon name="minus" /></button>
        <output>{app.percent(app.defaultZoom)}</output>
        <button class="icon-button" aria-label="Default zoom bigger" disabled={!app.canStepDefaultZoom(1)} onclick={() => app.stepDefaultZoom(1)}><Icon name="plus" /></button>
      </div>
    {:else if row.id === "fileSize" || row.id === "interfaceSize"}
      <FontSizeSlider {app} kind={row.id === "interfaceSize" ? "interface" : "file"} labelledby="setting-{row.id}" />
    {/if}
  </div>
  {#if errors[row.id]}<p class="error" role="alert">{errors[row.id]}</p>{/if}
{/snippet}

{#snippet fontSelect(kind: FontKind, label: string)}
  <FontSelect items={fontsFor(kind)} value={app.fonts[kind]} onpick={(id) => app.setFont(kind, id as FontId)} {label} />
{/snippet}

{#snippet appearance()}
  {@render setting(appearanceRow("matchSystem"))}
  {#if app.matchSystem}
    {@render setting(appearanceRow("lightTheme"))}
    {@render setting(appearanceRow("darkTheme"))}
  {:else}
    {@render setting(appearanceRow("theme"))}
  {/if}
  <SettingsSample />
  <div class="font-table">
    {#each FONT_TABLE as line (line.kind)}
      <span class="name">{line.title}</span>
      {@render fontSelect(line.kind, line.font.label)}
    {/each}
  </div>
  {@render setting(appearanceRow("interfaceSize"))}
  {@render setting(appearanceRow("fileSize"))}
  {@render setting(appearanceRow("zoom"))}
  {@render setting(appearanceRow("defaultZoom"))}
  <div class="row">
    <span class="name">CSS snippets</span>
    <div class="snippet-actions">
      <button class="icon-button" aria-label="Refresh CSS snippets" disabled={snippetsBusy} onclick={() => reloadSnippets()}>
        <Icon name="refresh-cw" />
      </button>
      <button class="icon-button" aria-label="Upload CSS snippet" disabled={snippetsBusy} onclick={() => snippetPicker.click()}>
        <Icon name="upload" />
      </button>
      <input hidden type="file" accept=".css" bind:this={snippetPicker} onchange={() => reloadSnippets(snippetPicker.files?.[0])} />
    </div>
  </div>
{/snippet}

<Modal class="modal settings" aria-label="Settings" tabindex={-1} onkeydown={onKey} onclose={() => app.closeOverlay()}>
  <nav class="rail">
    <label class="search">
      <Icon name="search" />
      <input bind:this={input} bind:value={query} type="search" placeholder="Search" aria-label="Search settings" spellcheck="false" autocomplete="off" />
      {#if query}
        <button class="clear" aria-label="Clear search" onclick={() => openTab(tab)}><Icon name="x" /></button>
      {/if}
    </label>
    <div class="tabs" role="tablist" aria-label="Settings" aria-orientation="vertical">
      {#each SETTINGS_TABS as t (t.id)}
        <button role="tab" data-hue={t.hue} aria-selected={!searching && tab === t.id} onclick={() => openTab(t.id)}>
          <Icon name={t.icon} />
          {t.title}
        </button>
      {/each}
    </div>
  </nav>
  <div class="top-actions">
    {#if systemShown}
      <button
        class="icon-button"
        aria-label={diagCopied.on ? "Copied diagnostics" : "Copy diagnostics"}
        disabled={!diag}
        onclick={() => void copyDiagnostics()}
      >
        <Icon name={diagCopied.on ? "check" : "copy"} />
      </button>
      <button
        class="icon-button refresh"
        class:loading={diagLoading}
        aria-label={diagLoading ? "Checking toolchains…" : "Recheck toolchains"}
        disabled={diagLoading}
        onclick={() => void loadDiagnostics()}
      >
        <Icon name="refresh-cw" />
      </button>
    {/if}
    {#if copilotShown}
      <button
        class="icon-button refresh"
        class:loading={modelsLoading}
        aria-label={modelsLoading ? "Looking for models…" : "Refresh models"}
        disabled={modelsLoading}
        onclick={() => void refreshModels(true)}
      >
        <Icon name="refresh-cw" />
      </button>
    {/if}
    <button class="icon-button" aria-label="Close" onclick={() => app.closeOverlay()}><Icon name="x" /></button>
  </div>
  <section class="pane" aria-label="Settings">
    {#each sections as found (found.tab.id)}
      <div class="group" data-hue={found.tab.hue}>
        <h2>{found.tab.title}</h2>
        {#if found.tab.id === "vaults"}
          <SettingsVaults {app} vaults={foundVaults} query={searching ? query : ""} />
        {:else if found.tab.id === "copilot"}
          {#await app.loadCopilot() then copilot}
            <SettingsCopilot {copilot} discover={!searching} loading={modelsLoading} onrefresh={(force) => void refreshModels(force)} />
          {/await}
        {:else if found.tab.id === "system"}
          <SettingsSystem {diag} loading={diagLoading} />
        {:else if found.tab.id === "hotkeys"}
          {#each foundCommands as command (command.id)}
            {@render hotkey(command)}
          {/each}
        {:else if found.tab.id === "appearance" && !searching}
          {@render appearance()}
        {:else}
          {#each found.rows as row (row.id)}
            {@render setting(row)}
          {/each}
        {/if}
      </div>
    {:else}
      <p class="none">No matching settings</p>
    {/each}
  </section>
</Modal>

<style>
  /* Settings stays at a fixed size regardless of the interface font size. */
  :global(.modal.settings) {
    --ui-scale: 1;
    /* app.css resolves --icon-size on :root; reset it here so icons stay fixed. */
    --icon-size: 16px;
    container-type: inline-size;
    font-size: 15px;
    top: var(--dialog-top);
    width: min(var(--dialog-width), 94vw);
    /* One height for every page, so switching pages doesn't resize it. */
    height: var(--dialog-height);
    max-height: none;
    flex-direction: row;
    background: var(--bg-sidebar);
  }
  .rail {
    width: 12.5rem;
    flex-shrink: 0;
    display: flex;
    flex-direction: column;
    gap: 10px;
    padding: 12px var(--row-pad);
  }
  .search {
    display: flex;
    align-items: center;
    gap: var(--gap);
    height: calc(var(--field) * var(--ui-scale));
    padding: 0 4px 0 var(--row-pad);
    border-radius: var(--radius-md);
    background: var(--soft);
    color: var(--fg-muted);
  }
  .search:focus-within {
    background: var(--bg);
    box-shadow: 0 0 0 2px var(--accent);
    color: var(--accent);
  }
  .search input {
    flex: 1;
    min-width: 0;
    padding: 0;
    border: 0;
    background: none;
    color: var(--fg);
    font: inherit;
    outline: none;
  }
  .search input::-webkit-search-cancel-button {
    display: none;
  }
  .clear {
    display: grid;
    place-items: center;
    width: calc(20px * var(--ui-scale));
    height: calc(20px * var(--ui-scale));
    padding: 0;
    border: 0;
    border-radius: var(--radius-sm);
    background: none;
    color: var(--fg-muted);
    cursor: pointer;
  }
  .tabs {
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .tabs button {
    position: relative;
    display: flex;
    align-items: center;
    gap: var(--gap);
    height: calc(var(--row) * var(--ui-scale));
    padding: 0 var(--row-pad);
    border: 0;
    border-radius: var(--radius-md);
    background: none;
    color: var(--fg-muted);
    text-align: left;
    cursor: pointer;
  }
  .tabs button:not([aria-selected="true"]):hover {
    color: var(--fg);
  }
  /* Selected as in the app's lists: a tint and bold. */
  .tabs [aria-selected="true"] {
    background: var(--accent-soft);
    color: var(--h1);
    font-weight: 600;
  }
  .tabs button :global(.icon) {
    color: var(--hue);
  }
  /* The page, a card on the dialog's desk, its title in its tab's colour. */
  .pane {
    position: relative;
    flex: 1;
    min-width: 0;
    overflow-y: auto;
    margin: var(--desk-gap) var(--desk-gap) var(--desk-gap) 0;
    padding: 20px 28px 24px;
    border-radius: var(--radius-card);
    background: var(--bg);
    scrollbar-width: thin;
  }
  .top-actions {
    position: absolute;
    z-index: 1;
    top: 18px;
    right: 20px;
    display: flex;
    align-items: center;
    gap: 2px;
  }
  .refresh.loading :global(svg) {
    animation: spin 0.8s linear infinite;
  }
  .group + .group {
    margin-top: 22px;
  }
  h2 {
    margin: 0 0 6px;
    padding-right: 96px;
    color: var(--h1);
    font-size: 22px;
    font-weight: 700;
  }
  .row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 16px;
    min-height: calc(var(--row-lg) * var(--ui-scale));
    padding: 8px 0;
  }
  @container (max-width: 640px) {
    .rail {
      width: 11rem;
    }
    .pane {
      padding: 18px 20px 24px;
    }
  }
  @container (max-width: 560px) {
    .row {
      flex-wrap: wrap;
      gap: 6px;
    }
  }
  .name {
    font-size: 13.5px;
    white-space: nowrap;
  }
  .error {
    margin: -4px 0 8px;
    color: var(--danger);
    font-size: 13.5px;
  }
  .none {
    margin: 40px 0;
    color: var(--fg-muted);
    text-align: center;
  }
  .switch {
    position: relative;
    width: 40px;
    height: 24px;
    flex-shrink: 0;
    padding: 0;
    border: 0;
    border-radius: 12px;
    background: var(--soft-hover);
    cursor: pointer;
    transition: background 0.12s;
  }
  .switch::after {
    content: "";
    position: absolute;
    top: 2px;
    left: 2px;
    width: 20px;
    height: 20px;
    border-radius: 50%;
    background: #fff;
    box-shadow: 0 1px 2px rgba(0, 0, 0, 0.25);
    transition: transform 0.12s;
  }
  .switch[aria-checked="true"] {
    background: var(--accent);
  }
  .switch[aria-checked="true"]::after {
    transform: translateX(16px);
  }
  /* As a font size's slider: the same track, the width beside it. */
  .length {
    display: flex;
    align-items: center;
    gap: 10px;
    max-width: 100%;
    min-width: 0;
  }
  .length .track {
    display: flex;
    flex: 1 1 auto;
    min-width: 0;
    width: 13rem;
    max-width: 13rem;
  }
  .length output {
    width: 2ch;
    flex-shrink: 0;
    text-align: right;
    font-variant-numeric: tabular-nums;
  }
  .snippet-actions,
  .zoom {
    display: flex;
    align-items: center;
    gap: 4px;
  }
  .zoom output {
    min-width: 5ch;
    text-align: center;
    font-variant-numeric: tabular-nums;
  }
  .length:has(:global(input:disabled)) output {
    color: var(--fg-faint);
  }
  .font-table {
    display: grid;
    grid-template-columns: auto minmax(0, 15rem);
    justify-content: space-between;
    align-items: center;
    column-gap: 20px;
    row-gap: 4px;
  }
  .font-table .name {
    min-height: calc(var(--row-lg) * var(--ui-scale));
    display: flex;
    align-items: center;
  }
  .hotkey {
    display: flex;
    align-items: center;
    gap: 4px;
  }
  /* The shortcut, as the palette shows it, in a box it's changed by. */
  .shortcut {
    display: flex;
    align-items: center;
    justify-content: center;
    min-width: 5.5rem;
    height: calc(var(--row) * var(--ui-scale));
    padding: 0 10px;
    border: 0;
    border-radius: var(--radius-md);
    background: var(--soft);
    color: var(--fg-muted);
    font: inherit;
    cursor: pointer;
  }
  .shortcut:hover {
    color: var(--fg);
  }
  .shortcut.recording {
    background: var(--accent-soft);
    color: var(--h1);
  }
  .shortcut:focus-visible,
  .switch:focus-visible,
  .clear:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 1px;
  }
  @media (max-width: 640px) {
    :global(.modal.settings) {
      flex-direction: column;
    }
    .rail {
      width: auto;
    }
    .tabs {
      flex-direction: row;
      overflow-x: auto;
    }
    .tabs button {
      flex-shrink: 0;
    }
    .row {
      flex-wrap: wrap;
    }
  }
</style>
