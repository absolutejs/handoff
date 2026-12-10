import { describe, expect, test } from "bun:test";
import { Type } from "typebox";
import { manifest } from "../src/manifest";

describe("manifest schemas", () => {
  test("settings are built with typebox 1.x", () => {
    expect(Type.IsObject(manifest.settings)).toBe(true);
  });

  test("every tool input is built with typebox 1.x", () => {
    for (const [name, tool] of Object.entries(manifest.tools ?? {})) {
      expect({
        name,
        typebox1: Type.IsObject(tool.input) || Type.IsUnion(tool.input),
      }).toEqual({ name, typebox1: true });
    }
  });
});
