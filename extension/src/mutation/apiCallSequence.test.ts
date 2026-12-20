import { describe, expect, it, vi } from "vitest";
import { parseApiCallSequence, runApiCallSequence } from "./apiCallSequence.js";

describe("apiCallSequence", () => {
  it("returns undefined for ordinary layout JSON and rejects malformed steps", () => {
    expect(parseApiCallSequence('{"placements":[]}')).toBeUndefined();
    expect(() => parseApiCallSequence('{"apiCalls":[{"call":"a b"}]}')).toThrow(/needs a 'call'/);
    expect(() => parseApiCallSequence('{"apiCalls":[]}')).toThrow(/between 1 and/);
  });

  it("runs calls in order, binds this, resolves $ref and builds a Blob", async () => {
    const lib = {
      prefix: "lib:",
      getPersonalLibraryUuid: vi.fn(async function (this: any) {
        return this.prefix + "42";
      })
    };
    const model = {
      create: vi.fn(async (_lib: string, blob: Blob, _cls: unknown[], _unit: string) => [String(blob.size)])
    };
    const eda = { lib_LibrariesList: lib, lib_3DModel: model } as any;
    const steps = parseApiCallSequence(
      JSON.stringify({
        apiCalls: [
          { call: "lib_LibrariesList.getPersonalLibraryUuid", as: "lib" },
          {
            call: "lib_3DModel.create",
            args: [{ $ref: "lib" }, { $blob: "solid x", type: "model/step" }, [], "mm"],
            as: "ids"
          }
        ]
      })
    )!;
    const results = await runApiCallSequence(eda, steps);
    expect(results.map((r) => r.ok)).toEqual([true, true]);
    expect(results[0].result).toBe("lib:42");
    expect(model.create.mock.calls[0][0]).toBe("lib:42");
    expect(results[1].result).toEqual(["7"]);
  });

  it("calls methods of an earlier result, reads getters, and stops at the first failure", async () => {
    const comp = { getState_Designator: () => "U1", getState_Model3D: () => ({ uuid: "m" }), toAsync: () => comp };
    const eda = {
      pcb_PrimitiveComponent: {
        get: async () => comp,
        boom: async () => {
          throw new Error("nope");
        },
        never: vi.fn()
      }
    } as any;
    const results = await runApiCallSequence(eda, [
      { call: "pcb_PrimitiveComponent.get", args: ["e1"], as: "c", getters: true },
      { call: "getState_Designator", on: "c" },
      { call: "pcb_PrimitiveComponent.boom" },
      { call: "pcb_PrimitiveComponent.never" }
    ]);
    expect(results).toHaveLength(3);
    expect(results[0].result).toEqual({ Designator: "U1", Model3D: { uuid: "m" } });
    expect(results[1].result).toBe("U1");
    expect(results[2]).toMatchObject({ ok: false, error: "nope" });
    expect(eda.pcb_PrimitiveComponent.never).not.toHaveBeenCalled();
  });
});
