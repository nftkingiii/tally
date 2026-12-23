// Used when the documents in a request cannot be read strictly. It always returns a verdict: it gathers the figures
// written in every field, pairs them by the words around them, states each assumption it made, and never reports
// "reconciled" unless the figures it compared are equal. Missing documents are reported as exceptions.
import { Dec, minorUnits } from "./decimal.ts";
import type { Exception, Result } from "./match.ts";
import { CODES, SYMBOL_CODE } from "./parse.ts";

type Role = "inv" | "po" | "led" | "rec";
const ROLE_NAME: Record<Role, string> = { inv: "invoice", po: "purchase order", led: "ledger", rec: "goods receipt" };
const FIELD_ROLE: Record<string, Role> = { invoice: "inv", ledger: "led", purchase_order: "po", goods_receipt: "rec", question: "inv" };

export interface BestResult extends Result {
  assumptions: string[];
  best_effort: true;
  confidence_hint: number;
}

interface Num {
  value: Dec;
  code?: string;
  symbol?: string;
  kind: "total" | "unit" | "qty" | "tax" | "weak";
  labelled: boolean;
}

const CODE_ALT = [...CODES].join("|");
const MNY = new RegExp(
  String.raw`(?:([$€£₦¥₹])\s?|\b(${CODE_ALT})\s?)?(?<![\w\-/.])((?:\d{1,2}(?:,\d{2})+,\d{3}|\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?)(?![\-/]\d|%|\d|\.\d)(?:\s?(${CODE_ALT})\b)?`,
  "g",
);
const KW =
  /\b(?:(invoice[ds]?|inv(?=[-#/\s:]|$)|bill(?:s|ed)?|charge[ds])|(purchase order|po(?=[-#/\s:]|$)|ordered|order|approved|agreed|contract|quoted?)|(general ledger|ledger|books|accounts payable|payable|posted|recorded|booked|GL|paid|pays|payment(?!\s+terms)|remittance|bank statement|statement shows)|(goods receipt|grn|received|delivered|delivery|receipt))\b/gi;
const REFS = /\b(?:INV|PO|GRN|BILL|GR|DN|ACC|GL)[-#/]?[A-Z]*[-#/]?\d[\w\-/]*|#\s*[\w\-/]+|\b\d{4}-\d{2}-\d{2}\b|\b\d{1,2}\s+(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*(?:\s+\d{4})?|\b(?:account|acct|a\/c)\s*(?:no\.?|number)?\s*\d+|\bnet\s?\d{2}\b(?![.,]\d)|\b\d+\s*days?\b/gi;
/** A document number written without a prefix ("invoice 4471 dated", "PO 993 authorised") is not an amount. */
const DOC_NO = /\b(invoice|inv|bill|po|purchase order|order|grn)(\s+(?:no\.?\s*|number\s*)?)(\d{2,})(?=\s+(?:dated|from|is|was|for|of|authori[sz]ed|approved|shows?)\b|\s*[,:])/gi;
const UNITS = /^\s*(?:units?|items?|pieces|pcs|widgets|boxes|cases|hours|licen[cs]es|seats|kg|tonnes?|[a-z]+s\s+(?:at|@))\b/i;

function numbers(text: string): Num[] {
  const out: Num[] = [];
  for (const m of text.matchAll(MNY)) {
    const [whole, sym, pre, raw, post] = m;
    const code = pre ?? post;
    const marked = Boolean(sym || code) || raw!.includes(",") || raw!.includes(".");
    if (raw!.replace(/\D/g, "").length > 15) continue;
    const before = text.slice(Math.max(0, m.index! - 24), m.index!);
    const after = text.slice(m.index! + whole.length);
    const value = Dec.parse(raw!);
    const labelled = /(?:total|amount|amount due|due|balance|gross|net|sum|value|for|of|shows|showing|is|was|=|:|paid|posted|recorded|ledger|payment|approved|billed|bills|invoice)\s*$/i.test(before);
    let kind: Num["kind"] = "total";
    if (/(?:vat|tax|gst)\s*(?:of|amount|:|=)?\s*$/i.test(before)) kind = "tax";
    else if (!sym && !code && (UNITS.test(after) || /^\s*(?:x\b|×|@|at\s+(?:[$€£₦¥₹]|\d))/i.test(after))) kind = "qty";
    else if (/(?:@|\bat|\bx|×|unit price(?: of)?|price of)\s*$/i.test(before) || /^\s*(?:each\b|per\b|a unit\b|\/\s*unit)/i.test(after)) kind = "unit";
    else if (!marked && !labelled) kind = "weak";
    if (kind === "weak" && /^(?:19|20)\d\d$/.test(raw!)) continue;
    out.push({ value, code, symbol: sym, kind, labelled });
  }
  return out;
}

interface Figure {
  net?: boolean;
  nums: Num[];
  ref?: string;
  mentioned: boolean;
}

function gather(fields: Record<string, string>): Record<Role, Figure> {
  const figs = Object.fromEntries((["inv", "po", "led", "rec"] as Role[]).map((r) => [r, { nums: [] as Num[], mentioned: false }])) as unknown as Record<Role, Figure>;
  const seen = new Set<string>();
  for (const [name, raw] of Object.entries(fields)) {
    const text = raw
      .replace(/\s+/g, " ")
      .trim()
      .replace(DOC_NO, (_, word: string, gap: string, no: string) => {
        if (/^(?:invoice|inv|bill)$/i.test(word)) figs.inv.ref ??= no;
        return word + gap + " ".repeat(no.length);
      });
    if (!text || seen.has(text.toLowerCase())) continue;
    seen.add(text.toLowerCase());
    const hits = [...text.matchAll(KW)].map((m) => ({ at: m.index!, role: (m[1] ? "inv" : m[2] ? "po" : m[3] ? "led" : "rec") as Role }));
    // text before the first role word belongs to the field's own document
    const parts: { role: Role; text: string }[] = [];
    const base = FIELD_ROLE[name] ?? "inv";
    const push = (role: Role, piece: string) => {
      const last = parts[parts.length - 1];
      if (last && last.role === role) last.text += " " + piece;
      else parts.push({ role, text: piece });
    };
    // inside a dedicated field ("ledger", "purchase_order") every figure belongs to that document
    if (name === "purchase_order" || name === "goods_receipt" || name === "ledger") push(base, text);
    else {
      if (!hits.length || hits[0]!.at > 0) push(base, text.slice(0, hits[0]?.at ?? text.length));
      hits.forEach((h, i) => push(h.role, text.slice(h.at, hits[i + 1]?.at ?? text.length)));
    }
    const read = parts.map((p) => {
      const ref = /\b(?:INV|PO|GRN|BILL)[-#/]?[A-Z]*[-#/]?\d[\w\-/]*/i.exec(p.text)?.[0];
      if (ref && (p.role !== "led" || /^inv/i.test(ref))) figs[p.role === "led" ? "inv" : p.role].ref ??= ref;
      figs[p.role].mentioned = true;
      if (/\b(?:net|excl\w*|before\s+(?:vat|tax|gst)|ex[- ](?:vat|tax|gst))\b/i.test(p.text)) figs[p.role].net = true;
      return { role: p.role, nums: numbers(p.text.replace(REFS, (m) => " ".repeat(m.length))) };
    });
    // "5,000 does not match the 4,850 in the ledger": a role word with no figure takes the last one before it
    for (let i = 1; i < read.length; i++) {
      const prev = read[i - 1]!;
      if (!read[i]!.nums.length && prev.nums.filter((n) => n.kind === "total").length >= 2) {
        const at = prev.nums.map((n) => n.kind).lastIndexOf("total");
        read[i]!.nums.push(...prev.nums.splice(at, 1));
      }
    }
    for (const r of read) figs[r.role].nums.push(...r.nums);
  }
  return figs;
}

interface Picked {
  total?: Dec;
  qty?: Dec;
  unit?: Dec;
  code?: string;
  symbol?: string;
  computed?: boolean;
}

function pick(role: Role, f: Figure, assumptions: string[]): Picked {
  const p: Picked = {};
  p.qty = f.nums.find((n) => n.kind === "qty")?.value;
  p.unit = f.nums.find((n) => n.kind === "unit")?.value;
  p.code = f.nums.find((n) => n.code)?.code;
  p.symbol = f.nums.find((n) => n.symbol)?.symbol;
  if (p.symbol && !p.code) p.code = SYMBOL_CODE[p.symbol];
  let totals = f.nums.filter((n) => n.kind === "total");
  if (!totals.length && !(p.qty && p.unit) && role !== "rec") totals = f.nums.filter((n) => n.kind === "weak" && n.value.cmp(Dec.parse("10")) >= 0);
  if (totals.length) {
    const best = [...totals].sort((a, b) => Number(b.labelled) - Number(a.labelled) || b.value.cmp(a.value))[0]!;
    p.total = best.value;
    if (new Set(totals.map((n) => n.value.toString())).size > 1) assumptions.push(`Several amounts appear for the ${ROLE_NAME[role]} (${totals.map((n) => n.value.toString()).join(", ")}); ${best.value} was taken as its total.`);
  } else if (role !== "rec" && p.unit) {
    if (p.qty) {
      p.total = p.qty.mul(p.unit);
      p.computed = true;
      assumptions.push(`The ${ROLE_NAME[role]} total was computed as ${p.qty} × ${p.unit} = ${p.total}.`);
    } else p.total = p.unit;
  }
  return p;
}

export function bestEffort(fields: Record<string, string>): BestResult {
  const figs = gather(fields);
  const assumptions: string[] = [];
  const picked = { inv: pick("inv", figs.inv, assumptions), po: pick("po", figs.po, assumptions), led: pick("led", figs.led, assumptions), rec: pick("rec", figs.rec, assumptions) };
  const { inv, po, led, rec } = picked;
  const everything = Object.values(fields).join(" ");
  const worked: string[] = [];
  const rate0 = /(\d+(?:\.\d+)?)\s*%\s*(?:vat|tax|gst)/i.exec(everything)?.[1] ?? /(?:vat|tax|gst)\s*(?:@|at|of)?\s*(\d+(?:\.\d+)?)\s*%/i.exec(everything)?.[1];
  if (inv.computed && inv.total && rate0 && inv.qty && inv.unit) {
    const dp0 = minorUnits(inv.code);
    const sub = inv.total;
    const tax = sub.pct(Dec.parse(rate0)).round(dp0);
    inv.total = sub.add(tax).round(dp0);
    worked.push(`Subtotal ${inv.qty} × ${inv.unit} = ${sub.toFixed(dp0)}; tax ${rate0}% = ${tax.toFixed(dp0)}; invoice total ${inv.total.toFixed(dp0)}.`);
  }
  const rate = /(\d+(?:\.\d+)?)\s*%\s*(?:vat|tax|gst)/i.exec(everything)?.[1] ?? /(?:vat|tax|gst)\s*(?:@|at|of)?\s*(\d+(?:\.\d+)?)\s*%/i.exec(everything)?.[1];

  if (!inv.total) {
    const donor = (["led", "po"] as Role[]).find((r) => figs[r].nums.filter((n) => n.kind === "total").length >= 2);
    if (donor) {
      const d = picked[donor as "led" | "po"];
      const other = figs[donor].nums.filter((n) => n.kind === "total" && !n.value.eq(d.total!))[0];
      if (other) {
        inv.total = other.value;
        assumptions.push(`No amount was tied to the invoice, so ${other.value} was read as the invoice figure.`);
      }
    }
  }

  const ex: Exception[] = [];
  const codes = [...new Set([inv.code, po.code, led.code].filter((c): c is string => Boolean(c)))];
  const currency = inv.code ?? codes[0];
  const dp = minorUnits(currency);
  const fmt = (d: Dec) => d.toFixed(Math.max(dp, Math.min(d.s, 6)));
  const amt = (d: Dec) => `${currency ? currency + " " : ""}${fmt(d)}`;
  const add = (e: Exception) => ex.push(e);
  if (codes.length > 1) {
    add({ code: "CURRENCY_MISMATCH", document: "invoice", expected: codes[1], found: codes[0], message: `The documents are in different currencies (${codes.join(", ")}); no exchange rate is applied.` });
  }

  if (!inv.total) add({ code: "MISSING_DOCUMENT", document: "invoice", message: "No invoice amount is written in the request." });
  const counters = (["led", "po"] as const).filter((r) => picked[r].total);
  if (!counters.length) add({ code: "MISSING_DOCUMENT", document: "ledger", message: "No ledger entry or purchase order amount is written in the request, so there is nothing to reconcile the invoice against." });

  let expected: Dec | undefined;
  let discrepancy: Dec | undefined;
  if (inv.total && codes.length <= 1) {
    for (const r of counters) {
      let other = picked[r].total!;
      if (rate && figs[r].net && !other.eq(inv.total)) {
        const grossed = other.add(other.pct(Dec.parse(rate))).round(dp);
        if (grossed.eq(inv.total)) {
          assumptions.push(`The ${ROLE_NAME[r]} amount ${other} was read as net of the ${rate}% VAT; with it, it equals the invoice total.`);
          other = grossed;
        }
      }
      expected ??= other;
      const diff = inv.total.sub(other);
      if (!diff.isZero()) {
        add({
          code: r === "led" ? "LEDGER_AMOUNT_MISMATCH" : "PO_AMOUNT_MISMATCH",
          document: ROLE_NAME[r],
          expected: fmt(inv.total),
          found: fmt(other),
          difference: fmt(diff),
          message: `The invoice is ${amt(inv.total)} but the ${ROLE_NAME[r]} shows ${amt(other)}, a difference of ${amt(diff.abs())}.`,
        });
        if (!discrepancy || discrepancy.isZero()) discrepancy = diff;
      } else discrepancy ??= diff;
    }
  }
  if (inv.unit && po.unit && !inv.unit.eq(po.unit)) {
    add({ code: "PRICE_MISMATCH", document: "invoice", expected: fmt(po.unit), found: fmt(inv.unit), difference: fmt(inv.unit.sub(po.unit)), message: `The invoice unit price is ${amt(inv.unit)}; the purchase order agreed ${amt(po.unit)}.` });
  }
  const limit = rec.qty ?? po.qty;
  if (inv.qty && limit && inv.qty.cmp(limit) > 0) {
    add({ code: rec.qty ? "QTY_NOT_RECEIVED" : "QTY_OVER_ORDERED", document: "invoice", expected: limit.toString(), found: inv.qty.toString(), difference: inv.qty.sub(limit).toString(), message: `The invoice bills ${inv.qty} units but ${limit} were ${rec.qty ? "received" : "ordered"}.` });
  }

  const reconciled = ex.length === 0 && Boolean(inv.total) && counters.length > 0;
  // with nothing to compare, the whole invoice amount is what remains unreconciled
  if (discrepancy === undefined && codes.length <= 1) discrepancy = inv.total ?? Dec.ZERO;
  const name = figs.inv.ref ? `Invoice ${figs.inv.ref}` : "The invoice";
  const dir = /ledger\s+minus\s+invoice/i.test(everything) ? "ledger-invoice" : /invoice\s+minus\s+ledger/i.test(everything) ? "invoice-ledger" : "";
  if (dir === "ledger-invoice" && discrepancy && counters[0] === "led") {
    discrepancy = discrepancy.neg();
    worked.push("Discrepancy is ledger minus invoice, as the request specifies.");
  } else if (dir === "invoice-ledger") worked.push("Discrepancy is invoice minus ledger, as the request specifies.");
  const explanation = (worked.length ? worked.join(" ") + " " : "") + (reconciled ? `${name} (${amt(inv.total!)}) agrees with the ${counters.map((r) => ROLE_NAME[r]).join(" and ")}.` : `${name} does not reconcile. ${ex.map((e) => e.message).join(" ")}`) + (assumptions.length ? ` Assumptions: ${assumptions.join(" ")}` : "");
  return {
    reconciled,
    discrepancy: discrepancy ? Number(discrepancy.toFixed(Math.max(dp, Math.min(discrepancy.s, 6)))) : null,
    explanation,
    currency: currency ?? null,
    invoice_ref: figs.inv.ref ?? null,
    match_type: counters.length ? `best-effort comparison (invoice and ${counters.map((r) => ROLE_NAME[r]).join(" and ")})` : "best-effort reading (nothing to compare against)",
    invoice_total: inv.total ? fmt(inv.total) : null,
    expected_total: expected ? fmt(expected) : null,
    exception_count: ex.length,
    exceptions: ex,
    notes: [...assumptions],
    documents: { purchase_order: po.total ? (figs.po.ref ?? "(stated)") : null, receipts: rec.qty ? [figs.rec.ref ?? "(stated)"] : [], invoice: figs.inv.ref ?? null, ledger_entries: led.total ? 1 : 0 },
    input_form: "free-text",
    line_level: false,
    assumptions,
    best_effort: true,
    confidence_hint: !inv.total || !counters.length ? 0.3 : assumptions.length ? 0.55 : 0.7,
  };
}
