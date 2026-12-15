import { expect, test } from "bun:test";
import { initialRenderer, scrollsSlowly } from "./renderer.js";

const gpu = (vendor: string, architecture: string) => ({ vendor, architecture });

test("older Adreno and missing WebGPU use the CPU canvas; recent GPUs use WebGPU", () => {
  expect(initialRenderer(null, gpu("qualcomm", "adreno-6xx"), "a")).toBe("only");
  expect(initialRenderer(null, undefined, "a")).toBe("only");
  expect(initialRenderer(null, gpu("qualcomm", "adreno-7xx"), "a")).toBe("auto");
  expect(initialRenderer(null, gpu("arm", "valhall"), "a")).toBe("auto");
});

test("a measured choice wins until the WebView changes", () => {
  const recent = gpu("qualcomm", "adreno-7xx");
  expect(initialRenderer({ mode: "only", build: "a" }, recent, "a")).toBe("only");
  expect(initialRenderer({ mode: "only", build: "a" }, recent, "b")).toBe("auto");
  expect(initialRenderer({ mode: "bogus", build: "a" }, recent, "a")).toBe("auto");
});

test("only sustained slow scrolling counts", () => {
  expect(scrollsSlowly(Array(50).fill(100))).toBeNull();
  expect(scrollsSlowly(Array(200).fill(44))).toBe(true);
  expect(scrollsSlowly([...Array(170).fill(16.7), ...Array(30).fill(120)])).toBe(false);
});