import { describe, expect, it } from "vitest";
import { placeToast } from "./toastPlace";

const screen = { width: 1400, height: 900 };
const size = { width: 200, height: 36 };
const site = (left: number, right: number, top = 80, bottom = 900) => ({ left, right, top, bottom });

describe("a message's place", () => {
  it("is the usual one with no website there", () => {
    expect(placeToast(size, [], screen)).toBeNull();
    expect(placeToast(size, [site(900, 1400)], screen)).toBeNull();
    expect(placeToast(size, [site(0, 1400, 80, 500)], screen)).toBeNull();
  });

  it("is the middle of the room beside a website", () => {
    expect(placeToast(size, [site(700, 1400)], screen)).toEqual({ middle: 350, room: 668, top: 832 });
    expect(placeToast(size, [site(250, 900)], screen)).toEqual({ middle: 1150, room: 468, top: 832 });
  });

  it("is above a website that leaves no room", () => {
    expect(placeToast(size, [site(0, 1400)], screen)).toEqual({ middle: 700, room: 1368, top: 40 });
    expect(placeToast(size, [site(250, 1400)], screen)).toMatchObject({ middle: 825, top: 40 });
    expect(placeToast(size, [site(0, 700), site(701, 1400)], screen)).toMatchObject({ top: 40 });
  });
});
