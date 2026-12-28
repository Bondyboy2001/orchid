import { afterEach, expect, test } from "vitest";
import { focusKeptElsewhere } from "./keepsFocus";

afterEach(() => document.body.replaceChildren());

test("focus stays where the user types: inside a [data-keeps-focus] panel", () => {
  document.body.innerHTML = `<div data-keeps-focus><textarea></textarea></div><input id="other">`;
  document.querySelector("textarea")!.focus();
  expect(focusKeptElsewhere()).toBe(true);
  (document.querySelector("#other") as HTMLInputElement).focus();
  expect(focusKeptElsewhere()).toBe(false);
});
