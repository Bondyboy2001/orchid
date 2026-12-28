// Daily note paths: `<folder>/<format(date)>.md`.
import { formatDate } from "./dates";
import type { SettingsValues } from "./state/settings.svelte";
import { inFolder } from "./paths";

/** What a new daily note starts with: a checklist to fill in. */
export const DAILY_TEMPLATE = "- [ ] \n- [ ] \n- [ ] \n";

type DailySettings = Pick<SettingsValues, "dailyFolder" | "dailyFormat">;

export function dailyPath(date: Date, v: DailySettings): string {
  return inFolder(v.dailyFolder, `${formatDate(date, v.dailyFormat)}.md`);
}
