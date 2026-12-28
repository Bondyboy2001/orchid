import { describe, expect, test } from "vitest";
import { columnWidths, TableWindow } from "./tableWindow";

describe("large Markdown tables", () => {
  test("checks every cell and the header before windowing", () => {
    const rows = Array.from({ length: 500 }, (_, i) => [String(i), "Group 1"]);
    const table = { header: ["Count", "Group"], align: [], rows };
    expect(columnWidths(table)).toHaveLength(2);
    expect(columnWidths({ ...table, rows: rows.slice(1) })).toBeNull();
    expect(columnWidths({ ...table, header: ["Count", "*Group*"] })).toBeNull();
    for (const text of ["**bold**", "[[Link]]", "$x$", "<br>", "long paragraph ".repeat(4)]) {
      rows[499][1] = text;
      expect(columnWidths(table)).toBeNull();
    }
  });

  test("jumps, reuses overlapping rows and preserves a focused cell offscreen", () => {
    const table = document.createElement("table");
    const body = table.createTBody();
    document.body.append(table);
    try {
      const rows = new TableWindow(body, 5000, (i) => {
        const row = document.createElement("tr");
        row.insertCell().textContent = String(i);
        row.getBoundingClientRect = () => ({ height: 32 }) as DOMRect;
        return row;
      }, () => {});
      const first = rows.cell(1, 0)!;
      first.tabIndex = 0;
      first.focus();
      rows.measure(32000, 32742, 1)!();
      expect(document.activeElement).toBe(first);
      const middle = rows.cell(1020, 0)!;
      expect(middle.textContent).toBe("1019");
      rows.measure(32640, 33382, 1)!();
      expect(rows.cell(1020, 0)).toBe(middle);
      first.blur();
      expect(rows.cell(5000, 0)?.textContent).toBe("4999");
      expect(first.isConnected).toBe(false);
      expect(body.rows.length).toBeLessThan(100);
      expect(rows.cell(1, 0)?.textContent).toBe("0");
    } finally {
      table.remove();
    }
  });
});
