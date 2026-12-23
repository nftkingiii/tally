import { HttpError } from "./core.ts";

/** Exact decimal: value = n / 10^s. No floating point is used for any amount, quantity or rate. */
export class Dec {
  constructor(
    readonly n: bigint,
    readonly s: number,
  ) {}

  static readonly ZERO = new Dec(0n, 0);

  /** Accepts "1234", "-3.5", "1,234.50" (comma thousands groups). Anything else is refused. */
  static parse(raw: string | number, field = "number"): Dec {
    const text = typeof raw === "number" ? numberText(raw, field) : raw.trim();
    const m = /^([+-]?)(\d{1,2}(?:,\d{2})+,\d{3}|\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d+))?$/.exec(text) ?? /^([+-]?)()\.(\d+)$/.exec(text);
    if (!m) throw new HttpError(422, "unreadable_number", { field, value: text.slice(0, 40) });
    const int = (m[2] ?? "").replace(/,/g, "") || "0";
    const frac = m[3] ?? "";
    if (int.length + frac.length > 30) throw new HttpError(422, "number_too_long", { field });
    const n = BigInt(int + frac);
    return new Dec(m[1] === "-" ? -n : n, frac.length);
  }

  static of(v: bigint): Dec {
    return new Dec(v, 0);
  }

  private align(o: Dec): [bigint, bigint, number] {
    const s = Math.max(this.s, o.s);
    return [this.n * 10n ** BigInt(s - this.s), o.n * 10n ** BigInt(s - o.s), s];
  }

  add(o: Dec): Dec {
    const [a, b, s] = this.align(o);
    return new Dec(a + b, s);
  }
  sub(o: Dec): Dec {
    const [a, b, s] = this.align(o);
    return new Dec(a - b, s);
  }
  mul(o: Dec): Dec {
    return new Dec(this.n * o.n, this.s + o.s);
  }
  /** this × rate / 100, exact. */
  pct(rate: Dec): Dec {
    return new Dec(this.n * rate.n, this.s + rate.s + 2);
  }
  neg(): Dec {
    return new Dec(-this.n, this.s);
  }
  abs(): Dec {
    return this.n < 0n ? this.neg() : this;
  }
  cmp(o: Dec): number {
    const [a, b] = this.align(o);
    return a < b ? -1 : a > b ? 1 : 0;
  }
  eq(o: Dec): boolean {
    return this.cmp(o) === 0;
  }
  isZero(): boolean {
    return this.n === 0n;
  }
  sign(): number {
    return this.n < 0n ? -1 : this.n > 0n ? 1 : 0;
  }

  /** Round half away from zero to dp decimal places (the usual commercial rounding). */
  round(dp: number): Dec {
    if (this.s <= dp) return new Dec(this.n * 10n ** BigInt(dp - this.s), dp);
    const div = 10n ** BigInt(this.s - dp);
    const neg = this.n < 0n;
    const abs = neg ? -this.n : this.n;
    let q = abs / div;
    if ((abs % div) * 2n >= div) q += 1n;
    return new Dec(neg ? -q : q, dp);
  }

  /** Exact text, trailing fractional zeros removed. */
  toString(): string {
    const neg = this.n < 0n;
    const digits = (neg ? -this.n : this.n).toString().padStart(this.s + 1, "0");
    const int = digits.slice(0, digits.length - this.s);
    const frac = digits.slice(digits.length - this.s).replace(/0+$/, "");
    return (neg ? "-" : "") + int + (frac ? "." + frac : "");
  }

  /** Fixed decimals; rounds only when the value has more places than dp. */
  toFixed(dp: number): string {
    const r = this.round(dp);
    const neg = r.n < 0n;
    const digits = (neg ? -r.n : r.n).toString().padStart(dp + 1, "0");
    const int = digits.slice(0, digits.length - dp);
    const frac = digits.slice(digits.length - dp);
    return (neg ? "-" : "") + int + (dp ? "." + frac : "");
  }

  toNumber(): number {
    return Number(this.toString());
  }
}

function numberText(v: number, field: string): string {
  if (!Number.isFinite(v)) throw new HttpError(422, "unreadable_number", { field });
  const t = String(v);
  if (/e/i.test(t)) throw new HttpError(422, "unreadable_number", { field, value: t, hint: "send the value as a decimal string" });
  return t;
}

/** Minor units per ISO 4217 for the codes where it is not 2. */
const MINOR: Record<string, number> = {
  JPY: 0, KRW: 0, VND: 0, CLP: 0, ISK: 0, UGX: 0, XOF: 0, XAF: 0, PYG: 0, RWF: 0,
  BHD: 3, KWD: 3, OMR: 3, JOD: 3, TND: 3, LYD: 3, IQD: 3,
};
export const minorUnits = (currency: string | undefined): number => (currency ? (MINOR[currency] ?? 2) : 2);
