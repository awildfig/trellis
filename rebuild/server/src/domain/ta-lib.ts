/**
 * Official TA-Lib, compiled to a portable local WebAssembly asset.
 * Every exposed rule is a named, single numeric output. Price inputs are the
 * current pair's candles, and a one-series input is that pair's close.
 */
import { readFileSync } from "node:fs";
import { WASI } from "node:wasi";
import type { Bar } from "./indicator-math.ts";

// Node provides WebAssembly at runtime. Describe the small part used here
// without requiring browser globals in a server-only TypeScript check.
declare const WebAssembly: {
  Module: new (bytes: Uint8Array) => object;
  Instance: new (module: object, imports: ReturnType<WASI["getImportObject"]>) =>
    Parameters<WASI["initialize"]>[0] & { exports: unknown };
};

interface Option {
  key: string;
  label: string;
  def: number;
  int: boolean;
  min?: number;
  max?: number;
  choices?: [number, string][];
}

interface TalibFunction {
  function: string;
  group: string;
  hint: string;
  close: boolean;
  volume: boolean;
  params: Option[];
  outputs: {
    index: number;
    name: string;
    int: boolean;
    kind: "directional" | "pattern" | "colour" | "number";
  }[];
}

interface Kernel {
  memory: { readonly buffer: ArrayBuffer };
  malloc(size: number): number;
  free(ptr: number): void;
  TA_Initialize(): number;
  trellis_ta_lookback(name: number, options: number): number;
  trellis_ta_series(name: number, options: number, size: number, input: number, index: number, output: number, bounds: number): number;
}

const directory = new URL("../../vendor/ta-lib/", import.meta.url);
const catalogue: TalibFunction[] = JSON.parse(readFileSync(new URL("catalogue.json", directory), "utf8"));
const outputs = new Map<string, { row: TalibFunction; output: TalibFunction["outputs"][number] }>();

function title(name: string): string {
  return name.replace(/^out(?:Real|Integer)?(?=[A-Z])/, "").replace(/([a-z0-9])([A-Z])/g, "$1 $2");
}

export const taIndicators = catalogue.flatMap((row) => row.outputs.map((output) => {
  const id = `ta_${row.function.toLowerCase()}${row.outputs.length > 1 ? `_${output.index}` : ""}`;
  outputs.set(id, { row, output });
  const category = `ta_${row.group.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/_$/, "")}`;
  const groupLabel = `TA-Lib · ${row.group}`;
  const outputName = row.outputs.length > 1 ? ` · ${title(output.name)}` : "";
  const isPattern = output.kind !== "number";
  const name = isPattern && row.function.startsWith("CDL") ? row.hint : row.function;
  const details = output.kind === "directional"
    ? "Positive is bullish, negative is bearish and zero means no match."
    : output.kind === "colour"
      ? "Zero means no match. The sign of a match describes the candle colour."
      : output.kind === "pattern" ? "Zero means no match. A positive value marks a match." : "";
  return {
    id,
    name: name + outputName,
    cat: category,
    groupLabel,
    unit: "",
    ...(isPattern ? { defThreshold: 0, event: output.kind } : {}),
    params: row.params,
    edu: { what: [row.hint + ".", outputName ? `Output: ${title(output.name)}.` : "", row.close ? "Uses the close." : "", details].filter(Boolean).join(" ") },
    liq: false,
  };
}));

export const isTaIndicator = (id: string): boolean => outputs.has(id);

let library: Kernel | undefined;

function kernel(): Kernel {
  if (!library) {
    // No filesystem, arguments or environment are passed to the reactor.
    const wasi = new WASI({ version: "preview1", args: [], env: {}, preopens: {} });
    const module = new WebAssembly.Module(readFileSync(new URL("ta-lib.wasm", directory)));
    const instance = new WebAssembly.Instance(module, wasi.getImportObject());
    wasi.initialize(instance);
    const exports = instance.exports as unknown as Kernel;
    if (exports.TA_Initialize() !== 0) throw new Error("TA-Lib could not start.");
    library = exports;
  }
  return library;
}

function withBuffers<T>(lib: Kernel, sizes: number[], run: (...ptrs: number[]) => T): T {
  const ptrs: number[] = [];
  try {
    for (const size of sizes) {
      const ptr = lib.malloc(Math.max(8, size));
      if (!ptr) throw new Error("TA-Lib could not allocate its candle buffers.");
      ptrs.push(ptr);
    }
    return run(...ptrs);
  } finally {
    for (const ptr of ptrs) lib.free(ptr);
  }
}

function request<T>(row: TalibFunction, params: Record<string, number>, run: (lib: Kernel, name: number, options: number) => T): T {
  const lib = kernel();
  return withBuffers(lib, [row.function.length + 1, row.params.length * 8], (name, options) => {
    new Uint8Array(lib.memory.buffer, name, row.function.length + 1).set(Buffer.from(row.function + "\0"));
    new Float64Array(lib.memory.buffer, options, row.params.length).set(row.params.map((spec) => params[spec.key] ?? spec.def));
    return run(lib, name, options);
  });
}

/** A negative lookback means this combination of settings is not supported. */
export function taLookback(id: string, params: Record<string, number>): number {
  const spec = outputs.get(id);
  if (!spec) return -1;
  return request(spec.row, params, (lib, name, options) => lib.trellis_ta_lookback(name, options));
}

function readable(bar: Bar, needsVolume: boolean): boolean {
  return [bar.t, bar.o, bar.h, bar.l, bar.c].every(Number.isFinite)
    && bar.l > 0 && bar.l <= Math.min(bar.o, bar.c) && bar.h >= Math.max(bar.o, bar.c)
    && (!needsVolume || (typeof bar.v === "number" && Number.isFinite(bar.v) && bar.v >= 0));
}

export function taSeries(id: string, bars: readonly Bar[], params: Record<string, number>, stepMs: number): number[] {
  const result = new Array<number>(bars.length).fill(NaN);
  const spec = outputs.get(id);
  if (!spec || !bars.length) return result;
  const { row, output } = spec;

  return request(row, params, (lib, name, options) => {
    const lookback = lib.trellis_ta_lookback(name, options);
    if (lookback < 0 || lookback >= bars.length) return result;
    let start = 0;
    let step = stepMs;
    let end = 0;

    // Re-seed at an invalid bar or gap. An unavailable volume cannot become a
    // zero-volume reading, and future bars never fill an earlier missing value.
    while (end < bars.length) {
      while (start < bars.length && !readable(bars[start], row.volume)) start++;
      end = start + 1;
      while (end < bars.length && readable(bars[end], row.volume)) {
        const spacing = bars[end].t - bars[end - 1].t;
        if (spacing <= 0 || (step && spacing !== step)) {
          if (!stepMs && spacing > 0 && spacing < step) step = spacing;
          break;
        }
        step = spacing;
        end++;
      }
      const size = end - start;
      if (start < bars.length && size > lookback) {
        withBuffers(lib, [size * 5 * 8, size * 8, 8], (input, out, bounds) => {
          const data = new Float64Array(lib.memory.buffer, input, size * 5);
          for (let i = 0; i < size; i++) {
            const bar = bars[start + i];
            data[i] = bar.o;
            data[size + i] = bar.h;
            data[2 * size + i] = bar.l;
            data[3 * size + i] = bar.c;
            data[4 * size + i] = bar.v ?? 0;
          }
          if (lib.trellis_ta_series(name, options, size, input, output.index, out, bounds) !== 0) return;
          // The wasm allocator can grow memory during the call. Recreate the
          // views afterwards so they point to the current buffer.
          const [offset, count] = new Int32Array(lib.memory.buffer, bounds, 2);
          if (offset < 0 || count < 0 || offset + count > size) return;
          const values = output.int ? new Int32Array(lib.memory.buffer, out, count) : new Float64Array(lib.memory.buffer, out, count);
          for (let i = 0; i < count; i++) if (Number.isFinite(values[i])) result[start + offset + i] = values[i];
        });
      }
      start = end;
    }
    return result;
  });
}
