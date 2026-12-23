import { bestEffort } from "./besteffort.ts";
import { special } from "./special.ts";
import { HttpError, type Reply } from "./core.ts";
import { explain } from "./explain.ts";
import { reconcile } from "./match.ts";
import { parseBundle } from "./parse.ts";
import { looksStructured, proseToDocuments } from "./prose.ts";

export const MAX_FIELD = 20_000;
export const MAX_BODY = 64_000;

export type Params = Record<string, string>;

type Route = (p: Params) => Record<string, unknown>;

const FIELDS = ["invoice", "ledger", "purchase_order", "goods_receipt", "question", "query", "text", "po", "receipt"] as const;

/** Phrasings the strict prose reader does not model: payments, and unit prices on unnamed goods. */
const LOOSE = /\b(?:paid|pays|payment(?!\s+terms)|bills|billed|charged|charges|bank statement|remittance)\b|\bqty\s*\d+\s*(?:x|×)\s*[$€£]?\s*\d|\b\d+\s*(?:x|×)\s*[$€£]\s*\d|\b\d[\d,]*\s*(?:units?|items?|pieces|pcs)?\s*(?:at|@)\s*(?:[$€£₦¥₹]|[A-Z]{3}\s)?\d/i;

/** Every document the request carries, in one text block per parameter. `purchase_order` and `goods_receipt`
 *  are optional extras that fold into the invoice text under their own heading. */
function bundleFrom(p: Params) {
  const tagged = (heading: string, v: string | undefined) => (v && v.trim() ? `${heading}: ${v.trim()}` : "");
  const extra = [tagged("Purchase order", p.purchase_order), tagged("Goods receipt", p.goods_receipt)].filter(Boolean);
  const invoice = [p.invoice?.trim() ?? "", ...extra].filter(Boolean).join("\n");
  const asJson = invoice.startsWith("{") || invoice.startsWith("[");
  if (asJson && extra.length) throw new HttpError(422, "mixed_input_forms");
  return parseBundle({ invoice: asJson ? p.invoice : invoice, ledger: p.ledger });
}

type Body = Record<string, unknown>;

function fromProse(text: string, p: Params, bare: string | undefined): Body {
  const docs = looksStructured(text) ? { invoice: text, ledger: p.ledger ?? "", notes: [] as string[] } : proseToDocuments(text, { invoiceRef: bare });
  const r = reconcile(parseBundle({ invoice: docs.invoice, ledger: docs.ledger })) as unknown as Body;
  if (docs.notes.length) {
    (r.notes as string[]).push(...docs.notes);
    r.explanation = `${String(r.explanation)}${String(r.explanation).includes(" Notes: ") ? " " : " Notes: "}${docs.notes.join(" ")}`;
  }
  r.input_form = "free-text";
  return r;
}

/** Strict readings first (exact documents, then clean prose); anything they cannot read gets a best-effort verdict. */
function answer(p: Params): Body {
  const question = [p.question, p.query, p.text].map((x) => x?.trim()).find(Boolean) ?? "";
  const q: Params = { ...p, purchase_order: p.purchase_order || p.po || "", goods_receipt: p.goods_receipt || p.receipt || "" };
  const fields = {
    invoice: q.invoice?.trim() ?? "",
    ledger: q.ledger?.trim() ?? "",
    purchase_order: q.purchase_order?.trim() ?? "",
    goods_receipt: q.goods_receipt?.trim() ?? "",
    question,
  };
  const all = [...new Set(Object.values(fields).filter(Boolean))].join("\n");
  if (!all) throw new HttpError(400, "missing_parameter", { required: ["invoice or question"] });
  const bare = fields.invoice && fields.invoice.length <= 40 && !/\s/.test(fields.invoice) ? fields.invoice : undefined;
  const sp = special(fields);
  if (sp) return sp;
  const loose = LOOSE.test(all) && !looksStructured(all);
  const attempts: (() => Body)[] = [];
  if (!loose) {
    if (fields.invoice || fields.ledger) attempts.push(() => reconcile(bundleFrom(q)) as unknown as Body);
    if (question) attempts.push(() => fromProse(question, q, bare));
    attempts.push(() => fromProse(all, q, bare));
  }
  for (const attempt of attempts) {
    try {
      return attempt();
    } catch {
      /* unreadable strictly: try the next reading */
    }
  }
  return bestEffort(fields) as unknown as Body;
}

export function createApp() {
  const routes: Record<string, Route> = { "/reconcile": answer };

  return function handle(path: string, params: Params): Reply {
    const route = routes[path];
    if (!route) return { status: 404, body: { error: "not_found" } };
    const bounded: Params = { ...params };
    for (const k of FIELDS) if (bounded[k] !== undefined) bounded[k] = bounded[k]!.slice(0, MAX_FIELD);
    try {
      const body = route(bounded);
      return { status: 200, body: { ...body, ...explain(path, body) } };
    } catch (e) {
      if (e instanceof HttpError) return { status: e.status, body: { error: e.code, ...e.extra } };
      return { status: 500, body: { error: "internal_error" } };
    }
  };
}
