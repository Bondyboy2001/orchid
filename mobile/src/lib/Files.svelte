<script lang="ts">
  // The vault's files as a tree, folders first. Long-press (or the ⋯) on a
  // row to rename or delete it.
  import type { FileKind } from "@orchid/shared/gen/FileKind";
  import type { TreeEntry } from "@orchid/shared/gen/TreeEntry";
  import { displayName, fileName, inFolder, isHiddenPath, parentOf } from "@orchid/shared/paths";
  import * as ipc from "./ipc";

  let { entries, current, onopen, onchanged }: {
    entries: TreeEntry[];
    current: string;
    onopen: (path: string) => void;
    onchanged: () => void;
  } = $props();

  interface Node { name: string; path: string; kind: FileKind; children: Node[] }

  const root = $derived.by(() => {
    const top: Node = { name: "", path: "", kind: "folder", children: [] };
    const folders = new Map<string, Node>([["", top]]);
    const sorted = [...entries].filter((e) => !isHiddenPath(e.path)).sort((a, b) => a.path.localeCompare(b.path));
    const folderFor = (path: string): Node => {
      let node = folders.get(path);
      if (node) return node;
      const parent = folderFor(parentOf(path));
      node = { name: fileName(path), path, kind: "folder", children: [] };
      parent.children.push(node);
      folders.set(path, node);
      return node;
    };
    for (const e of sorted) {
      if (e.kind === "folder") folderFor(e.path);
      else folderFor(parentOf(e.path)).children.push({ name: fileName(e.path), path: e.path, kind: e.kind, children: [] });
    }
    const order = (n: Node) => {
      n.children.sort((a, b) => (a.kind === "folder") !== (b.kind === "folder") ? (a.kind === "folder" ? -1 : 1) : a.name.localeCompare(b.name, undefined, { numeric: true }));
      n.children.forEach(order);
    };
    order(top);
    return top;
  });

  let open = $state<Record<string, boolean>>({});
  let menu = $state<string | null>(null);

  async function act(path: string, what: "rename" | "delete" | "note" | "folder") {
    menu = null;
    try {
      if (what === "rename") {
        const name = prompt("Rename to", fileName(path));
        if (!name || name === fileName(path)) return;
        await ipc.rename(path, inFolder(parentOf(path), name));
      } else if (what === "delete") {
        if (!confirm(`Move “${fileName(path)}” to the trash?`)) return;
        await ipc.remove(path);
      } else if (what === "note") {
        const made = await ipc.create(inFolder(path, "Untitled.md"));
        onopen(made);
      } else {
        const name = prompt("Folder name");
        if (!name) return;
        const folder = inFolder(path, name);
        await ipc.createFolder(folder);
        open[folder] = true;
      }
      onchanged();
    } catch (e) {
      alert(String(e));
    }
  }

  let pressTimer: ReturnType<typeof setTimeout> | undefined;
  const press = (path: string) => { pressTimer = setTimeout(() => (menu = path), 450); };
  const release = () => clearTimeout(pressTimer);
</script>

{#snippet rows(node: Node, depth: number)}
  {#each node.children as child (child.path)}
    <div class="row" class:current={child.path === current} style:padding-left="{12 + depth * 16}px">
      <button
        class="name"
        onclick={() => (child.kind === "folder" ? (open[child.path] = !open[child.path]) : onopen(child.path))}
        ontouchstart={() => press(child.path)}
        ontouchend={release}
        ontouchmove={release}
        oncontextmenu={(e) => { e.preventDefault(); menu = child.path; }}
      >
        <span class="icon" aria-hidden="true">{child.kind === "folder" ? (open[child.path] ? "▾" : "▸") : ""}</span>
        <span class:folder={child.kind === "folder"} class:attachment={child.kind === "attachment"}>{child.kind === "folder" ? child.name : displayName(child.path)}</span>
      </button>
      <button class="more" aria-label="More" onclick={() => (menu = menu === child.path ? null : child.path)}>⋯</button>
    </div>
    {#if menu === child.path}
      <div class="menu" style:padding-left="{28 + depth * 16}px">
        {#if child.kind === "folder"}
          <button onclick={() => act(child.path, "note")}>New note</button>
          <button onclick={() => act(child.path, "folder")}>New folder</button>
        {/if}
        <button onclick={() => act(child.path, "rename")}>Rename</button>
        <button class="danger" onclick={() => act(child.path, "delete")}>Delete</button>
      </div>
    {/if}
    {#if child.kind === "folder" && open[child.path]}
      {@render rows(child, depth + 1)}
    {/if}
  {/each}
{/snippet}

<div class="tools">
  <button onclick={() => act("", "note")}>New note</button>
  <button onclick={() => act("", "folder")}>New folder</button>
</div>
<nav class="tree">
  {@render rows(root, 0)}
  {#if !root.children.length}
    <p class="empty">No notes yet. Add one, or put files in the Orchid folder in the Files app.</p>
  {/if}
</nav>

<style>
  .tools { display: flex; gap: 8px; padding: 8px 12px; }
  .tools button { flex: 1; padding: 9px; border-radius: 9px; background: var(--raised); border: 1px solid var(--border); color: var(--text); font: inherit; font-size: 0.92rem; }
  .tree { overflow-y: auto; flex: 1; padding-bottom: calc(20px + env(safe-area-inset-bottom)); -webkit-overflow-scrolling: touch; }
  .row { display: flex; align-items: center; }
  .row.current { background: var(--selection); }
  .name { flex: 1; display: flex; gap: 6px; align-items: center; text-align: left; min-height: 40px; padding: 0 4px; background: none; border: 0; color: var(--text); font: inherit; font-size: 1rem; -webkit-touch-callout: none; user-select: none; min-width: 0; }
  .name span:last-child { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .icon { width: 12px; color: var(--muted); flex: none; }
  .folder { font-weight: 550; }
  .attachment { color: var(--muted); }
  .more { width: 40px; min-height: 40px; background: none; border: 0; color: var(--muted); font-size: 1.1rem; }
  .menu { display: flex; flex-wrap: wrap; gap: 6px; padding: 4px 12px 10px; }
  .menu button { padding: 6px 11px; border-radius: 8px; border: 1px solid var(--border); background: var(--raised); color: var(--text); font: inherit; font-size: 0.88rem; }
  .menu .danger { color: var(--danger); }
  .empty { color: var(--muted); padding: 12px 16px; font-size: 0.92rem; }
</style>
