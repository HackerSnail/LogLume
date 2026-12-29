// Compare large integer counters and fractional timestamps without rounding
// through Number. Exponents affect magnitude only and never allocate padding.
export interface Decimal { sign: number; power: number; digits: string }
export function decimal(input: string): Decimal | undefined {
  const m = /^([+-]?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/.exec(input.trim());
  if (!m || (!m[2] && !m[3])) return;
  const exponent = Number(m[4] ?? 0);
  if (Math.abs(exponent) > 1e9) return;
  const raw = m[2] + (m[3] ?? "");
  const first = raw.search(/[1-9]/);
  if (first < 0) return { sign: 0, power: 0, digits: "" };
  let end = raw.length;
  while (raw[end - 1] === "0") end--;
  return { sign: m[1] === "-" ? -1 : 1, power: m[2].length - first + exponent, digits: raw.slice(first, end) };
}

export const compareText = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
export const compareDecimal = (a: Decimal, b: Decimal) =>
  a.sign - b.sign || a.sign * (a.power - b.power || compareText(a.digits, b.digits));
