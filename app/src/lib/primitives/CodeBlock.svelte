<script lang="ts">
  // A fenced code block in a reply, drawn as the editor draws one in a note:
  // the opening fence's row holds the language's icon (its name if it has none),
  // Wrap and Copy, then numbered lines coloured
  // as the editor colours code. `error`: it should have rendered (a diagram)
  // and couldn't, so its bar says why. Plain text (```text) is drawn as a
  // cell's output is: no numbers, just the text and Copy.
  import { highlightNow, loadLanguage, type Span } from "../agent/highlight";
  import { fenceWords } from "../editor/codeBlocks";
  import { fileIcon, onExtraFileLogosLoaded } from "../icons/fileIcons";
  import { extensionFor } from "../notebook/blockLanguages";
  import FileKindIcon from "../ui/FileKindIcon.svelte";
  import Icon from "../ui/Icon.svelte";
  import { Copied, writeClipboard } from "../ui/copied.svelte";

  let { code, lang, error, streaming = false, defaultWrap = false, onrun }: { code: string; lang: string; error?: string; streaming?: boolean; defaultWrap?: boolean; onrun?: (code: string, lang: string) => void } = $props();

  let wrapOverride = $state<boolean | null>(null);
  const wrap = $derived(wrapOverride ?? defaultWrap);
  const copied = new Copied();
  /** Bumped when the language's parser has loaded. */
  let loaded = $state(0);

  const text = $derived(code.replace(/\n$/, ""));
  // Skip highlighting and per-line splitting while the fence is still streaming
  // (avoids O(N²) re-lexing and thousands of line DOM checks per frame).
  const coloured = $derived.by(() => {
    void loaded;
    if (streaming) return undefined;
    return highlightNow(text, lang);
  });
  const lines = $derived.by((): Span[][] => {
    if (streaming) return [];
    return coloured ?? text.split("\n").map((line): Span[] => (line ? [{ text: line, cls: "" }] : []));
  });
  const label = $derived(fenceWords(lang)[0] ?? "");
  // Most logos load when first asked for: the icon is worked out again with them.
  let logos = $state(0);
  $effect(() => onExtraFileLogosLoaded(() => logos++));
  const icon = $derived((void logos, fileIcon(`file.${extensionFor(label)}`, "attachment", false)));
  const PLAIN = new Set(["text", "txt", "plain", "plaintext", "output", "out"]);
  const RUNNABLE = new Set(["html", "htm", "svg"]);
  const plainText = $derived(!error && PLAIN.has(label.toLowerCase()));
  const runnable = $derived(!error && !streaming && !!onrun && RUNNABLE.has(label.toLowerCase()));

  $effect(() => {
    if (streaming || coloured !== undefined) return;
    let live = true;
    void loadLanguage(lang)
      .then((ok) => {
        if (live && ok) loaded++;
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  });
</script>

{#if plainText}
  <div class="output">
    <button class="tool copy" class:copied={copied.on} aria-label={copied.on ? "Copied" : "Copy output"} onclick={() => void copied.copy(() => writeClipboard(text))}><Icon name={copied.on ? "check" : "copy"} /></button>
    <pre>{text}</pre>
  </div>
{:else}
<div class="code" class:wrap>
  <div class="bar">
    {#if error}<span class="render-error" title={error}>{error}</span>{:else if label && "logo" in icon}<span class="lang" role="img" aria-label={label}><FileKindIcon {icon} /></span>{:else if label}<span class="lang">{label}</span>{/if}
    <span class="grow"></span>
    {#if runnable}
      <button class="run-btn" aria-label="Save file and run live" onclick={() => onrun?.(text, label)}><Icon name="play" /><span>Run</span></button>
    {/if}
    <button class="tool" aria-label="Wrap" aria-pressed={wrap} onclick={() => (wrapOverride = !wrap)}><Icon name="wrap-text" /></button>
    <button class="tool" class:copied={copied.on} aria-label={copied.on ? "Copied" : "Copy code"} onclick={() => void copied.copy(() => writeClipboard(text))}><Icon name={copied.on ? "check" : "copy"} /></button>
  </div>
  <div class="body">
    {#if streaming}
      <pre class="streaming"><code>{text}</code></pre>
    {:else}
      <pre><code>{#each lines as line, i (i)}<span class="line" data-n={i + 1}>{#each line as span, j (j)}{#if span.cls}<span class={span.cls}>{span.text}</span>{:else}{span.text}{/if}{/each}</span>{/each}</code></pre>
    {/if}
  </div>
</div>
{/if}

<style>
  /* Plain text, as a cell's output (CellOutput.svelte): its well, the
     output's text, and Copy in the top right corner. */
  .output {
    position: relative;
    margin: 0 0 0.75em;
    border-radius: var(--code-block-radius);
    background: var(--output-bg);
    box-shadow: var(--output-shade);
    --ui-scale: var(--code-scale);
    font: calc(var(--code-size) - 1px)/1.45 var(--font-mono);
    font-variant-ligatures: none;
    color: var(--fg);
  }
  .output pre {
    max-height: calc(24 * 1.45em);
    overflow: auto;
    margin: 0;
    padding: var(--code-block-pad) calc(var(--code-block-inset) + 22px * var(--ui-scale)) var(--code-block-pad) var(--code-block-inset);
    white-space: pre-wrap;
    word-break: break-word;
  }
  .output .copy {
    position: absolute;
    top: 6px;
    right: 6px;
  }
  /* The editor's code block (cm-codeblock in editor/theme.ts): the code at the
     text's size on the code-block tint and edge, the opening fence's bar above
     the code, numbers in a gutter inside the inset. */
  .code {
    --code-gutter: 3.5ch;
    position: relative;
    margin: 0 0 0.75em;
    padding: var(--code-block-pad) 0 0;
    border-radius: var(--code-block-radius);
    background-color: var(--code-block-bg);
    box-shadow: inset 0 0 0 1px var(--code-block-border), var(--code-block-drop);
    font-family: var(--font-mono);
    font-variant-ligatures: none;
    font-size: var(--code-size);
    overflow: hidden;
  }
  .bar {
    display: flex;
    align-items: center;
    gap: 4px;
    height: 1lh;
    margin-bottom: var(--code-bar-gap);
    padding: 0 6px;
  }
  .bar .render-error {
    min-width: 0;
    margin-left: 8px;
    font-family: var(--font-ui);
  }
  .bar .lang {
    margin-left: 8px;
    font-family: var(--font-ui);
    font-size: calc(var(--type-xs) * var(--ui-scale));
    font-variant-numeric: tabular-nums;
    color: var(--fg-faint);
    user-select: none;
    -webkit-user-select: none;
  }
  .grow {
    flex: 1;
  }
  .tool {
    display: flex;
    align-items: center;
    justify-content: center;
    width: calc(22px * var(--ui-scale));
    height: calc(22px * var(--ui-scale));
    padding: 0;
    border: 0;
    border-radius: var(--radius-sm);
    background: none;
    color: var(--fg-muted);
    cursor: pointer;
  }
  .tool:hover {
    color: var(--fg);
  }
  .tool[aria-pressed="true"] {
    color: var(--accent);
  }
  .tool.copied {
    color: var(--success);
  }
  .run-btn {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    height: calc(22px * var(--ui-scale));
    padding: 0 7px;
    border: 0;
    border-radius: var(--radius-sm);
    background: color-mix(in srgb, var(--accent) 14%, transparent);
    color: var(--accent);
    font-family: var(--font-ui);
    font-size: calc(var(--type-xs) * var(--ui-scale));
    font-weight: 600;
    cursor: pointer;
  }
  .body {
    position: relative;
  }
  pre {
    margin: 0;
    padding: 0 0 max(var(--code-block-pad), 10px);
    overflow-x: auto;
    scrollbar-width: thin;
    font: inherit;
    tab-size: 4;
  }
  code {
    display: block;
    min-width: max-content;
    font: inherit;
  }
  .line {
    display: block;
    position: relative;
    min-height: 1lh;
    padding: 0 var(--code-block-inset) 0 calc(var(--code-block-inset) + var(--code-gutter));
    white-space: pre;
  }
  .line::before {
    content: attr(data-n);
    position: absolute;
    left: var(--code-block-inset);
    width: calc(var(--code-gutter) - 1ch);
    text-align: right;
    color: var(--fg-faint);
    font-style: normal;
    font-weight: normal;
    user-select: none;
    -webkit-user-select: none;
  }
  /* The names builtins.ts picks out, as the editor colours them (theme.ts). */
  .line :global(.cm-builtin) {
    color: var(--code-function);
  }
  .line :global(.cm-keyword) {
    color: var(--code-keyword);
  }
  .line :global(.cm-number) {
    color: var(--code-number);
  }
  .line :global(.cm-self) {
    color: var(--code-self);
  }
  .line :global(.cm-type) {
    color: var(--code-type, var(--code-property));
  }
  .line :global(.cm-magic),
  .line :global(.cm-magic *) {
    color: var(--code-meta);
    font-weight: var(--code-keyword-weight);
  }
  .wrap code {
    min-width: 0;
  }
  .wrap .line,
  .wrap pre.streaming code {
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  pre.streaming code {
    padding: 0 var(--code-block-inset) 0 calc(var(--code-block-inset) + var(--code-gutter));
    white-space: pre;
  }
</style>
