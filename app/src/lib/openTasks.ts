/** What the Search panel shows typed as it lists the open tasks. */
export const OPEN_TASKS_QUERY = "- [ ]";

/** A task still to do, as the core counts them (`open_tasks` in its
 *  `parse/mod.rs`): a list item with an empty box and something written
 *  after it. As a pattern for a search over notes, one match to a line. */
export const OPEN_TASK = String.raw`^[\t >]*(?:[-*+]|\d{1,9}[.)])[\t ]+\[ \][\t ]+\S`;
