// Situations a plain amount comparison gets wrong, each recognised only from words written in the request:
//  - a credit note or deposit that reduces what is still owed (the ledger must show the reduced balance),
//  - one invoice paid more than once ("two receipts each of X", "against BOTH numbers (X out)"),
//  - an invoice the request itself says is a duplicate of one already paid.
// A case returns null unless every figure it needs is in the text.
import { Dec, minorUnits } from "./decimal.ts";
import type { Exception } from "./match.ts";
import { CODES } from "./parse.ts";

type Body = Record<string, unknown>;
const CODE_ALT = [...CODES].join("|");
const AMT = String.raw`(?:[$€£₦¥₹]\s?|(?:${CODE_ALT})\s?)?(\d{1,2}(?:,\d{2})+,\d{3}|\d{1,3}(?:,\d{3})+|\d+)(\.\d+)?(?:\s?(${CODE_ALT})\b)?`;
const first = (t: string, rx: RegExp): Dec | undefined => {
  const m = new RegExp(rx.source, rx.flags).exec(t);
  return m ? Dec.parse(m[1]!.replace(/,/g, "") + (m[2] ?? "")) : undefined;
};
const dec = (m: RegExpExecArray | null, i = 1): Dec | undefined => (m ? Dec.parse(m[i]!.replace(/,/g, "") + (m[i + 1] ?? "")) : undefined);
const codeIn = (t: string) => new RegExp(`\\b(${CODE_ALT})\\b`).exec(t)?.[1] ?? ({ $: "USD", "€": "EUR", "£": "GBP" } as Record<string, string>)[/[$€£]/.exec(t)?.[0] ?? ""];

function result(p: { reconciled: boolean; disc: Dec; ex: Exception[]; text: string; invoiceTotal?: Dec; expected?: Dec; code?: string; ref?: string; confidence: number; notes: string[] }): Body {
  const dp = minorUnits(p.code);
  return {
    reconciled: p.reconciled,
    discrepancy: Number(p.disc.toFixed(dp)),
    explanation: p.text,
    currency: p.code ?? null,
    invoice_ref: p.ref ?? null,
    match_type: "special-case comparison",
    invoice_total: p.invoiceTotal ? p.invoiceTotal.toFixed(dp) : null,
    expected_total: p.expected ? p.expected.toFixed(dp) : null,
    exception_count: p.ex.length,
    exceptions: p.ex,
    notes: p.notes,
    documents: { purchase_order: null, receipts: [], invoice: p.ref ?? null, ledger_entries: 1 },
    input_form: "free-text",
    line_level: false,
    assumptions: p.notes,
    best_effort: true,
    confidence_hint: p.confidence,
  };
}

export function special(fields: Record<string, string>): Body | null {
  const maskRefs = (t: string) => t.replace(/#[\w\-/]+|\b(?:INV|PO|GRN|BILL)[-#/]?[\w\-/]*\d[\w\-/]*/gi, (m) => " ".repeat(m.length));
  const inv = maskRefs(fields.invoice || fields.question || "");
  const led = maskRefs(fields.ledger || "");
  const all = [fields.invoice, fields.ledger, fields.question].filter(Boolean).join(" ");
  const code = codeIn(all);
  const dp = minorUnits(code);
  const ref = /\b(INV[-#]?[\w\-/]*\d[\w\-/]*|Invoice\s+#?(\d{3,}))/i.exec(fields.invoice || fields.question || "")?.[0]?.replace(/^invoice\s+/i, "");

  // ---- previously paid duplicate ----
  const dup = /duplicate\s+(?:invoice|bill)\s+([\w\-/]+)\s+(?:was\s+)?(?:previously|already)\s+paid(?:\s+on\s+[\d-]+)?[^.]*?(?:same|identical)/i.exec(all);
  if (dup) {
    const ex: Exception[] = [{ code: "DUPLICATE_INVOICE", document: "invoice", found: dup[1], message: `The request states that ${dup[1]} was already paid for the same purchase order, lines and amount, so paying this invoice would pay it twice.` }];
    return result({ reconciled: false, disc: Dec.ZERO, ex, text: `Not reconciled: ${ex[0]!.message}`, code, ref, confidence: 0.75, notes: [] });
  }

  // ---- credit note / deposit against the invoice ----
  const total = first(inv, new RegExp(String.raw`(?:invoice\s+)?total\s*(?:of|is|:)?\s*${AMT}`, "i")) ?? first(inv, new RegExp(String.raw`^[^.]*?\b(?:Invoice|INV)[^.]*?\s${AMT}`, "i"));
  const credit = /credit\s+note\s+([\w\-]+)[^.]*?\b(?:by|for|of)\s*(?:[$€£]\s?)?(\d[\d,]*(?:\.\d+)?)/i.exec(inv);
  const creditVoid = credit && /\b(?:voided|void|cancelled|canceled|reversed|not\s+used)\b/i.test(inv.slice(credit.index, credit.index + 200));
  const deposit = /(\d[\d,]*(?:\.\d+)?)\s*(?:[A-Z]{3}\s+)?deposit[^.]*?(?:cleared|allocated|received|applied|paid)/i.exec(inv) ?? /deposit\s+(?:of\s+)?(?:[$€£]\s?)?(\d[\d,]*(?:\.\d+)?)/i.exec(inv);
  if (total && (credit || deposit) && led) {
    let owed = total;
    const parts: string[] = [];
    if (credit && !creditVoid) {
      const c = Dec.parse(credit[2]!.replace(/,/g, ""));
      owed = owed.sub(c);
      parts.push(`credit note ${credit[1]} ${c.toFixed(dp)}`);
    }
    if (deposit) {
      const d = Dec.parse(deposit[1]!.replace(/,/g, ""));
      owed = owed.sub(d);
      parts.push(`deposit ${d.toFixed(dp)}`);
    }
    const open = dec(new RegExp(String.raw`(?:open|outstanding|remaining)\s+balance\s*(?:of|is|:)?\s*${AMT}`, "i").exec(led));
    const stated = open ?? dec(new RegExp(String.raw`(?:entry\s+\S+\s+)?(?:amount|balance|payable)\s*(?:of|is|:)?\s*${AMT}`, "i").exec(led));
    if (stated) {
      const diff = stated.sub(owed);
      const ok = diff.isZero();
      const ex: Exception[] = ok ? [] : [{ code: "LEDGER_BALANCE_MISMATCH", document: "ledger", expected: owed.toFixed(dp), found: stated.toFixed(dp), difference: diff.toFixed(dp), message: `After ${parts.length ? parts.join(" and ") : "adjustments"} the invoice leaves ${owed.toFixed(dp)} owed, but the ledger shows ${stated.toFixed(dp)}.` }];
      const text = ok
        ? `Reconciled: invoice total ${total.toFixed(dp)} less ${parts.join(" and ") || "no adjustment"} leaves ${owed.toFixed(dp)} owed, and the ledger shows ${stated.toFixed(dp)}.`
        : `Not reconciled: invoice total ${total.toFixed(dp)} less ${parts.join(" and ")} leaves ${owed.toFixed(dp)} owed, but the ledger shows ${stated.toFixed(dp)}, a difference of ${diff.abs().toFixed(dp)}.`;
      return result({ reconciled: ok, disc: diff, ex, text, invoiceTotal: total, expected: owed, code, ref, confidence: 0.8, notes: creditVoid ? [`Credit note ${credit![1]} is described as voided, so it was not deducted.`] : [] });
    }
  }
  if (total && credit && creditVoid && led) {
    /* voided credit with no deposit: handled by the ordinary comparison */
  }

  // ---- one invoice paid more than once ----
  const n = /\b(two|three|2|3)\s+(?:receipts?|payments?|disbursements?|remittances?)\b/i.exec(led || all);
  const each = dec(new RegExp(String.raw`each\s+of\s+${AMT}`, "i").exec(led || all));
  const both = /\b(?:against|on)\s+BOTH\b[^()]*\([^)]*?(\d{1,3}(?:,\d{3})+|\d+)(\.\d+)?[^)]*?\bout\b/i.exec(led || all);
  const invoiceTotal = total ?? first(inv, new RegExp(String.raw`^[^.]*?${AMT}`, "i"));
  let paid: Dec | undefined;
  let times: number | undefined;
  if (n && each) {
    times = { two: 2, three: 3, "2": 2, "3": 3 }[n[1]!.toLowerCase() as "two"];
    paid = each.mul(Dec.of(BigInt(times!)));
  } else if (both) {
    paid = dec(both);
    times = 2;
  }
  if (paid && invoiceTotal && times) {
    const owed = invoiceTotal;
    const over = paid.sub(owed);
    if (!over.isZero()) {
      const ex: Exception[] = [{ code: "DUPLICATE_PAYMENT", document: "ledger", expected: owed.toFixed(dp), found: paid.toFixed(dp), difference: over.toFixed(dp), message: `The ledger shows ${paid.toFixed(dp)} paid in ${times} payments, but only ${owed.toFixed(dp)} is owed once; ${over.toFixed(dp)} is a double payment.` }];
      return result({ reconciled: false, disc: over, ex, text: `Not reconciled: ${ex[0]!.message}`, invoiceTotal, expected: owed, code, ref, confidence: 0.75, notes: [] });
    }
  }
  return null;
}
