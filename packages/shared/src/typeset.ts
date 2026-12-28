import type { TypesetError } from "./gen/TypesetError";

export interface Typeset {
  pages: string[] | null;
  pdf: Uint8Array | null;
  errors: TypesetError[];
}

/** Decode `[u32 LE meta_len][UTF-8 JSON meta][raw PDF bytes]` from `typeset`. */
export function decodeTypeset(buf: ArrayBuffer): Typeset {
  const metaLen = new DataView(buf).getUint32(0, true);
  const meta = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, 4, metaLen))) as {
    pages: string[] | null;
    hasPdf: boolean;
    errors: TypesetError[];
  };
  return {
    pages: meta.pages,
    pdf: meta.hasPdf ? new Uint8Array(buf, 4 + metaLen) : null,
    errors: meta.errors,
  };
}
