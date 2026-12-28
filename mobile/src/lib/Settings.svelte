<script lang="ts">
  // Where the vault is, and the render server for LaTeX, Typst and Manim.
  import { onMount } from "svelte";
  import * as ipc from "./ipc";

  let { info, onclose }: { info: ipc.VaultInfo | null; onclose: () => void } = $props();
  let server = $state("");
  let token = $state("");
  let status = $state("");

  onMount(async () => {
    const s = await ipc.renderSettings();
    server = s.server;
    token = s.token;
  });

  async function save() {
    status = "";
    try {
      await ipc.setRenderSettings({ server, token });
      await ipc.typeset("typst", "orchid-check.typ", "ok", []);
      status = "Connected.";
    } catch (e) {
      status = String(e);
    }
  }
</script>

<div class="sheet">
  <header>
    <h2>Settings</h2>
    <button onclick={onclose}>Done</button>
  </header>
  <section>
    <h3>Vault</h3>
    <p>On this iPhone. It shows in the Files app under On My iPhone › Orchid, so notes can be added or shared from other apps.</p>
    {#if info}<p class="path">{info.root}</p>{/if}
  </section>
  <section>
    <h3>Render server</h3>
    <p>LaTeX, Typst and Manim previews are drawn by <code>orchid-render</code> running on your Mac. It prints its address and token when it starts.</p>
    <label>Address <input bind:value={server} placeholder="http://my-mac:7878" autocapitalize="off" autocorrect="off" inputmode="url" /></label>
    <label>Token <input bind:value={token} type="password" autocapitalize="off" autocorrect="off" /></label>
    <button class="primary" onclick={save}>Save and test</button>
    {#if status}<p class="status">{status}</p>{/if}
  </section>
</div>

<style>
  .sheet { position: fixed; inset: 0; z-index: 30; background: var(--bg); overflow-y: auto; padding: env(safe-area-inset-top) 0 env(safe-area-inset-bottom); }
  header { display: flex; align-items: center; justify-content: space-between; padding: 10px 16px; }
  h2 { margin: 0; font-size: 1.15rem; }
  header button { background: none; border: 0; color: var(--accent); font: inherit; font-size: 1rem; font-weight: 600; }
  section { padding: 4px 16px 16px; }
  h3 { font-size: 0.78rem; text-transform: uppercase; letter-spacing: 0.05em; color: var(--muted); font-weight: 600; }
  p { font-size: 0.94rem; line-height: 1.45; }
  .path { font-family: var(--mono); font-size: 0.78rem; color: var(--muted); word-break: break-all; }
  label { display: flex; flex-direction: column; gap: 4px; font-size: 0.86rem; color: var(--muted); margin: 10px 0; }
  input { font: inherit; font-size: 1rem; padding: 10px 12px; border-radius: 10px; border: 1px solid var(--border); background: var(--raised); color: var(--text); }
  .primary { width: 100%; padding: 12px; border-radius: 10px; border: 0; background: var(--accent); color: white; font: inherit; font-weight: 600; margin-top: 6px; }
  .status { color: var(--muted); }
  code { font-family: var(--mono); font-size: 0.9em; }
</style>
