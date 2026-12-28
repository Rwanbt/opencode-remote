import { expect, test } from "bun:test";
import { forgetLiveWindows } from "./single-window.js";

test("drops only the live-window registry, so a relaunch reuses the main tab list", () => {
  const rows = new Map([
    ["opencode.tabs.live.a", "{}"],
    ["opencode.window.browser.a.dat:tabs", "[]"],
    ["opencode.tabs.live.b", "{}"],
  ]);
  forgetLiveWindows({
    get length() { return rows.size; },
    key: (index: number) => [...rows.keys()][index],
    removeItem: (key: string) => rows.delete(key),
  });
  expect([...rows.keys()]).toEqual(["opencode.window.browser.a.dat:tabs"]);
});
