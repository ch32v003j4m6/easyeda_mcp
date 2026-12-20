import { apiError, isRecord, sanitize } from "../helpers.js";
import type { EasyEdaApi } from "../types.js";

/**
 * A small interpreter that runs a list of EasyEDA Pro API calls.
 *
 * It exists so that a capability the fixed tool set does not cover (uploading a 3D model, binding it to a
 * footprint, reading a library item) can be used without building and reinstalling the extension each time.
 * It is not eval: a step names an "eda.<class>.<method>" (or a method of an earlier result) and gives its
 * arguments as JSON. The sequence travels as easyeda_layout_json content {"apiCalls":[...]} and runs only
 * after the usual prepare + CONFIRM round trip.
 */
export interface ApiCallStep {
  /** "lib_3DModel.create" (resolved on eda) or, with "on", the method or property name of that value. */
  call: string;
  /** Name of an earlier result ("as") to call the method on; a dotted path is allowed. */
  on?: string;
  args?: unknown[];
  /** Keep the raw result under this name for later {"$ref": "..."} arguments. */
  as?: string;
  /** Go on with the next step when this one fails. */
  optional?: boolean;
  /** Report method names of the result instead of its data. */
  describe?: boolean;
  /** Report every zero-argument getState_* value of the result (or of each array item). */
  getters?: boolean;
  /** Read a Blob or File result as text. */
  readText?: boolean;
  /** Wait after the call; EasyEDA needs time after some writes. */
  sleepMs?: number;
  /** Cap for the reported JSON of this step (default 6000 characters). */
  maxChars?: number;
}

export interface ApiCallStepResult {
  call: string;
  ok: boolean;
  result?: unknown;
  error?: string;
  ms: number;
}

const MAX_STEPS = 40;

export function parseApiCallSequence(content: string): ApiCallStep[] | undefined {
  if (typeof content !== "string" || !content.includes('"apiCalls"')) return undefined;
  let json: unknown;
  try {
    json = JSON.parse(content);
  } catch {
    return undefined;
  }
  if (!isRecord(json) || !Array.isArray(json.apiCalls)) return undefined;
  const steps = json.apiCalls as unknown[];
  if (steps.length === 0 || steps.length > MAX_STEPS) {
    throw apiError("invalid_api_calls", "apiCalls needs between 1 and " + MAX_STEPS + " steps.");
  }
  return steps.map((raw, index) => {
    if (!isRecord(raw) || typeof raw.call !== "string" || !/^[A-Za-z_$][\w$]*(\.[A-Za-z_$][\w$]*)*$/.test(raw.call)) {
      throw apiError("invalid_api_calls", "apiCalls[" + index + "] needs a 'call' such as \"lib_3DModel.create\".");
    }
    if (raw.args !== undefined && !Array.isArray(raw.args)) {
      throw apiError("invalid_api_calls", "apiCalls[" + index + "].args must be an array.");
    }
    return raw as unknown as ApiCallStep;
  });
}

function lookup(vars: Record<string, unknown>, path: string): unknown {
  let value: unknown = vars;
  for (const key of path.split(".")) {
    if (value === null || value === undefined) return undefined;
    value = (value as Record<string, unknown>)[key];
  }
  return value;
}

function decodeBase64(data: string): Uint8Array {
  const binary = atob(data);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function resolveArg(value: unknown, vars: Record<string, unknown>): unknown {
  if (Array.isArray(value)) return value.map((item) => resolveArg(item, vars));
  if (!isRecord(value)) return value;
  if (typeof value.$ref === "string") return lookup(vars, value.$ref);
  const text = value.$blob ?? value.$file;
  if (typeof text === "string") {
    const part: BlobPart = value.encoding === "base64" ? (decodeBase64(text) as unknown as BlobPart) : text;
    const type = typeof value.type === "string" ? value.type : "application/octet-stream";
    if (value.$file !== undefined) {
      return new File([part], typeof value.name === "string" ? value.name : "file.bin", { type });
    }
    return new Blob([part], { type });
  }
  const output: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) output[key] = resolveArg(item, vars);
  return output;
}

function methodNames(value: unknown): string[] {
  const names = new Set<string>();
  let proto: unknown = value;
  // No reference to Function here: EasyEDA's extension sandbox does not define it.
  while (proto && Object.getPrototypeOf(proto) !== null) {
    for (const name of Object.getOwnPropertyNames(proto)) {
      if (name !== "constructor") names.add(name);
    }
    proto = Object.getPrototypeOf(proto);
  }
  return Array.from(names).sort();
}

function readGetters(value: unknown): unknown {
  if (Array.isArray(value)) return value.slice(0, 60).map(readGetters);
  if (value === null || typeof value !== "object") return value;
  const output: Record<string, unknown> = {};
  for (const name of methodNames(value)) {
    const fn = (value as Record<string, unknown>)[name];
    if (!name.startsWith("getState_") || typeof fn !== "function" || fn.length > 0) continue;
    try {
      output[name.slice("getState_".length)] = sanitize(fn.call(value));
    } catch (error) {
      output[name.slice("getState_".length)] =
        "[error: " + (error instanceof Error ? error.message : String(error)) + "]";
    }
  }
  return Object.keys(output).length > 0 ? output : sanitize(value);
}

function capped(value: unknown, maxChars: number): unknown {
  let text: string;
  try {
    text = JSON.stringify(value) ?? "undefined";
  } catch {
    text = String(value);
  }
  return text.length <= maxChars ? value : { truncated: true, chars: text.length, text: text.slice(0, maxChars) };
}

export async function runApiCallSequence(eda: EasyEdaApi, steps: ApiCallStep[]): Promise<ApiCallStepResult[]> {
  const vars: Record<string, unknown> = {};
  const results: ApiCallStepResult[] = [];
  for (const step of steps) {
    const started = Date.now();
    const entry: ApiCallStepResult = { call: step.on ? step.on + "." + step.call : step.call, ok: false, ms: 0 };
    try {
      const path = step.call.split(".");
      const name = path.pop() as string;
      let target: unknown = step.on ? lookup(vars, step.on) : eda;
      for (const key of path) target = target === null || target === undefined ? undefined : (target as any)[key];
      if (target === null || target === undefined) throw new Error("'" + entry.call + "' has no target object.");
      const member = (target as any)[name];
      const args = (step.args ?? []).map((arg) => resolveArg(arg, vars));
      let value: unknown;
      if (typeof member === "function") {
        value = await member.apply(target, args);
      } else if (args.length === 0 && member !== undefined) {
        value = member;
      } else {
        throw new Error("'" + entry.call + "' is not a function.");
      }
      if (step.as) vars[step.as] = value;
      let report: unknown;
      if (step.describe) {
        report = {
          type: Array.isArray(value) ? "array[" + value.length + "]" : typeof value,
          methods: methodNames(Array.isArray(value) ? value[0] : value)
        };
      } else if (step.readText && typeof Blob !== "undefined" && value instanceof Blob) {
        report = { size: value.size, type: value.type, text: await value.text() };
      } else if (step.getters) {
        report = readGetters(value);
      } else {
        report = sanitize(value);
      }
      entry.result = capped(report, step.maxChars ?? 6000);
      entry.ok = true;
      if (step.sleepMs && step.sleepMs > 0)
        await new Promise((resolve) => setTimeout(resolve, Math.min(step.sleepMs as number, 10_000)));
    } catch (error) {
      entry.error = error instanceof Error ? error.message : String(error);
    }
    entry.ms = Date.now() - started;
    results.push(entry);
    if (!entry.ok && !step.optional) break;
  }
  return results;
}
