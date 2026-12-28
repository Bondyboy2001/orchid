import { expect, test } from "vitest";
import { PlainStreamText } from "./streamText";

const text = (parts: { text: string }[]) => parts.map((p) => p.text).join("");
const shown = (chunks: string[]) => {
  const stream = new PlainStreamText();
  const lines: string[] = [];
  let tail = "";
  for (const chunk of chunks) {
    const view = stream.add(chunk);
    lines.push(...view.lines.map((line) => text(line)));
    tail = text(view.tail);
  }
  return lines.join("") + tail;
};

test("a growing unbroken line is appended, not copied afresh", () => {
  expect(shown(["one", "two", "three"])).toBe("onetwothree");
});

test("carriage returns overwrite as the stream view shows them, across chunks", () => {
  expect(shown(["100% abc\r", "50%", "\r", "done"])).toBe("done");
  expect(shown(["keep\r\nnext\n"])).toBe("keep\nnext\n");
  expect(shown(["abc\r"])).toBe("abc");
});

test("finished lines pass through with blank leading lines trimmed", () => {
  expect(shown(["\n \nfirst\nsecond\n", "tail"])).toBe("first\nsecond\ntail");
});

test("ANSI control sequences are stripped chunk by chunk", () => {
  expect(shown(["\u001b[31mred\n", "\u001b[0mplain"])).toBe("red\nplain");
});
