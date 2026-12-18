// Free-form questions. Every name, reference and amount is invented for these tests.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createApp } from "../src/app.ts";

const handle = createApp();
const ask = (question: string, extra: Record<string, string> = {}) => handle("/reconcile", { question, ...extra });
const codes = (b: Record<string, any>): string[] => (b.exceptions as { code: string }[]).map((e) => e.code);

test("1 invoice against a ledger entry: amounts differ", () => {
  const r = ask("Invoice INV-1001 for $5,000.00 against ledger entry showing $4,850.00");
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.reconciled, false);
  assert.equal(r.body.discrepancy, 150);
  assert.equal(r.body.invoice_ref, "INV-1001");
  assert.ok(codes(r.body).includes("LEDGER_AMOUNT_MISMATCH"));
  assert.equal(typeof r.body.answer, "string");
});

test("2 same phrasing, amounts agree", () => {
  const r = ask("Invoice INV-1001 for $5,000.00 against ledger entry showing $5,000.00");
  assert.equal(r.body.reconciled, true, JSON.stringify(r.body));
  assert.equal(r.body.discrepancy, 0);
});

test("3 VAT-inclusive invoice against a net purchase order, grossed up from the stated rate", () => {
  const r = ask("Invoice #A-77 total EUR 1,210 incl. 21% VAT; PO-55 approved 1,000 net");
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.reconciled, true, JSON.stringify(r.body.exceptions));
  assert.equal(r.body.invoice_ref, "A-77");
  assert.match(String(r.body.explanation), /1210\.00 gross|gross/);
});

test("4 VAT-inclusive invoice that is too high against the net order", () => {
  const r = ask("Invoice #A-77 total EUR 1,250 incl. 21% VAT; PO-55 approved 1,000 net");
  assert.equal(r.body.reconciled, false);
  assert.equal(r.body.discrepancy, 40);
});

test("5 VAT-exclusive invoice (net plus VAT) against a gross ledger amount", () => {
  const r = ask("Invoice INV-8 for 1,000.00 EUR plus 21% VAT, ledger shows EUR 1,210.00");
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.reconciled, true, JSON.stringify(r.body.exceptions));
});

test("6 bare-amount pair joined by 'against'", () => {
  const r = ask("INV-300 5,000.00 against 4,850.00");
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.reconciled, false);
  assert.equal(r.body.discrepancy, 150);
  assert.ok((r.body.notes as string[]).some((n) => /read as the invoice/.test(n)));
});

test("7 mismatched currencies are reported, not converted", () => {
  const r = ask("Invoice INV-9 total EUR 1,000.00 against ledger posted USD 1,000.00");
  assert.equal(r.body.reconciled, false);
  assert.ok(codes(r.body).includes("CURRENCY_MISMATCH"));
  assert.equal(r.body.discrepancy, null);
});

test("8 line items in prose with a purchase order and a receipt", () => {
  const r = ask("Invoice INV-40: 10 widgets at 5.00 and 4 gadgets at 12.50, total 100.00. Purchase order PO-40: 10 widgets at 5.00 and 4 gadgets at 12.50. Goods received: 10 widgets and 4 gadgets.");
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.reconciled, true, JSON.stringify(r.body.exceptions));
  assert.match(String(r.body.match_type), /three-way/);
});

test("9 line items in prose: quantity short against the receipt, with the line reference", () => {
  const r = ask("Invoice INV-41: 10 widgets at 5.00 and 4 gadgets at 12.50. PO-41: 10 widgets at 5.00 and 4 gadgets at 12.50. Received 10 widgets and 3 gadgets.");
  assert.equal(r.body.reconciled, false, JSON.stringify(r.body));
  const e = (r.body.exceptions as any[]).find((x) => x.code === "QTY_NOT_RECEIVED");
  assert.ok(e);
  assert.equal(e.line, 2);
  assert.equal(e.difference, "1");
});

test("10 line items in prose: price change against the order", () => {
  const r = ask("Invoice INV-42: 10 widgets at 5.50. PO-42: 10 widgets at 5.00.");
  assert.equal(r.body.reconciled, false);
  assert.ok(codes(r.body).includes("PRICE_MISMATCH"));
});

test("11 bare amount labelled 'total' against the ledger", () => {
  const r = ask("Invoice INV-12 total 1210 vs ledger 1200");
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.discrepancy, 10);
});

test("12 a bare reference in invoice plus a prose ledger and the question: the figures come from the question", () => {
  const r = handle("/reconcile", { invoice: "INV-2024-0042", ledger: "AP", question: "Invoice INV-2024-0042 for $2,310.40 against ledger entry showing $2,310.40" });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.reconciled, true);
});

test("13 prose placed in the invoice and ledger parameters is read too", () => {
  const r = handle("/reconcile", { invoice: "Invoice INV-77 for $250.00 USD", ledger: "Ledger entry showing $205.00 USD posted for INV-77" });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.reconciled, false);
  assert.equal(r.body.discrepancy, 45);
});

test("14 query and text are accepted as aliases for question", () => {
  const q = "Invoice INV-1001 for $5,000.00 against ledger entry showing $5,000.00";
  assert.equal(handle("/reconcile", { query: q }).body.reconciled, true);
  assert.equal(handle("/reconcile", { text: q }).body.reconciled, true);
});

test("15 refused: only one figure, or none, or the bases cannot be compared", () => {
  for (const q of [
    "Invoice INV-1001 for $5,000.00",
    "Invoice INV-1001 against ledger entry",
    "Reconcile invoice INV-2024-0042 against the accounts payable ledger",
    "Invoice INV-5 total 1,210 incl. VAT against PO-5 approved 1,000 net",
    "Invoice INV-6 total EUR 12.00 or 45.00 or 8.50 against ledger 65.50",
  ]) {
    const r = ask(q);
    assert.equal(r.status, 422, `${q} -> ${r.status} ${JSON.stringify(r.body)}`);
    assert.equal(r.body.reconciled, undefined);
    assert.equal(r.body.answer, undefined);
  }
  assert.equal(ask("Invoice INV-1001 for $5,000.00").body.error, "incomplete_input");
});
