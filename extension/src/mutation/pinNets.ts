/** Local fork: pin-by-pin comparison of the schematic and the PCB netlist. */

/** Reads the *NET* section of a PADS netlist into "U1.3" -> net name. */
export function parsePadsNetlist(source: string): Map<string, string> {
  const pins = new Map<string, string>();
  const start = source.indexOf("*NET*");
  if (start < 0) return pins;
  let net: string | undefined;
  for (const raw of source.slice(start).split(/\r?\n/).slice(1)) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith("*SIGNAL*")) {
      net = line.slice("*SIGNAL*".length).trim();
    } else if (line.startsWith("*")) {
      net = undefined;
    } else if (net) {
      for (const pin of line.split(/\s+/)) pins.set(pin, net);
    }
  }
  return pins;
}

export interface PinNetComparison {
  comparedPins: number;
  differenceCount: number;
  differences: Array<{ pin: string; schematic?: string; pcb?: string }>;
}

export function comparePinNets(schematic: Map<string, string>, pcb: Map<string, string>): PinNetComparison {
  const pins = Array.from(new Set([...schematic.keys(), ...pcb.keys()])).sort();
  const differences = pins
    .filter((pin) => schematic.get(pin) !== pcb.get(pin))
    .map((pin) => ({ pin, schematic: schematic.get(pin), pcb: pcb.get(pin) }));
  return { comparedPins: pins.length, differenceCount: differences.length, differences: differences.slice(0, 200) };
}
