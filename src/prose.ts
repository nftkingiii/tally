// Turns a free-form question ("Invoice INV-1001 for $5,000.00 against ledger entry showing $4,850.00") into the
// tagged text the matcher reads. Only figures written in the sentence are carried over. The one derivation is a
// VAT gross-up, and only when the sentence itself states the rate: net × (1 + rate), exact, rounded to the minor unit.
// Anything that cannot be read with certainty is refused (422), never guessed.
import { HttpError } from "./core.ts";
import { Dec, minorUnits } from "./decimal.ts";
import { CODES, SYMBOL_CODE } from "./parse.ts";

type Role = "inv" | "led" | "po" | "rec";
interface Seg {
  role: Role;
  text: string;
}
interface Amt {
  num: string;
  marker: string;
  at: number;
  end: number;
  labelled: boolean;
  tax: boolean;
}
interface PLine {
  name: string;
  qty: string;
  price?: string;
}
interface Fig {
  role: Role;
  ref?: string;
  lines: PLine[];
  amount?: Amt;
  basis?: "gross" | "net";
  rate?: string;
  currency?: string;
}

const CODE_ALT = [...CODES].join("|");
const MNY = new RegExp(
  String.raw`(?:([$€£₦¥₹])\s?|\b(${CODE_ALT})\s)?(?<![\w\-/.])((?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?)(?![\w\-/%]|\.\d)(?:\s?\b(${CODE_ALT})\b)?`,
  "g",
);
const KW =
  /\b(?:(invoice|inv(?=[-#/\s:]|$)|bill)|(general ledger|ledger|books|accounts payable|payable|posted|recorded|booked|GL)|(purchase order|po(?=[-#/\s:]|$)|ordered|order|approved)|(goods receipt|grn|received|delivered|delivery note|receipt))\b/gi;
const LABEL = /(?:ledger|books|posted|recorded|booked|payable|approved|ordered|total|for|of|amount|amounts|showing|shows|show|at|is|=|:|worth|value|balance|due|net|gross)\s*$/i;
const NEXT_OK = /^\s*(?:$|[.,;)\]]|net\b|gross\b|incl|excl|plus|before|after|vat\b|tax\b|gst\b|only\b|total\b|against\b|and\b|vs\b|versus\b|but\b|while\b|whereas\b|incl)/i;
const NAME = String.raw`[A-Za-z][\w\-]*(?: (?!and\b|of\b|on\b|at\b|for\b|each\b|received\b|delivered\b|invoice\b|against\b)[A-Za-z][\w\-]*){0,2}`;

const mask = (s: string, a: number, b: number) => s.slice(0, a) + " ".repeat(b - a) + s.slice(b);

function segments(text: string): Seg[] {
  const hits = [...text.matchAll(KW)].map((m) => ({
    at: m.index!,
    role: (m[1] ? "inv" : m[2] ? "led" : m[3] ? "po" : "rec") as Role,
  }));
  const out: Seg[] = [];
  hits.forEach((h, i) => {
    const prev = out[out.length - 1];
    const end = hits[i + 1]?.at ?? text.length;
    const piece = text.slice(h.at, end);
    if (prev && prev.role === h.role) {
      prev.text += " " + piece;
    } else out.push({ role: h.role, text: piece });
  });
  return out;
}

function amounts(seg: string): Amt[] {
  const out: Amt[] = [];
  for (const m of seg.matchAll(MNY)) {
    const [, sym, pre, num, post] = m;
    const marked = Boolean(sym || pre || post) || num!.includes(",") || num!.includes(".");
    const before = seg.slice(Math.max(0, m.index! - 22), m.index!);
    const end = m.index! + m[0].length;
    const labelled = LABEL.test(before);
    const tax = /(?:vat|tax|gst)\s*(?:of|amount|:|=|at)?\s*$/i.test(before);
    if (!marked && !(labelled && NEXT_OK.test(seg.slice(end)))) continue;
    const code = pre ?? post;
    const marker = code ? `${code} ` : (sym ?? "");
    out.push({ num: num!.replace(/,/g, ""), marker, at: m.index!, end, labelled: labelled || Boolean(sym || pre), tax });
  }
  return out;
}

function refOf(seg: string, role: Role): string | undefined {
  const code = /\b((?:INV|PO|GRN|BILL|GR|DN)[-#/]?[\w\-/]*\d[\w\-/]*)/i.exec(seg);
  if (code) return code[1];
  const hash = /#\s*([A-Za-z0-9][\w\-/]*)/.exec(seg);
  if (hash) return hash[1];
  const no = /\b(?:no\.?|number|ref(?:erence)?)\s*[:.]?\s*([\w\-/]*\d[\w\-/]*)/i.exec(seg);
  if (no) return no[1];
  const after = /^[A-Za-z ]+?\s+([A-Za-z0-9]+-[\w\-/]*\d[\w\-/]*)\b/.exec(seg);
  return role === "led" ? undefined : after?.[1];
}

function figure(seg: Seg): Fig {
  let t = seg.text;
  const f: Fig = { role: seg.role, lines: [] };
  f.ref = refOf(t, seg.role);
  if (f.ref) t = t.replace(f.ref, " ".repeat(f.ref.length));
  // priced lines: "10 widgets at 5.00"
  if (seg.role === "inv" || seg.role === "po") {
    const rx = new RegExp(String.raw`(\d+(?:\.\d+)?)\s*(?:x\s*)?(${NAME})\s+(?:at|@|each at|@ each)\s*(?:([$€£₦¥₹])\s?|(${CODE_ALT})\s)?((?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?)(?:\s?(${CODE_ALT})\b)?`, "g");
    for (const m of [...t.matchAll(rx)].reverse()) {
      const marker = m[4] ?? m[6] ? `${m[4] ?? m[6]} ` : (m[3] ?? "");
      f.lines.unshift({ name: m[2]!.trim(), qty: m[1]!, price: marker + m[5]!.replace(/,/g, "") });
      t = mask(t, m.index!, m.index! + m[0].length);
    }
  } else if (seg.role === "rec") {
    const rx = new RegExp(String.raw`(\d+(?:\.\d+)?)\s*(?:x\s*)?(${NAME})`, "g");
    for (const m of [...t.matchAll(rx)].reverse()) {
      if (/^(?:vat|tax|gst|usd|eur|gbp|ngn)$/i.test(m[2]!)) continue;
      f.lines.unshift({ name: m[2]!.trim(), qty: m[1]! });
      t = mask(t, m.index!, m.index! + m[0].length);
    }
  }
  const rate = /(\d+(?:\.\d+)?)\s*%\s*(?:vat|tax|gst|sales tax)/i.exec(t) ?? /(?:vat|tax|gst)\s*(?:@|at|of)?\s*(\d+(?:\.\d+)?)\s*%/i.exec(t);
  if (rate) {
    f.rate = rate[1];
    t = mask(t, rate.index, rate.index + rate[0].length);
  }
  const incl = /\b(?:incl\.?|including|inclusive|inc\.?|gross|with (?:vat|tax|gst))\b/i.test(t);
  const excl = /\b(?:excl\.?|excluding|exclusive|plus|net|before (?:vat|tax|gst)|ex[- ]?(?:vat|tax|gst)|\+\s*(?:vat|tax|gst))\b/i.test(t);
  if (incl !== excl) f.basis = incl ? "gross" : "net";
  const found = amounts(t);
  const main = found.filter((a) => !a.tax);
  if (main.length > 1 && /\d\s+(?:or|and\/or|maybe|approximately|about)\s+(?:[$€£₦¥₹]|[A-Z]{3}\s)?\d/.test(t)) {
    throw new HttpError(422, "ambiguous_amounts", { role: seg.role, amounts: main.length, hint: "the sentence gives alternative amounts; state one total" });
  }
  if (main.length) {
    const total = main.filter((a) => /(?:total|amount due|grand|gross|balance due)\s*(?:of|is|:|=)?\s*$/i.test(t.slice(Math.max(0, a.at - 22), a.at)));
    const pick = main.length === 1 ? main : total.length === 1 ? total : main.filter((a) => a.labelled).length === 1 ? main.filter((a) => a.labelled) : [];
    if (pick.length !== 1) {
      if (!(f.lines.length && main.length === 0)) throw new HttpError(422, "ambiguous_amounts", { role: seg.role, amounts: main.length, hint: "label the total, for example 'total 110.00', or send the documents as a table" });
    } else f.amount = pick[0];
  }
  f.currency = found.map((a) => a.marker).find(Boolean);
  return f;
}

export interface Prose {
  invoice: string;
  ledger: string;
  notes: string[];
}

const TAGGED = /^\s*(?:purchase order|po|grn|goods receipt|invoice|inv|ledger|delivery note)[\w\-# .]*:/im;

export function looksStructured(text: string): boolean {
  if (/^\s*[{[]/.test(text)) return true;
  const tagged = text.split(/\r?\n/).filter((l) => TAGGED.test(l)).length;
  return tagged >= 2 || (tagged === 1 && /[|@]/.test(text));
}

export function proseToDocuments(raw: string, hint: { invoiceRef?: string } = {}): Prose {
  const text = raw.replace(/\s+/g, " ").trim();
  const notes: string[] = [];
  let segs = segments(text);
  if (!segs.some((s) => s.role !== "inv")) {
    // "5,000.00 against 4,850.00": a bare pair joined by against / vs / versus
    const pair = new RegExp(String.raw`^(.*?)\b(?:against|vs\.?|versus|compared (?:to|with))\b(.*)$`, "i").exec(text);
    const a = pair && amounts(pair[1]!.replace(/\b(?:INV|PO|GRN|BILL)[-#/]?[\w\-/]*\d[\w\-/]*/gi, (m) => " ".repeat(m.length)));
    const b = pair && amounts(pair[2]!);
    if (pair && a!.length === 1 && b!.length === 1) {
      segs = [
        { role: "inv", text: (/\binv|invoice|bill/i.test(pair[1]!) ? "" : "invoice ") + pair[1] },
        { role: "led", text: "ledger " + pair[2] },
      ];
      notes.push("The request names no ledger or order, so the amount before 'against' was read as the invoice and the one after it as the ledger.");
    }
  }
  const figs = segs.map(figure);
  const inv = figs.filter((f) => f.role === "inv");
  const others = figs.filter((f) => f.role !== "inv");
  const missing = (what: string) => new HttpError(422, "incomplete_input", { message: `Refused: ${what}. Nothing was compared.`, missing: [what] });
  if (!inv.length || inv.every((f) => !f.amount && !f.lines.length)) throw missing("invoice amount or invoice lines");
  const counter = others.filter((f) => f.amount || f.lines.length);
  if (!counter.length) throw missing("purchase order, goods receipt or ledger figure to reconcile against");

  const i = inv[0]!;
  if (hint.invoiceRef && !i.ref) i.ref = hint.invoiceRef;
  const cur = (f: Fig) => f.currency ?? "";
  const dp = minorUnits(/^[A-Z]{3}/.exec(inv.map(cur).find(Boolean) ?? "")?.[0]);
  const rate = [i, ...counter].map((f) => f.rate).find(Boolean);
  const gross = (net: string, r: string, marker: string): string => {
    const n = Dec.parse(net);
    return marker + n.add(n.pct(Dec.parse(r))).round(dp).toFixed(dp);
  };
  const amt = (f: Fig) => f.amount!.marker + f.amount!.num;
  const plain = (a: Amt) => a.marker + a.num;

  const out: string[] = [];
  const ledger: string[] = [];
  const header = (name: string, f: Fig) => `${name}${f.ref ? " " + f.ref : ""}:`;

  // invoice
  const wantsGross = counter.some((c) => c.amount && c.basis === "gross");
  for (const f of inv) {
    out.push(header("Invoice", f));
    f.lines.forEach((l) => out.push(`${l.name} ${l.qty} @ ${l.price}`));
    if (f.amount) {
      if (f.basis === "net" && f.rate && (wantsGross || counter.some((c) => c.basis !== "net"))) {
        out.push(`subtotal ${plain(f.amount)}`, `tax ${f.rate}%`);
        notes.push(`The invoice is stated net of ${f.rate}% VAT; the gross total was computed from the stated rate.`);
      } else out.push(`total ${plain(f.amount)}`);
    }
    if (f.rate && !f.amount && f.lines.length) out.push(`tax ${f.rate}%`);
  }
  // counterparts
  const hasPoLines = counter.some((c) => c.role === "po" && c.lines.length);
  for (const c of counter) {
    let figure = c.amount ? plain(c.amount) : undefined;
    if (c.amount && c.basis === "net" && i.basis === "gross") {
      const r = c.rate ?? i.rate ?? rate;
      if (!r) throw missing("VAT rate (the invoice total includes VAT but the other figure is net and no rate is given)");
      figure = gross(c.amount.num, r, c.amount.marker);
      notes.push(`The ${c.role === "po" ? "purchase order" : "ledger"} amount ${plain(c.amount)} is stated net; with the stated ${r}% VAT it is ${figure} gross, which is what was compared with the invoice total.`);
    } else if (c.amount && c.basis === "gross" && i.basis === "net" && !i.rate && !c.rate) {
      throw missing("VAT rate (the invoice is net but the other figure includes VAT and no rate is given)");
    } else if (c.amount && i.basis && c.basis && i.basis !== c.basis) {
      /* handled above */
    } else if (c.amount && (i.basis === "gross") !== (c.basis === "gross") && (i.basis ?? c.basis)) {
      notes.push(`The ${c.role === "po" ? "purchase order" : "ledger"} amount does not say whether it includes VAT; it was compared as written.`);
    }
    if (c.role === "led") {
      if (!c.amount) continue;
      ledger.push(`${c.ref ? c.ref + " posted " : "amount "}${figure}`);
    } else {
      out.push(header(c.role === "po" ? "Purchase order" : "Goods receipt", c));
      c.lines.forEach((l) => out.push(l.price ? `${l.name} ${l.qty} @ ${l.price}` : `${l.name} ${l.qty}`));
      if (c.amount) out.push(`total ${figure}`);
      if (c.role === "po" && c.rate && c.lines.length) out.push(`tax ${c.rate}%`);
    }
  }
  if (!hasPoLines && inv.some((f) => f.lines.length) && counter.some((c) => c.role === "po" && c.amount)) {
    throw missing("purchase order lines (the invoice lists lines but the order gives only a total)");
  }
  return { invoice: out.join("\n"), ledger: ledger.length ? "Ledger: " + ledger.join(" | ") : "", notes };
}
