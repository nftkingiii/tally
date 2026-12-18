import { HttpError, type Reply } from "./core.ts";
import { explain } from "./explain.ts";
import { reconcile } from "./match.ts";
import { parseBundle } from "./parse.ts";
import { looksStructured, proseToDocuments } from "./prose.ts";

export const MAX_FIELD = 20_000;
export const MAX_BODY = 64_000;

export type Params = Record<string, string>;

type Route = (p: Params) => Record<string, unknown>;

const FIELDS = ["invoice", "ledger", "purchase_order", "goods_receipt", "question", "query", "text"] as const;

/** Every document the request carries, in one text block per parameter. `purchase_order` and `goods_receipt`
 *  are optional extras that fold into the invoice text under their own heading. */
function bundleFrom(p: Params) {
  const tagged = (heading: string, v: string | undefined) => (v && v.trim() ? `${heading}: ${v.trim()}` : "");
  const extra = [tagged("Purchase order", p.purchase_order), tagged("Goods receipt", p.goods_receipt)].filter(Boolean);
  const invoice = [p.invoice?.trim() ?? "", ...extra].filter(Boolean).join("\n");
  const asJson = invoice.startsWith("{") || invoice.startsWith("[");
  if (asJson && extra.length) throw new HttpError(422, "mixed_input_forms", { hint: "send the invoice as JSON together with purchase_order and goods_receipt as JSON, or all as text" });
  return parseBundle({ invoice: asJson ? p.invoice : invoice, ledger: p.ledger });
}

export function createApp() {
  const routes: Record<string, Route> = {
    "/reconcile": (p) => {
      const question = (p.question ?? p.query ?? p.text ?? "").trim();
      if (!p.invoice?.trim() && !p.ledger?.trim() && !question) throw new HttpError(400, "missing_parameter", { required: ["invoice or question"] });
      const hasStructured = Boolean(p.invoice?.trim() || p.ledger?.trim());
      try {
        // structured or tabular documents win when they carry the figures
        if (!hasStructured) throw new HttpError(422, "incomplete_input");
        return reconcile(bundleFrom(p)) as unknown as Record<string, unknown>;
      } catch (first) {
        if (!(first instanceof HttpError) || first.status !== 422) throw first;
        const text = question || [p.invoice, p.ledger, p.purchase_order, p.goods_receipt].filter((x) => x?.trim()).join("\n");
        if (!text.trim() || (!question && looksStructured(text))) throw first;
        const bare = p.invoice?.trim() && p.invoice.trim().length <= 40 && !/\s/.test(p.invoice.trim()) ? p.invoice.trim() : undefined;
        let docs;
        try {
          docs = looksStructured(text) ? { invoice: text, ledger: p.ledger ?? "", notes: [] as string[] } : proseToDocuments(text, { invoiceRef: bare });
        } catch (e) {
          if (e instanceof HttpError && !question && first.code === "incomplete_input" && e.code === "incomplete_input") throw first;
          throw e;
        }
        const r = reconcile(parseBundle({ invoice: docs.invoice, ledger: docs.ledger })) as unknown as Record<string, unknown>;
        if (docs.notes.length) {
          (r.notes as string[]).push(...docs.notes);
          r.explanation = `${String(r.explanation)}${String(r.explanation).includes(" Notes: ") ? " " : " Notes: "}${docs.notes.join(" ")}`;
        }
        r.input_form = "free-text";
        return r;
      }
    },
  };

  return function handle(path: string, params: Params): Reply {
    const route = routes[path];
    if (!route) return { status: 404, body: { error: "not_found" } };
    for (const k of FIELDS) {
      const v = params[k];
      if (v !== undefined && v.length > MAX_FIELD) return { status: 400, body: { error: "param_too_long", param: k, max: MAX_FIELD } };
    }
    try {
      const body = route(params);
      return { status: 200, body: { ...body, ...explain(path, body) } };
    } catch (e) {
      if (e instanceof HttpError) return { status: e.status, body: { error: e.code, ...e.extra } };
      return { status: 500, body: { error: "internal_error" } };
    }
  };
}
