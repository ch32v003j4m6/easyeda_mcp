import { describe, expect, it, vi } from "vitest";
import { compareSchematicPcb } from "./schematicPcbSyncMutations.js";

/** Like EasyEDA: components are readable from any tab, a netlist only from its own tab. */
function project(options: { linked?: boolean; pcbNet?: string } = {}) {
  let active = "pcb-1";
  const docs: Record<string, string> = { "pcb-1": "pcb", "page-other": "schematic", "page-1": "schematic" };
  const eda: any = {
    dmt_SelectControl: { getCurrentDocumentInfo: async () => ({ documentType: docs[active], uuid: active }) },
    dmt_EditorControl: {
      openDocument: vi.fn(async (id: string) => {
        active = id;
        return id;
      })
    },
    dmt_Schematic: { getAllSchematicsInfo: async () => [{ pages: [{ uuid: "page-other" }, { uuid: "page-1" }] }] },
    dmt_Board: {
      getCurrentBoardInfo: async () =>
        options.linked === false ? undefined : { pcb: { uuid: "pcb-1" }, schematic: { page: [{ uuid: "page-1" }] } }
    },
    sch_PrimitiveComponent: { getAll: async () => [{ primitiveId: "s1", designator: "U1" }] },
    sch_Net: { getAllNetsName: async () => ["A"] },
    sch_Netlist: {
      getNetlist: async () =>
        active === "page-1" ? "(\nA\nU1-1\n)\n" : active === "page-other" ? "(\nWRONG\nU1-1\n)\n" : ""
    },
    pcb_PrimitiveComponent: { getAll: async () => [{ primitiveId: "p1", designator: "U1" }] },
    pcb_Net: {
      getAllNetsName: async () => ["A"],
      getNetlist: async () =>
        active === "pcb-1" ? ["*NET*\n*SIGNAL* " + (options.pcbNet ?? "A") + "\nU1.1\n*END*"] : undefined
    }
  };
  return { eda, active: () => active };
}

describe("pin net comparison", () => {
  it("reads the netlist of the schematic linked to the board and returns to the PCB tab", async () => {
    const p = project();
    const report = await compareSchematicPcb(() => p.eda);
    expect(report.pinNets).toEqual({ comparedPins: 1, differenceCount: 0, differences: [] });
    expect(p.eda.dmt_EditorControl.openDocument).not.toHaveBeenCalledWith("page-other");
    expect(p.active()).toBe("pcb-1");
  });

  it("reports a pin on another net", async () => {
    const p = project({ pcbNet: "B" });
    const report = await compareSchematicPcb(() => p.eda);
    expect(report.pinNets?.differences).toEqual([{ pin: "U1.1", schematic: "A", pcb: "B" }]);
  });

  it("does not guess when no schematic is linked", async () => {
    const p = project({ linked: false });
    const report = await compareSchematicPcb(() => p.eda);
    expect(report.pinNets).toBeUndefined();
    expect(p.eda.dmt_EditorControl.openDocument).not.toHaveBeenCalled();
  });
});
