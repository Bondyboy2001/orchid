export interface SavedSnapshot {
  path: string;
  revision: string;
  cells: Map<number, string>;
}

/** Cell JSON is already cached by Cell.savedJsonAt. Only copy changed cells
 * into the request. A null base replaces the entire notebook. */
export function outputPatch(cells: Map<number, string>, previous?: SavedSnapshot): string {
  const changed: string[] = [];
  for (const [id, json] of cells) {
    if (previous?.cells.get(id) !== json) changed.push(`[${id},${json}]`);
  }
  const remove: number[] = [];
  if (previous) for (const id of previous.cells.keys()) if (!cells.has(id)) remove.push(id);
  return `{"base":${JSON.stringify(previous?.revision ?? null)},"remove":[${remove.join(",")}],"cells":[${changed.join(",")}]}`;
}
