import { describe, expect, test } from "vitest";
import { memoryStorage } from "../test-utils";
import { PdfPlaces } from "./pdfPlaces";

const at = (page: number) => ({ page, top: 700, left: 0, zoom: "1.25" });

describe("PdfPlaces", () => {
  test("a place is kept per vault and read back next launch", () => {
    const storage = memoryStorage();
    PdfPlaces.load(storage, "/V").set("books/prob.pdf", at(35));
    expect(PdfPlaces.load(storage, "/V").get("books/prob.pdf")).toEqual(at(35));
    expect(PdfPlaces.load(storage, "/Other").get("books/prob.pdf")).toBeNull();
  });

  test("unreadable entries are left out", () => {
    const storage = memoryStorage();
    storage.setItem("orchid:pdf-places:/V", JSON.stringify({ "a.pdf": { page: "x" }, "b.pdf": at(3) }));
    const places = PdfPlaces.load(storage, "/V");
    expect(places.get("a.pdf")).toBeNull();
    expect(places.get("b.pdf")).toEqual(at(3));
  });
});
