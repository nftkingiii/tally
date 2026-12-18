// Reads the documents supplied with a request into a Bundle. Nothing is looked up and nothing is filled in:
// every amount, quantity, rate and currency in the Bundle was written in the request. A segment that cannot be
// read is refused (422) rather than skipped, so a value can never be silently dropped from the match.
import { HttpError } from "./core.ts";
import { Dec } from "./decimal.ts";

export type Kind = "po" | "receipt" | "invoice";

export interface Line {
  no: number;
  label: string;
  sku?: string;
  desc: string;
  qty: Dec;
  price?: Dec;
  discPct?: Dec;
  discAmt?: Dec;
  total?: Dec;
}

export interface Doc {
  kind: Kind;
  ref?: string;
  poRef?: string;
  codes: Set<string>;
  symbols: Set<string>;
  lines: Line[];
  subtotal?: Dec;
  taxRate?: Dec;
  tax?: Dec;
  discPct?: Dec;
  discAmt?: Dec;
  charges: { label: string; amount: Dec }[];
  total?: Dec;
  source: "text" | "json" | "free-text";
}

export interface Entry {
  no: number;
  ref?: string;
  amount?: Dec;
  codes: Set<string>;
  symbols: Set<string>;
  status?: string;
}

export interface Bundle {
  invoices: Doc[];
  pos: Doc[];
  receipts: Doc[];
  entries: Entry[];
  notes: string[];
  freeText: boolean;
}

// ---------- shared lexical pieces ----------

export const CODES = new Set(
  "USD EUR GBP NGN JPY CNY CAD AUD NZD CHF SEK NOK DKK PLN CZK HUF INR ZAR KES GHS EGP MAD SGD HKD KRW TWD THB MYR IDR PHP VND AED SAR QAR KWD BHD OMR JOD ILS TRY BRL MXN ARS CLP COP PEN UYU RUB UAH XOF XAF".split(
    " ",
  ),
);
export const SYMBOL_CODE: Record<string, string> = { "€": "EUR", "£": "GBP", "₦": "NGN", "₹": "INR" };
export const NUM = String.raw`(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?|\.\d+`;
const SYM = String.raw`[$€£₦¥₹]`;
const CODE = `(?-i:${[...CODES].join("|")})`;
/** money: optional symbol or code before, number, optional code after. */
const MONEY = String.raw`(?:(${SYM})\s?|(${CODE})\s)?(-?(?:${NUM}))(?:\s?(${CODE})\b)?`;

interface Money {
  value: Dec;
  codes: string[];
  symbols: string[];
}

function money(groups: (string | undefined)[], field: string): Money {
  const [sym, pre, num, post] = groups;
  const codes: string[] = [];
  const symbols: string[] = [];
  for (const c of [pre, post]) {
    if (!c) continue;
    if (!CODES.has(c)) throw new HttpError(422, "unknown_currency", { field, value: c });
    codes.push(c);
  }
  if (sym) {
    if (SYMBOL_CODE[sym]) codes.push(SYMBOL_CODE[sym]!);
    else symbols.push(sym);
  }
  return { value: Dec.parse(num!, field), codes, symbols };
}

const re = (src: string, flags = "i") => new RegExp(src, flags);

function sniffSku(label: string): { sku?: string; desc: string } {
  const words = label.replace(/^(?:sku|item|part|code)\s*[:#]?\s*/i, "").split(/\s+/);
  const first = words[0] ?? "";
  if (/^[A-Za-z0-9][\w\-./]*$/.test(first) && /\d/.test(first) && (/[A-Za-z]/.test(first) || /-/.test(first))) {
    return { sku: first.toUpperCase(), desc: words.slice(1).join(" ") };
  }
  return { desc: words.join(" ") };
}

export const normDesc = (s: string): string =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();

function makeLine(no: number, label: string, qty: Dec, extra: Partial<Line> = {}): Line {
  const clean = label.trim().replace(/\s+/g, " ");
  if (!/[A-Za-z0-9]/.test(clean)) throw new HttpError(422, "unreadable_line", { line: no });
  return { no, label: clean, ...sniffSku(clean), qty, ...extra };
}

function newDoc(kind: Kind, source: Doc["source"]): Doc {
  return { kind, codes: new Set(), symbols: new Set(), lines: [], charges: [], source };
}

function takeMoney(doc: { codes: Set<string>; symbols: Set<string> }, m: Money): Dec {
  m.codes.forEach((c) => doc.codes.add(c));
  m.symbols.forEach((s) => doc.symbols.add(s));
  return m.value;
}

// ---------- plain-text documents ----------

const HEADER_WORDS: [RegExp, Kind | "ledger"][] = [
  [/^(?:purchase\s+order|p\.?o\.?)$/i, "po"],
  [/^(?:goods\s+receipt(?:\s+note)?|grn|gr|receipt|receiving(?:\s+report)?|delivery\s+note|delivery|dn)$/i, "receipt"],
  [/^(?:invoice|inv|bill)$/i, "invoice"],
  [/^(?:ledger|gl|general\s+ledger|ap|ap\s+ledger|accounts\s+payable)$/i, "ledger"],
];

interface Header {
  kind: Kind | "ledger";
  ref?: string;
  codes: string[];
  rest: string;
}

function readHeader(seg: string): Header | null {
  const m = /^([^:]{1,80}):\s*(.*)$/.exec(seg);
  if (!m) return null;
  const words = m[1]!.trim().split(/\s+/);
  for (let take = Math.min(3, words.length); take >= 1; take--) {
    const head = words.slice(0, take).join(" ");
    let kind: Kind | "ledger" | undefined;
    let ref: string | undefined;
    for (const [rx, k] of HEADER_WORDS) if (rx.test(head)) kind = k;
    if (!kind && take === 1) {
      // "PO-77:", "INV-1001:", "GRN#5:"
      const word = /^([A-Za-z.]+)[-#/]?(\d[\w\-/]*)$/.exec(head);
      if (word) for (const [rx, k] of HEADER_WORDS) if (rx.test(word[1]!)) ((kind = k), (ref = head));
    }
    if (!kind) continue;
    const codes: string[] = [];
    const refs: string[] = ref ? [ref] : [];
    for (const w of words.slice(take)) {
      if (CODES.has(w)) codes.push(w);
      else if (/^(?:no\.?|number|#|ref)$/i.test(w)) continue;
      else refs.push(w.replace(/^#/, ""));
    }
    return { kind, ref: refs.length ? refs.join(" ") : undefined, codes, rest: m[2]!.trim() };
  }
  return null;
}

const LINE_NO = /^(?:line\s*|ln\s*|#)?(\d{1,4})\s*[:.)]\s+/i;

function lineNo(seg: string, next: number): { no: number; body: string } {
  const m = LINE_NO.exec(seg);
  return m ? { no: Number(m[1]), body: seg.slice(m[0].length) } : { no: next, body: seg };
}

/** "A100 Widget 10 @ 5.00 less 10% = 45.00" and the other priced-line shapes. */
function readPriced(seg: string, doc: Doc, next: number): Line | null {
  let { no, body } = lineNo(seg, next);
  const extra: Partial<Line> = {};
  let m = re(String.raw`\s*=\s*${MONEY}\s*$`).exec(body);
  if (m) {
    extra.total = takeMoney(doc, money(m.slice(1), `line ${no} total`));
    body = body.slice(0, m.index);
  }
  m = re(String.raw`\s*,?\s*(?:less|disc(?:ount)?|-)\s*(${NUM})\s*%\s*(?:disc(?:ount)?|off)?\s*$`).exec(body);
  if (m) {
    extra.discPct = Dec.parse(m[1]!, `line ${no} discount`);
    body = body.slice(0, m.index);
  } else {
    m = re(String.raw`\s*,?\s*(?:less|disc(?:ount)?)\s*${MONEY}\s*$`).exec(body);
    if (m) {
      extra.discAmt = takeMoney(doc, money(m.slice(1), `line ${no} discount`));
      body = body.slice(0, m.index);
    }
  }
  body = body.replace(/\s*(?:each|ea|per\s+unit|\/\s*unit|\/\s*ea)\s*$/i, "");
  const shapes: [RegExp, number, number, number][] = [
    // label qty x|@ price
    [re(String.raw`^(.+?)\s+(?:qty\s*[:=]?\s*|x\s*)?(${NUM})\s*(?:x|×|\*|@|at)\s*${MONEY}$`), 1, 2, 3],
    // qty x label @ price
    [re(String.raw`^(${NUM})\s*(?:x|×|\*)\s*(.+?)\s*(?:@|at)\s*${MONEY}$`), 2, 1, 3],
    // label qty N price P
    [re(String.raw`^(.+?)\s+qty\s*[:=]?\s*(${NUM})\s*,?\s*(?:unit\s+price|price|@)\s*[:=]?\s*${MONEY}$`), 1, 2, 3],
  ];
  for (const [rx, li, qi, pi] of shapes) {
    const s = rx.exec(body);
    if (!s) continue;
    const label = s[li]!;
    if (!/[A-Za-z]/.test(label) && !/\d/.test(label)) continue;
    const price = takeMoney(doc, money(s.slice(pi, pi + 4), `line ${no} unit price`));
    return makeLine(no, label, Dec.parse(s[qi]!, `line ${no} quantity`), { price, ...extra });
  }
  return null;
}

/** "A100 10", "A100 10 received", "10 x A100". */
function readQty(seg: string, next: number): Line | null {
  const { no, body: raw } = lineNo(seg, next);
  const body = raw.replace(/\s*(?:received|rcvd|recv|delivered|units?|pcs|pieces|ea|each)\s*$/i, "");
  let m = re(String.raw`^(.*[A-Za-z].*?)\s+(?:qty\s*[:=]?\s*|x\s*)?(${NUM})$`).exec(body);
  if (m) return makeLine(no, m[1]!, Dec.parse(m[2]!, `line ${no} quantity`));
  m = re(String.raw`^(${NUM})\s*(?:x|×)?\s+(.*[A-Za-z].*)$`).exec(body);
  if (m) return makeLine(no, m[2]!, Dec.parse(m[1]!, `line ${no} quantity`));
  return null;
}

const META =
  /^(?:supplier|vendor|seller|buyer|customer|bill\s+to|ship\s+to|date|invoice\s+date|order\s+date|receipt\s+date|issued|due(?:\s+date)?|terms|payment\s+terms|note|notes|memo|received\s+by|status)\b/i;

/** Header-level fields shared by every document. Returns true when the segment was one. */
function readField(seg: string, doc: Doc): boolean {
  let m = /^(?:currency|cur|ccy)\s*[:=]?\s*([A-Za-z]{3})$/i.exec(seg);
  if (m) {
    const c = m[1]!.toUpperCase();
    if (!CODES.has(c)) throw new HttpError(422, "unknown_currency", { value: c });
    doc.codes.add(c);
    return true;
  }
  if (CODES.has(seg)) return doc.codes.add(seg), true;
  m = re(String.raw`^(?:sub-?\s?total|net(?:\s+amount)?)\s*[:=]?\s*${MONEY}$`).exec(seg);
  if (m) return (doc.subtotal = takeMoney(doc, money(m.slice(1), "subtotal"))), true;
  m = re(String.raw`^(?:sales\s+tax|tax|vat|gst)\s*(?:@\s*|at\s+)?(?:(${NUM})\s*%)?\s*(?:[:=]\s*)?(?:${MONEY})?$`).exec(seg);
  if (m && (m[1] || m[4])) {
    if (m[1]) doc.taxRate = Dec.parse(m[1], "tax rate");
    if (m[4]) doc.tax = takeMoney(doc, money(m.slice(2), "tax"));
    return true;
  }
  m = re(String.raw`^(?:header\s+)?(?:discount|disc)\s*[:=]?\s*(?:(${NUM})\s*%|${MONEY})$`).exec(seg);
  if (m) {
    if (m[1]) doc.discPct = Dec.parse(m[1], "discount");
    else doc.discAmt = takeMoney(doc, money(m.slice(2), "discount"));
    return true;
  }
  m = re(String.raw`^(shipping|freight|delivery|handling|carriage)(?:\s+(?:charge|fee|cost))?\s*[:=]?\s*${MONEY}$`).exec(seg);
  if (m) {
    doc.charges.push({ label: m[1]!.toLowerCase(), amount: takeMoney(doc, money(m.slice(2), m[1]!)) });
    return true;
  }
  m = re(String.raw`^(?:grand\s+total|invoice\s+total|order\s+total|total\s+due|amount\s+due|balance\s+due|total(?:\s+amount)?)\s*[:=]?\s*${MONEY}$`).exec(seg);
  if (m) return (doc.total = takeMoney(doc, money(m.slice(1), "total"))), true;
  m = /^(?:po|p\.o\.|po\s+ref|po\s+number|order\s+(?:no|number|ref))\s*[:=#]?\s*([A-Za-z0-9][\w\-/]*)$/i.exec(seg);
  if (m) {
    if (doc.kind === "po") doc.ref ??= m[1];
    else doc.poRef = m[1];
    return true;
  }
  m = /^(?:ref|reference|no\.?|number|invoice\s+(?:no|number)|#)\s*[:=#]?\s*([A-Za-z0-9][\w\-/]*)$/i.exec(seg);
  if (m) return (doc.ref ??= m[1]), true;
  return META.test(seg);
}

const STATUS = String.raw`posted|paid|recorded|booked|entered`;

function readEntry(seg: string, ledger: Entry, invoiceRefs: Set<string>, no: number): Entry | null {
  let m = re(String.raw`^(?:amount|posted\s+amount|balance|total)\s*[:=]?\s*${MONEY}$`).exec(seg);
  if (m) {
    const e: Entry = { no, codes: new Set(ledger.codes), symbols: new Set(ledger.symbols) };
    e.amount = takeMoney(e, money(m.slice(1), "ledger amount"));
    return e;
  }
  m = re(
    String.raw`^(?:(${STATUS}|entry|bill)\s+)?#?([A-Za-z]{0,10}[-#/]?\d[\w\-/]*)\s*(?:(${STATUS})\b\s*)?(?:(?:at|for|=|:)\s*)?(?:${MONEY})?\s*(${STATUS})?$`,
  ).exec(seg);
  if (!m) return null;
  const ref = m[2]!;
  const status = m[1] ?? m[3] ?? m[8];
  const known = invoiceRefs.has(ref.toUpperCase()) || /^(?:inv|bill)/i.test(ref);
  if (!known && !(status && /posted|paid|recorded|booked|entered/i.test(status))) return null;
  const e: Entry = { no, ref, codes: new Set(ledger.codes), symbols: new Set(ledger.symbols), status: status?.toLowerCase() };
  if (m[6]) e.amount = takeMoney(e, money(m.slice(4, 8), `ledger entry ${no}`));
  return e;
}

interface TextResult {
  docs: Doc[];
  entries: Entry[];
  tagged: boolean;
  unreadable: string[];
}

function readText(text: string, defaultKind: Kind | "ledger", invoiceRefs: Set<string>, notes: string[]): TextResult {
  const segments = text
    .split(/\r?\n|\||;/)
    .map((s) => s.trim().replace(/^[-*•]\s+/, ""))
    .filter(Boolean);
  const docs: Doc[] = [];
  const entries: Entry[] = [];
  const unreadable: string[] = [];
  let tagged = false;
  const ledgerCtx: Entry = { no: 0, codes: new Set(), symbols: new Set() };
  let section: Kind | "ledger" = defaultKind;
  let doc: Doc | null = null;
  const lineCount = new Map<Doc, number>();
  let notedPo = false;
  let notedGr = false;

  const open = (kind: Kind): Doc => {
    const d = newDoc(kind, "text");
    docs.push(d);
    return d;
  };
  // In an untagged ledger section, priced lines are a purchase order and quantity-only lines a receipt.
  const docFor = (kind: Kind): Doc => {
    if (section !== "ledger") return (doc ??= open(kind));
    const found = docs.find((d) => d.kind === kind && d.source === "text" && (d as Doc & { implicit?: boolean }).implicit);
    if (found) return found;
    const d = open(kind) as Doc & { implicit?: boolean };
    d.implicit = true;
    return d;
  };

  for (const raw of segments) {
    let seg = raw;
    const header = readField(seg, newDoc("invoice", "text")) ? null : readHeader(seg);
    if (header) {
      tagged = true;
      section = header.kind;
      if (header.kind === "ledger") {
        doc = null;
        header.codes.forEach((c) => ledgerCtx.codes.add(c));
      } else {
        doc = open(header.kind);
        doc.ref = header.ref;
        header.codes.forEach((c) => doc!.codes.add(c));
      }
      seg = header.rest;
      if (!seg) continue;
    }
    if (section === "ledger") {
      if (/^(?:currency|cur|ccy)\b/i.test(seg) || CODES.has(seg)) {
        const fake = newDoc("invoice", "text");
        readField(seg, fake);
        fake.codes.forEach((c) => ledgerCtx.codes.add(c));
        continue;
      }
      if (META.test(seg)) continue;
      const e = readEntry(seg, ledgerCtx, invoiceRefs, entries.length + 1);
      if (e) {
        entries.push(e);
        continue;
      }
      const priced = readPriced(seg, newDoc("po", "text"), 0);
      if (priced) {
        const d = docFor("po");
        const n = (lineCount.get(d) ?? 0) + 1;
        const line = readPriced(seg, d, n)!;
        lineCount.set(d, Math.max(n, line.no));
        d.lines.push(line);
        if (!notedPo) notes.push("Untagged priced lines in the ledger text were read as the purchase order.");
        notedPo = true;
        continue;
      }
      const q = readQty(seg, 0);
      if (q) {
        const d = docFor("receipt");
        const n = (lineCount.get(d) ?? 0) + 1;
        const line = readQty(seg, n)!;
        lineCount.set(d, Math.max(n, line.no));
        d.lines.push(line);
        if (!notedGr) notes.push("Untagged quantity-only lines in the ledger text were read as the goods receipt.");
        notedGr = true;
        continue;
      }
      unreadable.push(seg);
      continue;
    }
    const d = (doc ??= open(section as Kind));
    if (readField(seg, d)) continue;
    const n = (lineCount.get(d) ?? 0) + 1;
    const line = d.kind === "receipt" ? (readQty(seg, n) ?? readPriced(seg, d, n)) : (readPriced(seg, d, n) ?? (d.kind === "po" ? readQty(seg, n) : null));
    if (line) {
      lineCount.set(d, Math.max(n, line.no));
      d.lines.push(line);
      continue;
    }
    unreadable.push(seg);
  }
  return { docs, entries, tagged, unreadable };
}

// ---------- free text ("Invoice INV-7 for $500.00") ----------

const FREE_MONEY = String.raw`(?:(${SYM})\s?|\b(${CODE})\s)?(?<![\w\-/.])((?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?)(?![\w\-/%]|\.\d)(?:\s?(${CODE})\b)?`;
const REF_RX = /\b((?:INV|BILL)[-#/]?(?=[\w\-/]*\d)[A-Z0-9][\w\-/]*)|\b(?:invoice|bill)\s+(?:no\.?\s*|number\s*|#\s*)?([A-Z0-9]*\d[\w\-/]*)/gi;

interface Found {
  at: number;
  money?: Money;
  ref?: string;
  labelledTotal?: boolean;
}

function scanFree(text: string): Found[] {
  const found: Found[] = [];
  for (const m of text.matchAll(REF_RX)) found.push({ at: m.index!, ref: (m[1] ?? m[2])! });
  for (const m of text.matchAll(new RegExp(FREE_MONEY, "g"))) {
    const marked = Boolean(m[1] || m[2] || m[4]) || m[3]!.includes(".");
    if (!marked) continue; // a bare whole number ("3 widgets", "2026") is not read as money
    if (m[2] && !CODES.has(m[2])) continue;
    if (m[4] && !CODES.has(m[4])) continue;
    const before = text.slice(Math.max(0, m.index! - 24), m.index!);
    found.push({
      at: m.index!,
      money: money([m[1], m[2], m[3], m[4]], "amount"),
      labelledTotal: /(?:total|amount\s+due|balance\s+due|due|amount)\s*(?:of|is|:|=)?\s*$/i.test(before),
    });
  }
  return found.sort((a, b) => a.at - b.at);
}

function freeInvoice(text: string): Doc | null {
  const found = scanFree(text);
  const doc = newDoc("invoice", "free-text");
  const ref = found.find((f) => f.ref);
  if (ref) doc.ref = ref.ref;
  const amounts = found.filter((f) => f.money);
  // "3 widgets at 25.00" style lines
  const lineRx = re(String.raw`\b(${NUM})\s+(?:x\s+)?([A-Za-z][\w\- ]*?)\s+(?:at|@)\s*${MONEY}`, "gi");
  let no = 0;
  for (const m of text.matchAll(lineRx)) {
    no++;
    doc.lines.push(makeLine(no, m[2]!, Dec.parse(m[1]!, `line ${no} quantity`), { price: takeMoney(doc, money(m.slice(3, 7), `line ${no} unit price`)) }));
  }
  const totals = amounts.filter((f) => f.labelledTotal);
  if (totals.length === 1) doc.total = takeMoney(doc, totals[0]!.money!);
  else if (amounts.length === 1 && doc.lines.length === 0) doc.total = takeMoney(doc, amounts[0]!.money!);
  else if (amounts.length > 1 && doc.lines.length === 0) throw new HttpError(422, "ambiguous_amounts", { document: "invoice", amounts: amounts.length, hint: "label the invoice total (total 110.00) or list the lines" });
  for (const f of amounts) f.money!.codes.forEach((c) => doc.codes.add(c));
  (text.match(/\b[A-Z]{3}\b/g) ?? []).filter((c) => CODES.has(c)).forEach((c) => doc.codes.add(c));
  if (doc.total === undefined && doc.lines.length === 0) return null;
  return doc;
}

function freeLedger(text: string): Entry[] {
  const entries: Entry[] = [];
  let lastRef: string | undefined;
  const codes = text.match(/\b[A-Z]{3}\b/g)?.filter((c) => CODES.has(c)) ?? [];
  for (const f of scanFree(text)) {
    if (f.ref) lastRef = f.ref;
    if (!f.money) continue;
    const e: Entry = { no: entries.length + 1, ref: lastRef, codes: new Set(codes), symbols: new Set() };
    e.amount = takeMoney(e, f.money);
    entries.push(e);
  }
  return entries;
}

// ---------- JSON documents ----------

const LINE_KEYS: Record<string, keyof Line | "qty" | "ignore"> = {
  line: "no", line_no: "no", no: "no",
  sku: "sku", item: "sku", item_code: "sku", part: "sku", code: "sku",
  description: "desc", desc: "desc", name: "desc",
  qty: "qty", quantity: "qty", qty_received: "qty", received: "qty", quantity_received: "qty",
  unit_price: "price", price: "price", rate: "price",
  discount_pct: "discPct", discount_percent: "discPct", discount_rate: "discPct",
  discount: "discAmt", discount_amount: "discAmt",
  total: "total", amount: "total", line_total: "total", net: "total",
  uom: "ignore", unit: "ignore", notes: "ignore", note: "ignore",
};

const DOC_META = new Set(["supplier", "vendor", "seller", "buyer", "customer", "date", "invoice_date", "order_date", "receipt_date", "due_date", "terms", "payment_terms", "notes", "note", "memo", "received_by", "status", "type"]);

function jsonValue(v: unknown, field: string): Dec {
  if (typeof v === "number" || typeof v === "string") return Dec.parse(v, field);
  throw new HttpError(422, "unreadable_number", { field });
}

function jsonDoc(kind: Kind, o: unknown): Doc {
  if (!o || typeof o !== "object" || Array.isArray(o)) throw new HttpError(422, "unreadable_document", { document: kind });
  const doc = newDoc(kind, "json");
  for (const [k, v] of Object.entries(o as Record<string, unknown>)) {
    const key = k.toLowerCase();
    if (v === null || v === undefined || v === "") continue;
    if (["number", "ref", "reference", "id", "invoice_number", "po_number", "receipt_number", "grn_number"].includes(key)) {
      if (key === "po_number" && kind !== "po") doc.poRef = String(v);
      else doc.ref = String(v);
    } else if (key === "po_ref" || key === "purchase_order_ref") doc.poRef = String(v);
    else if (key === "currency") {
      const c = String(v).toUpperCase();
      if (!CODES.has(c)) throw new HttpError(422, "unknown_currency", { document: kind, value: c });
      doc.codes.add(c);
    } else if (key === "lines" || key === "items" || key === "line_items") {
      if (!Array.isArray(v)) throw new HttpError(422, "unreadable_lines", { document: kind });
      v.forEach((item, i) => doc.lines.push(jsonLine(kind, item, i + 1)));
    } else if (key === "subtotal") doc.subtotal = jsonValue(v, "subtotal");
    else if (key === "tax_rate" || key === "tax_pct" || key === "vat_rate") doc.taxRate = jsonValue(v, "tax rate");
    else if (key === "tax" || key === "tax_amount" || key === "vat") doc.tax = jsonValue(v, "tax");
    else if (key === "discount_pct" || key === "discount_percent") doc.discPct = jsonValue(v, "discount");
    else if (key === "discount" || key === "discount_amount") doc.discAmt = jsonValue(v, "discount");
    else if (["shipping", "freight", "handling", "delivery_charge"].includes(key)) doc.charges.push({ label: key, amount: jsonValue(v, key) });
    else if (key === "charges" && Array.isArray(v)) {
      for (const c of v) doc.charges.push({ label: String((c as { label?: unknown }).label ?? "charge"), amount: jsonValue((c as { amount?: unknown }).amount, "charge") });
    } else if (["total", "amount_due", "grand_total", "total_due"].includes(key)) doc.total = jsonValue(v, "total");
    else if (!DOC_META.has(key)) throw new HttpError(422, "unknown_field", { document: kind, field: k.slice(0, 40) });
  }
  return doc;
}

function jsonLine(kind: Kind, item: unknown, index: number): Line {
  if (!item || typeof item !== "object") throw new HttpError(422, "unreadable_line", { document: kind, line: index });
  const raw: Partial<Record<keyof Line, unknown>> = {};
  for (const [k, v] of Object.entries(item as Record<string, unknown>)) {
    const to = LINE_KEYS[k.toLowerCase()];
    if (!to) throw new HttpError(422, "unknown_field", { document: kind, line: index, field: k.slice(0, 40) });
    if (to !== "ignore" && v !== null && v !== undefined && v !== "") raw[to as keyof Line] = v;
  }
  const no = raw.no !== undefined ? Number(raw.no) : index;
  if (raw.qty === undefined) throw new HttpError(422, "incomplete_input", { missing: [`${kind} line ${no} quantity`] });
  const sku = raw.sku !== undefined ? String(raw.sku).toUpperCase() : undefined;
  const desc = raw.desc !== undefined ? String(raw.desc) : "";
  if (!sku && !desc) throw new HttpError(422, "incomplete_input", { missing: [`${kind} line ${no} SKU or description`] });
  const line: Line = { no, label: [sku, desc].filter(Boolean).join(" "), sku, desc, qty: jsonValue(raw.qty, `line ${no} quantity`) };
  if (raw.price !== undefined) line.price = jsonValue(raw.price, `line ${no} unit price`);
  if (raw.discPct !== undefined) line.discPct = jsonValue(raw.discPct, `line ${no} discount`);
  if (raw.discAmt !== undefined) line.discAmt = jsonValue(raw.discAmt, `line ${no} discount`);
  if (raw.total !== undefined) line.total = jsonValue(raw.total, `line ${no} total`);
  return line;
}

function jsonEntries(v: unknown, codes: Set<string>): Entry[] {
  const list = Array.isArray(v) ? v : [v];
  return list.map((o, i) => {
    if (!o || typeof o !== "object") throw new HttpError(422, "unreadable_ledger_entry", { entry: i + 1 });
    const r = o as Record<string, unknown>;
    const e: Entry = { no: i + 1, codes: new Set(codes), symbols: new Set() };
    const ref = r.ref ?? r.invoice ?? r.invoice_number ?? r.reference ?? r.document;
    if (ref !== undefined) e.ref = String(ref);
    if (r.amount !== undefined) e.amount = jsonValue(r.amount, `ledger entry ${i + 1}`);
    if (r.currency !== undefined) e.codes = new Set([String(r.currency).toUpperCase()]);
    if (r.status !== undefined) e.status = String(r.status).toLowerCase();
    return e;
  });
}

function parseJson(text: string, what: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError(422, "unreadable_json", { parameter: what });
  }
}

/** Fold a JSON object carrying any of the documents into the bundle. */
function addJson(b: Bundle, o: unknown, defaultKind: "invoice" | "ledger") {
  if (!o || typeof o !== "object" || Array.isArray(o)) {
    if (Array.isArray(o) && defaultKind === "ledger") return void b.entries.push(...jsonEntries(o, new Set()));
    throw new HttpError(422, "unreadable_document", { parameter: defaultKind });
  }
  const r = o as Record<string, unknown>;
  const docKeys: [string[], Kind][] = [
    [["purchase_order", "po"], "po"],
    [["receipt", "receipts", "goods_receipt", "goods_receipts", "grn", "delivery_note", "delivery_notes"], "receipt"],
    [["invoice", "invoices"], "invoice"],
  ];
  let wrapper = false;
  for (const [keys, kind] of docKeys) {
    for (const k of keys) {
      if (r[k] === undefined) continue;
      wrapper = true;
      const list = Array.isArray(r[k]) ? (r[k] as unknown[]) : [r[k]];
      for (const d of list) (kind === "po" ? b.pos : kind === "receipt" ? b.receipts : b.invoices).push(jsonDoc(kind, d));
    }
  }
  const ledgerCodes = new Set<string>(r.currency && wrapper ? [String(r.currency).toUpperCase()] : []);
  for (const k of ["entries", "ledger", "ledger_entries"]) {
    if (r[k] === undefined) continue;
    wrapper = true;
    b.entries.push(...jsonEntries(r[k], ledgerCodes));
  }
  if (wrapper) {
    if (r.amount !== undefined) b.entries.push(...jsonEntries({ amount: r.amount, ref: r.ref ?? r.invoice_number }, ledgerCodes));
    return;
  }
  if (defaultKind === "invoice") b.invoices.push(jsonDoc("invoice", o));
  else b.entries.push(...jsonEntries(o, new Set()));
}

// ---------- entry point ----------

export interface Input {
  invoice?: unknown;
  ledger?: unknown;
}

export function parseBundle(input: Input): Bundle {
  const b: Bundle = { invoices: [], pos: [], receipts: [], entries: [], notes: [], freeText: false };
  const take = (v: unknown, what: "invoice" | "ledger") => {
    if (v === undefined || v === null || v === "") return;
    if (typeof v === "object") return addJson(b, v, what);
    const text = String(v).trim();
    if (!text) return;
    if (/^[{[]/.test(text)) return addJson(b, parseJson(text, what), what);
    const refs = new Set(b.invoices.map((d) => d.ref?.toUpperCase()).filter((r): r is string => Boolean(r)));
    const t = readText(text, what, refs, b.notes);
    if (t.unreadable.length === 0) {
      for (const d of t.docs) (d.kind === "po" ? b.pos : d.kind === "receipt" ? b.receipts : b.invoices).push(d);
      b.entries.push(...t.entries);
      return;
    }
    if (t.tagged) throw new HttpError(422, "unreadable_segment", { parameter: what, segment: t.unreadable[0]!.slice(0, 80) });
    // Untagged prose: read only what is unambiguous.
    b.freeText = true;
    if (what === "invoice") {
      const d = freeInvoice(text);
      if (d) b.invoices.push(d);
    } else {
      b.entries.push(...freeLedger(text));
    }
  };
  take(input.invoice, "invoice");
  take(input.ledger, "ledger");
  return b;
}
