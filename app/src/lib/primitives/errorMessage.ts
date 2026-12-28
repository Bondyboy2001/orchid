/** A message for anything thrown. */
export const errorMessage = (e: unknown) =>
  (e instanceof Error ? e.message : String(e)).replace(/^(?:Error: )+(?=[\s\S])/, "");
