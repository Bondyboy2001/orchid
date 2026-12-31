<script lang="ts" generics="T extends { name: string; ext: string }">
  // A list of languages with their files' icons, for "New source file" and a
  // notebook's language.
  import { untrack } from "svelte";
  import { fileIcon, onExtraFileLogosLoaded } from "../icons/fileIcons";
  import { MatchList } from "../state/palette.svelte";
  import FileKindIcon from "./FileKindIcon.svelte";
  import PickerDialog from "./PickerDialog.svelte";

  let {
    languages,
    match,
    label,
    onchoose,
    onclose,
  }: {
    languages: () => T[];
    /** The words a language is found by. */
    match: (language: T) => string;
    label: string;
    onchoose: (language: T) => void;
    onclose: () => void;
  } = $props();

  const list = untrack(() => new MatchList(languages, match));

  // Most logos load when first asked for: the rows are drawn again with them.
  let logos = $state(0);
  $effect(() => onExtraFileLogosLoaded(() => logos++));
  const iconOf = (language: T) => (void logos, fileIcon(`file.${language.ext}`, "attachment", false));
</script>

<PickerDialog {list} key={(l) => l.name} {label} searchLabel="Language" placeholder="Choose a language…" emptyText="No matching languages" {onchoose} {onclose}>
  {#snippet row(language)}
    <span class="name"><span class="icon"><FileKindIcon icon={iconOf(language)} /></span>{language.name}</span>
  {/snippet}
</PickerDialog>

<style>
  .icon {
    display: flex;
    color: var(--fg-muted);
  }
  .name {
    display: flex;
    align-items: center;
    gap: var(--gap);
  }
</style>
