import { expect, test } from "vitest";
import { Text } from "@codemirror/state";
import { calloutPreview } from "./calloutPreview";
import { referenceAt } from "./crossReferences";

test("captions before and after media stay within their callout", () => {
  const doc = Text.of(["> [!figure] Figure 1", "> ![560](a.png)", ">", "> Fit $x$", "> to data.",
    "> [!table] Table 1", "> Values", ">", "> | x |", "> | --- |", "> | 3 |", "Other paragraph"]);
  expect(calloutPreview(doc, 1)).toEqual({ media: 2, caption: "Fit $x$ to data." });
  expect(calloutPreview(doc, 6)).toEqual({ media: 9, caption: "Values" });
});

test.each(["Figures 6.7, 8.3, and 12.14.", "Figure 6.7, Figure 8.3, and Figure 12.14."])("hover each ID in %s", text => {
  const labels = ["6.7","8.3","12.14"];
  const doc = Text.of([text, ...labels.map(id => "> [!figure] Figure " + id)]);
  for (const id of labels) expect(referenceAt(doc, text.indexOf(id), 1)?.target.title).toBe("Figure " + id);
});
