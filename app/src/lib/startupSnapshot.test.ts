import { expect, test } from "vitest";
import { saveStartupSnapshot } from "./startupSnapshot";

test("an oversized table keeps the last usable snapshot, and today's typography", () => {
  const shell = document.createElement("section");
  shell.className = "shell";
  shell.innerHTML = '<table class="cm-table"><tbody><tr><td>Sample</td></tr></tbody></table>';
  document.body.append(shell);
  const root = document.documentElement.style;
  const previous = root.getPropertyValue("--text-size");
  try {
    saveStartupSnapshot();
    const saved = localStorage.getItem("orchid:startup-snapshot");
    expect(saved).toContain("Sample");
    shell.querySelector("tbody")!.innerHTML = ("<tr>" + "<td></td>".repeat(20) + "</tr>").repeat(850);
    root.setProperty("--text-size", "19px");
    saveStartupSnapshot();
    expect(localStorage.getItem("orchid:startup-snapshot")).toBe(saved);
    expect(JSON.parse(localStorage.getItem("orchid:startup-vars")!)["--text-size"]).toBe("19px");
    shell.querySelector("table")!.classList.add("cm-cell-host");
    shell.append("Visible content");
    saveStartupSnapshot();
    expect(localStorage.getItem("orchid:startup-snapshot")).toContain("Visible content");
  } finally {
    shell.remove();
    root.setProperty("--text-size", previous);
    localStorage.removeItem("orchid:startup-snapshot");
    localStorage.removeItem("orchid:startup-vars");
  }
});
