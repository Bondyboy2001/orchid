import { expect, test } from "vitest";
import type { Orchid } from "../app.svelte";
import { MockBackend } from "../ipc/mock";
import { Languages } from "./languages.svelte";

test("a word is asked for once in each sentence it's met in, as its dictionary form goes by that", async () => {
  const backend = new MockBackend({});
  const asked: (string | null)[] = [];
  backend.translate = async (_from, _to, text, within) => {
    asked.push(within);
    return { text, lemma: within?.includes("se casa") ? "casar" : "casa", parts: [] };
  };
  const languages = new Languages({ backend } as unknown as Orchid);
  const lemma = async (within: string) => (await languages.translate("es", "casa", within)).lemma;
  expect(await lemma("La casa es grande.")).toBe("casa");
  expect(await lemma("Ella se casa mañana.")).toBe("casar");
  expect(await lemma("La casa es grande.")).toBe("casa");
  expect(asked).toEqual(["La casa es grande.", "Ella se casa mañana."]);
});
