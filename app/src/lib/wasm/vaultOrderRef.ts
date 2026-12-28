// Tiny indirection so startup's VaultStore does not statically pull in textWasm.ts
// (~22 KB) before the deferred preload or editor loads it.
type VaultOrderFn = (entries: readonly { name: string; folder: number }[], collator: Intl.Collator) => Uint32Array | null;

let impl: VaultOrderFn | null = null;

export function registerVaultOrder(fn: VaultOrderFn) {
  impl = fn;
}

export function tryVaultOrder(entries: readonly { name: string; folder: number }[], collator: Intl.Collator): Uint32Array | null {
  return impl ? impl(entries, collator) : null;
}
