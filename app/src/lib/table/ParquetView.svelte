<script lang="ts">
  // A Parquet file as a table, read only, streamed in windows from Rust.
  import type { Orchid } from "../app.svelte";
  import WindowedTableView from "./WindowedTableView.svelte";

  let { app, path, focused }: { app: Orchid; path: string; focused: boolean } = $props();
</script>

<WindowedTableView {app} {path} {focused} />
