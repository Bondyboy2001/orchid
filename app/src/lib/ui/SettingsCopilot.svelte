<script lang="ts">
  import OptionPicker from "./copilot/OptionPicker.svelte";
  import { onMount } from "svelte";
  import Switch from "../primitives/Switch.svelte";
  import type { Copilot } from "../state/copilot.svelte";
  import { parseModelKey } from "../agent/agents";

  let { copilot, discover, loading, onrefresh }: {
    copilot: Copilot;
    discover: boolean;
    loading: boolean;
    onrefresh: (force?: boolean) => void;
  } = $props();
  const models = $derived(copilot.modelChoices());
  const providers = $derived(copilot.providers);
  const last = $derived(providers.filter((p) => p.on).length === 1);
  const levels = $derived(copilot.settings.efforts?.[copilot.defaultAgent] ?? []);

  onMount(() => {
    if (discover) onrefresh();
  });

  function setProvider(id: string, on: boolean) {
    copilot.setProvider(id, on);
    if (on) onrefresh();
  }

  function chooseModel(key: string) {
    const agent = key ? parseModelKey(key).agent : copilot.defaultAgent;
    const effort = copilot.settings.defaultEffort;
    copilot.configure({
      defaultModel: key || undefined,
      defaultEffort: copilot.settings.efforts?.[agent]?.some((c) => c.value === effort) ? effort : undefined,
    });
  }
</script>

<div class="row" role="group" aria-label="Default model">
  <span class="name">Default model</span>
  <OptionPicker
    option={{
      id: "model", name: "Default model", type: "select",
      currentValue: copilot.defaultModel ?? "",
      options: [{ value: "", name: "Last used" }, ...models],
    }}
    below
    onopen={() => { if (!loading) onrefresh(); }}
    onchoose={chooseModel}
  />
</div>
<div class="row" role="group" aria-label="Default effort">
  <span class="name">Default effort</span>
  <OptionPicker
    option={{
      id: "effort", name: "Default effort", type: "select",
      currentValue: copilot.settings.defaultEffort ?? "",
      options: [{ value: "", name: "Agent default" }, ...levels],
    }}
    below
    disabled={!levels.length}
    onchoose={(value) => copilot.configure({ defaultEffort: value || undefined })}
  />
</div>

<h3>Providers</h3>
{#each providers as { id, name, on } (id)}
  <div class="row">
    <span id="provider-{id}">{name}</span>
    <Switch {on} labelledby="provider-{id}" disabled={on && last} onclick={() => setProvider(id, !on)} />
  </div>
{/each}

<style>
  h3 {
    margin: 16px 0 4px;
    color: var(--fg-muted);
    font-size: var(--type-md);
    font-weight: 600;
  }
  .row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 6px;
    min-height: calc(var(--row-lg) * var(--ui-scale));
    padding: 8px 0;
  }
</style>
