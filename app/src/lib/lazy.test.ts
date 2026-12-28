import { describe, expect, test, vi } from "vitest";
import { lazy } from "./lazy";

describe("lazy", () => {
  test("loads once, then holds the value", async () => {
    const load = vi.fn(async () => 42);
    const l = lazy(load);
    expect(l.value).toBeUndefined();
    const [a, b] = await Promise.all([l.load(), l.load()]);
    expect([a, b, l.value]).toEqual([42, 42, 42]);
    await l.load();
    expect(load).toHaveBeenCalledTimes(1);
  });

  test("a failed load is tried again next time", async () => {
    const load = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce("ok");
    const l = lazy<string>(load);
    await expect(l.load()).rejects.toThrow("offline");
    expect(l.value).toBeUndefined();
    await expect(l.load()).resolves.toBe("ok");
    expect(l.value).toBe("ok");
    expect(load).toHaveBeenCalledTimes(2);
  });
});
