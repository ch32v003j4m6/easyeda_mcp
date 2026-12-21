import { apiError, ensureApi, inferDocumentType, optionalCall, sanitize, timestamp, toArray } from "../helpers.js";
import {
  fetchDeviceDetails,
  compareDevices as compareDevicesFn,
  verifyPinPadMapping as verifyPinPadMappingFn
} from "../reporting/deviceLibraryReports.js";
import {
  export3dModel as export3dModelEnhancement,
  exportDxf as exportDxfEnhancement,
  exportImage as exportImageEnhancement,
  exportProjectArchive as exportProjectArchiveEnhancement,
  validateExportContent,
  validateExportDestination
} from "../reporting/exportEnhancements.js";
import type { EasyEdaApi, RpcHandler } from "../types.js";

export function extractFile(value: unknown): unknown {
  if (typeof File !== "undefined" && value instanceof File) {
    return value;
  }
  if (Array.isArray(value)) {
    return value.find((item) => typeof File !== "undefined" && item instanceof File) ?? value[0];
  }
  if (value && typeof value === "object" && "file" in value) {
    return (value as { file: unknown }).file;
  }
  return value;
}

export async function pickManufactureApi(
  api: () => EasyEdaApi,
  scope: string | undefined,
  method: string
): Promise<any> {
  const eda = api();
  if (scope === "schematic") {
    ensureApi("sch_ManufactureData", method, eda);
    return eda.sch_ManufactureData;
  }
  if (scope === "pcb") {
    ensureApi("pcb_ManufactureData", method, eda);
    return eda.pcb_ManufactureData;
  }

  // Auto-detect from active document type so schematic tabs never invoke pcb_ManufactureData
  const docInfo = await optionalCall(() => eda.dmt_SelectControl?.getCurrentDocumentInfo?.());
  const docType = inferDocumentType(docInfo);
  if (docType === "schematic" && eda.sch_ManufactureData?.[method]) {
    return eda.sch_ManufactureData;
  }
  if (docType === "pcb" && eda.pcb_ManufactureData?.[method]) {
    return eda.pcb_ManufactureData;
  }
  if (eda.pcb_ManufactureData?.[method]) {
    return eda.pcb_ManufactureData;
  }
  ensureApi("sch_ManufactureData", method, eda);
  return eda.sch_ManufactureData;
}

/** Joins a directory and a file name with the separator the directory already uses. */
function joinPath(directory: string, name: string): string {
  const separator = directory.includes("\\") && !directory.includes("/") ? "\\" : "/";
  return `${directory.replace(/[\\/]+$/, "")}${separator}${name}`;
}

/** Picks a name that is not taken yet, so an export never replaces an existing file. */
async function freePath(fs: any, directory: string, fileName: string): Promise<string> {
  const dot = fileName.lastIndexOf(".");
  const stem = dot > 0 ? fileName.slice(0, dot) : fileName;
  const ext = dot > 0 ? fileName.slice(dot) : "";
  for (let index = 1; index <= 200; index += 1) {
    const candidate = joinPath(directory, index === 1 ? fileName : `${stem}-${index}${ext}`);
    if (!(await fs.existsPathInFileSystem(candidate))) {
      return candidate;
    }
  }
  throw new Error(`No free file name for ${fileName} in ${directory}.`);
}

/**
 * Writes the file straight to disk, without the editor's save dialog. The target is `destinationPath`,
 * or the "exports" folder in the EasyEDA documents folder. Returns undefined with the reasons when the
 * client cannot write (browser, no external interaction permission, folder refused).
 */
async function writeWithoutDialog(
  eda: EasyEdaApi,
  file: unknown,
  fileName: string,
  destinationPath: string | undefined
): Promise<{ path?: string; problems: string[] }> {
  const fs = eda.sys_FileSystem;
  const problems: string[] = [];
  if (!fs?.saveFileToFileSystem || !fs.existsPathInFileSystem) {
    return { problems: ["This EasyEDA Pro version has no direct file writing."] };
  }
  const directories: string[] = [];
  if (destinationPath) {
    directories.push(destinationPath.trim());
  }
  try {
    const edaPath = await fs.getEdaPath?.();
    if (edaPath) {
      directories.push(joinPath(String(edaPath), "exports"));
    }
  } catch (error) {
    problems.push(`getEdaPath: ${error instanceof Error ? error.message : String(error)}`);
  }
  for (const directory of directories) {
    try {
      if (!(await fs.existsPathInFileSystem(directory))) {
        await fs.createDirectoryInFileSystem?.(directory);
      }
      const path = await freePath(fs, directory, fileName);
      if ((await fs.saveFileToFileSystem(path, file)) && (await fs.existsPathInFileSystem(path))) {
        return { path, problems };
      }
      problems.push(`${directory}: EasyEDA refused the write.`);
    } catch (error) {
      problems.push(`${directory}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return { problems };
}

export async function saveApiFile(
  api: () => EasyEdaApi,
  file: unknown,
  fallbackFileName: string,
  betaApi: boolean,
  destinationPath?: string,
  explicitFormat?: string
): Promise<Record<string, unknown>> {
  const eda = api();
  const normalizedFile = extractFile(file);
  const ext = fallbackFileName.split(".").pop() ?? "dat";
  const format = explicitFormat ?? ext;

  if (!normalizedFile) {
    const validation = validateExportContent(format, file, fallbackFileName, destinationPath);
    return {
      saved: false,
      file: sanitize(file),
      reason: "EasyEDA returned a non-File value; returning it without saving.",
      betaApi,
      validation: sanitize(validation)
    };
  }

  const rawName = (normalizedFile as File).name || fallbackFileName;
  const hasExtension = /\.[^./\\]+$/.test(rawName);
  const fileName = !hasExtension && ext ? `${rawName}.${ext}` : rawName;
  const validation = validateExportContent(format, normalizedFile, fileName, destinationPath);
  if (destinationPath !== undefined) {
    const destination = validateExportDestination(fileName, destinationPath);
    if (!destination.valid || !/^(?:[\\/]|[A-Za-z]:[\\/])/.test(destinationPath.trim())) {
      throw apiError("invalid_destination", destination.error ?? "destinationPath must be an absolute folder path.");
    }
  }

  const written = await writeWithoutDialog(eda, normalizedFile, fileName, destinationPath);
  if (written.path) {
    return {
      saved: true,
      savedVia: "direct",
      fileName: written.path.split(/[\\/]/).pop(),
      path: written.path,
      ...(written.problems.length > 0 ? { warnings: written.problems } : {}),
      betaApi,
      validation: sanitize(validation)
    };
  }

  // Last resort: the editor's save dialog, where the user picks the folder.
  ensureApi("sys_FileSystem", "saveFile", eda);
  const saveResult = await eda.sys_FileSystem.saveFile(normalizedFile, fileName);
  return {
    saved: true,
    savedVia: "dialog",
    fileName,
    warnings: written.problems,
    saveResult: sanitize(saveResult),
    betaApi,
    validation: sanitize(validation)
  };
}

export function createExportHandlers(api: () => EasyEdaApi): Record<string, RpcHandler> {
  async function exportBom(params: Record<string, any>): Promise<Record<string, unknown>> {
    const fileName = params.fileName ?? `easyeda-bom-${timestamp()}`;
    const format = params.format ?? "csv";
    const mfgApi = await pickManufactureApi(api, params.scope, "getBomFile");
    const file = await mfgApi.getBomFile(fileName, format);
    return saveApiFile(api, file, `${fileName}.${format}`, true, params.destinationPath, format);
  }

  async function exportNetlist(params: Record<string, any>): Promise<Record<string, unknown>> {
    const fileName = params.fileName ?? `easyeda-netlist-${timestamp()}`;
    const mfgApi = await pickManufactureApi(api, params.scope, "getNetlistFile");
    const file = await mfgApi.getNetlistFile(fileName, params.netlistType);
    return saveApiFile(api, file, `${fileName}.net`, true, params.destinationPath, "net");
  }

  async function exportGerber(params: Record<string, any>): Promise<Record<string, unknown>> {
    const eda = api();
    ensureApi("pcb_ManufactureData", "getGerberFile", eda);
    const fileName = params.fileName ?? `easyeda-gerber-${timestamp()}`;
    const file = await eda.pcb_ManufactureData.getGerberFile(fileName);
    return saveApiFile(api, file, `${fileName}.zip`, true, params.destinationPath, "zip");
  }

  async function exportPdf(params: Record<string, any>): Promise<Record<string, unknown>> {
    const eda = api();
    const fileName = params.fileName ?? `easyeda-export-${timestamp()}`;
    const docInfo = await optionalCall(() => eda.dmt_SelectControl?.getCurrentDocumentInfo?.());
    const activeDocType = inferDocumentType(docInfo);
    const useSchematic =
      params.scope === "schematic" ||
      (params.scope !== "pcb" && activeDocType === "schematic") ||
      (!eda.pcb_ManufactureData?.getPdfFile &&
        Boolean(eda.sch_ManufactureData?.getPdfFile || eda.sch_ManufactureData?.getExportDocumentFile));

    if (useSchematic) {
      let file: unknown;
      if (eda.sch_ManufactureData?.getPdfFile) {
        file = await eda.sch_ManufactureData.getPdfFile(fileName);
      } else if (eda.sch_ManufactureData?.getExportDocumentFile) {
        file = await eda.sch_ManufactureData.getExportDocumentFile(fileName, "pdf");
      } else {
        throw apiError(
          "capability_unavailable",
          "Schematic PDF export (sch_ManufactureData.getPdfFile / getExportDocumentFile) is unavailable in the connected EasyEDA Pro version."
        );
      }
      return saveApiFile(api, file, `${fileName}.pdf`, true, params.destinationPath, "pdf");
    }
    ensureApi("pcb_ManufactureData", "getPdfFile", eda);
    const file = await eda.pcb_ManufactureData.getPdfFile(fileName);
    return saveApiFile(api, file, `${fileName}.pdf`, true, params.destinationPath, "pdf");
  }

  async function exportCpl(params: Record<string, any>): Promise<Record<string, unknown>> {
    const eda = api();
    ensureApi("pcb_ManufactureData", "getPickAndPlaceFile", eda);
    const fileName = params.fileName ?? `easyeda-cpl-${timestamp()}`;
    const format = params.format ?? "csv";
    const unit = params.unit ?? "mm";
    const file = await eda.pcb_ManufactureData.getPickAndPlaceFile(fileName, format, unit);
    return saveApiFile(api, file, `${fileName}.${format}`, true, params.destinationPath, format);
  }

  async function searchLibrary(params: Record<string, any>): Promise<Record<string, unknown>> {
    const eda = api();
    const query = String(params.query ?? "").trim();
    if (!query) {
      throw apiError("missing_query", "query parameter is required to search the component library.");
    }
    const limit = Math.max(1, Math.min(100, Number(params.limit ?? 20)));

    let rawResults: unknown;
    if (eda.lib_Device?.search) {
      rawResults = await eda.lib_Device.search(query);
    } else if (eda.lib_Search?.search) {
      rawResults = await eda.lib_Search.search(query);
    } else {
      throw apiError("api_unavailable", "eda.lib_Device.search is unavailable in this EasyEDA Pro environment.");
    }

    const list = toArray(rawResults);
    const results = list.slice(0, limit).map((item: any) => {
      if (!item || typeof item !== "object") return item;
      const rawPkg = item.package ?? item.footprint ?? item.packageName;
      const pkgName =
        rawPkg && typeof rawPkg === "object"
          ? (rawPkg.name ?? rawPkg.footprintName ?? rawPkg.title ?? rawPkg.uuid)
          : rawPkg;
      return {
        uuid: item.uuid ?? item.id,
        name: item.name ?? item.title,
        lcscCode: item.lcscCode ?? item.code ?? item.orderCode ?? item.partNumber,
        deviceType: item.deviceType ?? item.type,
        package: pkgName,
        manufacturer: item.manufacturer ?? item.mfr,
        description: item.description ?? item.comment,
        inStock: item.inStock ?? item.stock,
        isJlcBasic: item.isJlcBasic ?? item.basicPart
      };
    });

    return {
      query,
      count: results.length,
      total: list.length,
      results: sanitize(results),
      raw: sanitize(list.slice(0, limit))
    };
  }

  return {
    exportBom,
    exportNetlist,
    exportGerber,
    exportPdf,
    exportCpl,
    exportImage: (params: Record<string, any>) =>
      exportImageEnhancement(
        api,
        (file, name) => saveApiFile(api, file, name, true, params.destinationPath, params.format),
        params
      ),
    export3dModel: (params: Record<string, any>) =>
      export3dModelEnhancement(
        api,
        (file, name) => saveApiFile(api, file, name, true, params.destinationPath, params.format),
        params
      ),
    exportProjectArchive: (params: Record<string, any>) =>
      exportProjectArchiveEnhancement(
        api,
        (file, name) => saveApiFile(api, file, name, true, params.destinationPath, params.format),
        params
      ),
    exportDxf: (params: Record<string, any>) =>
      exportDxfEnhancement(
        api,
        (file, name) => saveApiFile(api, file, name, true, params.destinationPath, "dxf"),
        params
      ),
    searchLibrary,
    getDeviceDetails: (params: Record<string, any>) => fetchDeviceDetails(api, params as any),
    compareDevices: (params: Record<string, any>) => compareDevicesFn(api, params as any),
    verifyPinPadMapping: (params: Record<string, any>) => verifyPinPadMappingFn(api, params as any)
  };
}
