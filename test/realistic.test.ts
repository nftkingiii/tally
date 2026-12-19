// Realistic validator-style requests of 150-500 characters. All companies, references and amounts are invented.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createApp } from "../src/app.ts";

const handle = createApp();
const run = (p: Record<string, string>) => {
  const r = handle("/reconcile", p);
  assert.equal(r.status, 200, `${JSON.stringify(p)} -> ${JSON.stringify(r.body)}`);
  const b = r.body as Record<string, any>;
  assert.equal(typeof b.reconciled, "boolean");
  assert.equal(typeof b.discrepancy === "number" || b.discrepancy === null, true);
  for (const k of ["explanation", "answer", "reason"]) assert.ok(typeof b[k] === "string" && b[k].length > 0, k);
  assert.ok(b.confidence > 0 && b.confidence <= 1);
  return b;
};
const codes = (b: Record<string, any>): string[] => b.exceptions.map((e: { code: string }) => e.code);

test("price, purchase order and payment all disagree", () => {
  const b = run({ question: "Invoice INV-204 from Acme bills $12,400 for 400 units at $31; the PO approved 400 at $30 and the ledger shows a payment of $12,000. Does it reconcile? Please explain any difference you find." });
  assert.equal(b.reconciled, false);
  assert.equal(b.discrepancy, 400);
  assert.ok(codes(b).includes("LEDGER_AMOUNT_MISMATCH"));
  assert.ok(codes(b).includes("PO_AMOUNT_MISMATCH"));
  assert.ok(codes(b).includes("PRICE_MISMATCH"));
  assert.equal(b.invoice_ref, "INV-204");
});

test("everything agrees", () => {
  const b = run({ question: "Invoice INV-310 from Borealis Supplies bills $9,000 for 300 units at $30; the purchase order approved 300 at $30 and the ledger shows a payment of $9,000. Can you confirm that these reconcile?" });
  assert.equal(b.reconciled, true, JSON.stringify(b));
  assert.equal(b.discrepancy, 0);
});

test("short delivery", () => {
  const b = run({ question: "We received invoice INV-88 from Cobalt Ltd charging 500 units at $4 for a total of $2,000. The goods receipt shows only 450 units delivered, and the ledger has $2,000 posted. Is this reconciled?" });
  assert.equal(b.reconciled, false, JSON.stringify(b));
  assert.ok(codes(b).some((c) => c.startsWith("QTY_")), JSON.stringify(b));
});

test("missing ledger: the purchase order alone is compared", () => {
  const b = run({ question: "Our supplier Delta Print sent invoice INV-45 billed at $3,150.00 for brochures. Purchase order PO-45 was approved for $3,000.00 last month. Nothing has been entered in the books yet. Should we pay it?" });
  assert.equal(b.reconciled, false);
  assert.equal(b.discrepancy, 150);
  assert.ok(codes(b).includes("PO_AMOUNT_MISMATCH"));
});

test("missing purchase order: invoice against ledger only", () => {
  const b = run({ question: "Invoice INV-72 from Ember Logistics totals $1,845.50 for March freight. Our ledger records a payment of $1,845.50 against it, but nobody can locate a purchase order. Do the figures match?" });
  assert.equal(b.reconciled, true, JSON.stringify(b));
});

test("single figure", () => {
  const b = run({ question: "Fernhill Catering sent us invoice INV-19 for $760.00 covering the quarterly staff event. We need to know whether it reconciles with our records, but I do not have the ledger export with me right now." });
  assert.equal(b.reconciled, false);
  assert.ok(codes(b).includes("MISSING_DOCUMENT"));
  assert.ok(b.confidence <= 0.3);
});

test("multi-currency is reported, not converted", () => {
  const b = run({ question: "Invoice INV-501 from Gantry GmbH bills EUR 4,200.00 for consulting. The ledger shows a payment of USD 4,200.00 made last Friday from the operating account. Does the payment settle the invoice?" });
  assert.equal(b.reconciled, false);
  assert.ok(codes(b).includes("CURRENCY_MISMATCH"));
});

test("a bare reference in invoice with the figures only in the question", () => {
  const b = run({ invoice: "INV-2024-0042", question: "Harbor Tools billed $6,480 for 12 units at $540. The purchase order agreed 12 at $520, and the general ledger shows $6,240 paid. Please reconcile this invoice and state the size of any discrepancy." });
  assert.equal(b.reconciled, false);
  assert.equal(b.discrepancy, 240);
});

test("figures split across invoice, ledger and a short question", () => {
  const b = run({ invoice: "Iris Medical invoice INV-900, issued 2026-11-02, net 30, amount due $14,250.00 for imaging consumables", ledger: "Accounts payable account 2100: payment of $14,000.00 posted 2026-11-28 ref INV-900", question: "Does it reconcile?" });
  assert.equal(b.reconciled, false, JSON.stringify(b));
  assert.equal(b.discrepancy, 250);
});

test("vague wording still gets a verdict", () => {
  const b = run({ question: "Juniper Freight charged us something around 2,300 while the books carry 2,100 for the same shipment, and nobody remembers which purchase order it belonged to. Can you reconcile these two numbers for me?" });
  assert.equal(b.reconciled, false);
  assert.equal(b.discrepancy, 200);
});

test("an unprefixed document number is not read as an amount", () => {
  const b = run({ question: "Vendor Kite Ltd invoice 4471 dated 2026-10-02 is for 25 licences at $80 each plus 10% tax, total $2,200. PO 993 authorised $2,000 before tax and we paid $2,200. Please reconcile it." });
  assert.equal(b.invoice_total, "2200.00", JSON.stringify(b));
  assert.equal(b.invoice_ref, "4471");
  assert.equal(b.reconciled, true, JSON.stringify(b));
});
