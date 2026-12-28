import { expect, test } from "vitest";
import { byName, inVault, isVersioned, renamedName, titleAbove } from "./paths";

test("a rename keeps the extension, unless a source file is named as another", () => {
  expect(renamedName("a/Plan.md", false, "Q3 plan")).toBe("Q3 plan.md");
  expect(renamedName("a/Plan.md", false, "Q3 plan.md")).toBe("Q3 plan.md");
  expect(renamedName("pic.png", false, "photo")).toBe("photo.png");
  expect(renamedName("untitled.txt", false, "main.py")).toBe("main.py");
  expect(renamedName("main.py", false, "main")).toBe("main.py");
  expect(renamedName("untitled.txt", false, "Makefile")).toBe("Makefile");
  expect(renamedName("notes.txt", false, "v1.2")).toBe("v1.2.txt");
  // A note keeps being a note; a folder takes the name as typed.
  expect(renamedName("Plan.md", false, "plan.py")).toBe("plan.py.md");
  expect(renamedName("Archive", true, "Old.v2")).toBe("Old.v2");
});

test("a Markdown note in a subfolder is versioned and titled above", () => {
  expect(titleAbove("Food/Risotto.md")).toBe("Risotto");
  expect(isVersioned("Food/Risotto.md")).toBe(true);
  expect(isVersioned("web/node_modules/pkg/README.md")).toBe(false);
});

test("names sort ignoring case, numbers by value", () => {
  expect(["b10", "B2", "a"].sort(byName.compare)).toEqual(["a", "B2", "b10"]);
});

test("only a path inside the vault becomes a vault path", () => {
  expect(inVault("/a/Vault", "/a/Vault/Sub/n.md")).toBe("Sub/n.md");
  expect(inVault("/a/Vault", "/a/Vault 2/n.md")).toBe("/a/Vault 2/n.md");
  expect(inVault("/a/Vault", "Sub/n.md")).toBe("Sub/n.md");
  expect(inVault(null, "/a/n.md")).toBe("/a/n.md");
});
