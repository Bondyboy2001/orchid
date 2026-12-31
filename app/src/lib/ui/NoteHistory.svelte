<script lang="ts">
  // Note history, as Obsidian's File recovery: the file's name on top, the
  // open note's (or drawing's) earlier versions (kept by the shell) by day,
  // and for the one picked what restoring it would change (a drawing's: the
  // picture). ↑↓ pick, ↵ restores, Escape closes.
  import { onMount, tick } from "svelte";
  import Icon from "./Icon.svelte";
  import type { Orchid } from "../app.svelte";
  import { compactDiff } from "../agent/diff";
  import type { NoteVersion } from "../ipc/backend";
  import { byDay, versionDay, versionTime } from "../noteHistory";
  import { drawingPicture } from "../drawing/picture";
  import { displayName, isDrawing } from "../paths";
  import { errorMessage } from "../primitives/errorMessage";
  import { keepVisible } from "./keepVisible";
  import { Copied, writeClipboard } from "./copied.svelte";
  import { listKeys } from "../state/palette.svelte";
  import Modal from "./Modal.svelte";

  let { app, path }: { app: Orchid; path: string } = $props();

  let versions = $state<NoteVersion[] | null>(null);
  let selected = $state(0);
  let now = $state("");
  const texts = $state<Record<string, string>>({});
  // Only there with versions to list.
  let list = $state<HTMLElement>();
  let dialog = $state<HTMLDivElement>();
  let diffBox = $state<HTMLElement>();

  const version = $derived(versions?.[selected] ?? null);
  const label = (v: NoteVersion) => `${versionDay(v.at)} ${versionTime(v.at)}`;
  const groups = $derived(byDay(versions ?? [], (v) => v.at));
  const text = $derived(version ? texts[version.id] : undefined);
  const drawing = $derived(isDrawing(path));
  // What restoring would do: changed hunks with 3 lines of context, folding
  // untouched stretches so stepping versions stays instant on huge notes.
  const diffHunks = $derived(text === undefined || drawing ? [] : compactDiff(now, text, 3).hunks);
  const unchanged = $derived(
    text !== undefined && !drawing && diffHunks.every((h) => !Array.isArray(h)),
  );
  let picture = $state<SVGSVGElement | null>(null);
  $effect(() => {
    if (!drawing || text === undefined) return;
    let stale = false;
    void drawingPicture(text).then((svg) => !stale && (picture = svg));
    return () => (stale = true);
  });

  onMount(() => {
    dialog?.focus();
    void (async () => {
      try {
        // A drawing's versions show as pictures: no diff with the text now.
        const [found, current] = await Promise.all([app.backend.noteHistory(path), drawing ? null : app.backend.readNote(path)]);
        now = current?.text ?? "";
        versions = found;
        await tick();
        if (dialog?.contains(document.activeElement)) list?.focus();
      } catch (e) {
        app.notify(`Couldn't read the history: ${errorMessage(e)}`);
        app.closeOverlay();
      }
    })();
  });

  // The picked version's text, once (picking it again retries a failed
  // read); then its first change in view.
  const reading = new Set<string>();
  $effect(() => {
    const v = version;
    if (!v || texts[v.id] !== undefined || reading.has(v.id)) return;
    reading.add(v.id);
    app.backend.noteVersion(path, v.id).then(
      (t) => (texts[v.id] = t),
      (e) => app.notify(`Couldn't read that version: ${errorMessage(e)}`),
    ).finally(() => reading.delete(v.id));
  });
  $effect(() => {
    if (!diffHunks.length || unchanged) return;
    void tick().then(() => {
      diffBox?.querySelector(".del, .ins")?.scrollIntoView({ block: "center" });
    });
  });

  const copied = new Copied();

  async function restore() {
    const [v, t] = [version, text];
    if (!v || t === undefined) return;
    if (!(await app.confirm({ title: `Restore the version from ${label(v)}?`, items: [path], okLabel: "Restore", restores: true }))) return list?.focus();
    void app.restoreVersion(path, t, label(v));
  }

  function onKey(e: KeyboardEvent) {
    // ↵ on a button is that button's.
    if (e.key !== "Enter" || e.target === list) {
      listKeys(e, {
        move: (d) => (selected = Math.max(0, Math.min((versions?.length ?? 1) - 1, selected + d))),
        choose: () => void restore(),
        close: () => app.closeOverlay(),
      });
    }
    // The dialog answers its own keys; shortcuts behind it wait.
    e.stopPropagation();
  }
</script>

<Modal bind:el={dialog} class="modal rail-dialog titled" aria-label="Note history" tabindex={-1} onkeydown={onKey} onclose={() => app.closeOverlay()}>
  <header class="title">
    <h1>{displayName(path)}</h1>
    <button class="icon-button" aria-label="Close" onclick={() => app.closeOverlay()}><Icon name="x" /></button>
  </header>
  <div class="body">
    <!-- No list beside "No earlier versions"; till it's known which, neither, so nothing moves over. -->
    {#if versions?.length}
      <nav class="rail">
        <ul bind:this={list} class="modal-list" role="listbox" aria-label="Versions" tabindex="0" aria-activedescendant={version ? `version-${version.id}` : undefined}>
          {#each groups as group (group.items[0].item.id)}
            <li class="day" role="presentation">{group.day}</li>
            {#each group.items as { item: v, i } (v.id)}
              <li id="version-{v.id}" role="option" aria-selected={i === selected} aria-label={label(v)} {@attach keepVisible(i === selected)}>
                <button tabindex="-1" class:selected={i === selected} onclick={() => (selected = i)} ondblclick={() => void restore()}>{versionTime(v.at)}</button>
              </li>
            {/each}
          {/each}
        </ul>
      </nav>
    {/if}
    {#if versions}<section class="pane" aria-label="Changes">
      {#if !version}
        <p class="none">No earlier versions</p>
      {:else}
        <header>
          <h2>{label(version)}</h2>
          {#if !drawing}
            <button class="icon-button" class:copied={copied.on} aria-label={copied.on ? "Copied" : "Copy version"} disabled={text === undefined} onclick={() => text !== undefined && void copied.copy(() => writeClipboard(text))}><Icon name={copied.on ? "check" : "copy"} /></button>
          {/if}
          <button class="icon-button" aria-label="Restore" disabled={text === undefined} onclick={() => void restore()}><Icon name="rotate-ccw" /></button>
        </header>
        {#if drawing}
          <div class="picture" {@attach (el) => void (picture && el.replaceChildren(picture))}></div>
        {:else if unchanged}
          <p class="none">Same as the current note</p>
        {:else}
          <div class="pane-text diff" bind:this={diffBox}>
            {#each diffHunks as hunk, h (h)}
              {#if Array.isArray(hunk)}
                {#each hunk as line, i (i)}
                  {#if line.op === "-"}<del class="del">{line.text || " "}</del>{:else if line.op === "+"}<ins class="ins">{line.text || " "}</ins>{:else}<div>{line.text || " "}</div>{/if}
                {/each}
              {:else}
                <div class="skipped">{hunk.skipped} unchanged {hunk.skipped === 1 ? "line" : "lines"}</div>
              {/if}
            {/each}
          </div>
        {/if}
      {/if}
    </section>{/if}
  </div>
</Modal>

<style>
  .title {
    display: flex;
    align-items: center;
    gap: var(--gap-lg);
    flex-shrink: 0;
    padding: var(--gap-lg) 12px var(--gap-lg) 24px;
  }
  .title h1 {
    flex: 1;
    min-width: 0;
    margin: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: calc(var(--type-xl) * var(--ui-scale));
    font-weight: 700;
  }
  .body {
    flex: 1;
    min-height: 0;
    display: flex;
  }
  .copied {
    color: var(--success);
  }
  .rail ul button {
    font-variant-numeric: tabular-nums;
  }
  .diff > * {
    display: block;
    padding: 0 8px;
    border-radius: var(--radius-sm);
    text-decoration: none;
  }
  .picture {
    flex: 1;
    min-height: 0;
    display: flex;
    padding: 0 24px 24px;
  }
  .picture :global(svg) {
    width: 100%;
    height: 100%;
  }
  .del {
    background: color-mix(in srgb, var(--danger) 13%, transparent);
    color: color-mix(in srgb, var(--danger) 55%, var(--fg));
    text-decoration: line-through;
    text-decoration-color: color-mix(in srgb, var(--danger) 45%, transparent);
  }
  .ins {
    background: color-mix(in srgb, var(--success) 14%, transparent);
  }
  .diff .skipped {
    margin: 6px 0;
    padding: 2px 8px;
    border-radius: var(--radius-sm);
    background: color-mix(in srgb, var(--fg) 5%, transparent);
    color: var(--fg-faint);
    font-family: var(--font-ui);
    font-size: calc(var(--type-sm) * var(--ui-scale));
    user-select: none;
  }
</style>
