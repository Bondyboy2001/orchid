// For FileTree.test.ts: a vault whose rows the tree follows when they change.
type Row = { path: string; name: string; kind: string; depth: number; expanded: boolean };

export function liveVault(rows: Row[]) {
  const vault = $state({ rows });
  return vault;
}
