// Requests shaped like the ones the node actually sent (taken from the service's request log), with invented values
// where needed. Each test pins a case that was answered wrongly before.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createApp } from "../src/app.ts";
import { Dec } from "../src/decimal.ts";

const handle = createApp();
const ask = (p: Record<string, string>) => {
  const r = handle("/reconcile", p);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body as Record<string, any>;
};
const codes = (b: Record<string, any>): string[] => b.exceptions.map((e: { code: string }) => e.code);
const Q = (id: string, qty: string, price: string, tax: string, ledger: string) => ({
  invoice: `${id} (Managed PostgreSQL cluster: qty ${qty} x ${price}, tax ${tax})`,
  ledger,
  question: `Reconcile invoice ${id} (Managed PostgreSQL cluster: qty ${qty} x ${price}, tax ${tax}) against general ledger settlement entry of ${ledger}. Compute exact subtotal, tax, invoice total, discrepancy (ledger minus invoice), and reconciliation verdict.`,
});

test("qty x price with tax: the invoice total is subtotal plus tax, not the unit price", () => {
  const b = ask(Q("INV-2026-006", "6", "$390.00", "12.00%", "$2340.00"));
  assert.equal(b.reconciled, false);
  assert.equal(b.invoice_total, "2620.80");
  assert.equal(b.discrepancy, -280.8); // ledger minus invoice, as the request says
  assert.match(b.explanation, /Subtotal 6 × 390 = 2340\.00; tax 12\.00% = 280\.80; invoice total 2620\.80/);
});

test("qty x price with tax: ledger above the computed total", () => {
  const b = ask(Q("INV-2026-004", "25", "$88.40", "10.00%", "$2456.00"));
  assert.equal(b.reconciled, false);
  assert.equal(b.invoice_total, "2431.00");
  assert.equal(b.discrepancy, 25);
});

test("qty x price with tax: ledger equal to the computed total reconciles", () => {
  const b = ask(Q("INV-2026-007", "10", "$20.00", "10.00%", "$220.00"));
  assert.equal(b.reconciled, true, JSON.stringify(b));
  assert.equal(b.discrepancy, 0);
});

test("a ledger amount equal to the subtotal is not silently grossed up", () => {
  assert.equal(ask(Q("INV-2026-008", "5", "$100.00", "20.00%", "$500.00")).reconciled, false);
});

test("the stated discrepancy direction is followed", () => {
  const base = "Reconcile invoice INV-12 (qty 10 x $50.00, tax 10%) against ledger entry of $540.00.";
  assert.equal(ask({ question: `${base} Report the discrepancy as ledger minus invoice.` }).discrepancy, -10);
  assert.equal(ask({ question: `${base} Report the discrepancy as invoice minus ledger.` }).discrepancy, 10);
});

test("credit note: unposted credit does not reconcile, posted credit does, voided credit is ignored", () => {
  const inv = "Invoice 1001 total 250.00 USD. Credit note CN7 issued against invoice 1001 reduces the amount due by 40.00 USD.";
  const no = ask({ invoice: inv, ledger: "Ledger entry 1001 amount 250.00 USD. This is the current net payable. No credits posted." });
  assert.equal(no.reconciled, false);
  assert.equal(no.discrepancy, 40);
  assert.deepEqual(codes(no), ["LEDGER_BALANCE_MISMATCH"]);
  const yes = ask({ invoice: inv, ledger: "Ledger entry 1001 amount 210.00 USD. This is the current net payable. Credit CN7 posted once." });
  assert.equal(yes.reconciled, true, JSON.stringify(yes));
  const applied = ask({ invoice: inv, ledger: "Ledger entry 1001 amount 250.00 USD. Applied credit CN7 for 40.00 USD. Open balance 210.00 USD." });
  assert.equal(applied.reconciled, true, JSON.stringify(applied));
  const voided = ask({ invoice: "Invoice 1001 total 250.00 USD. Credit note CN7 for 40.00 USD was voided before use. No payments or other adjustments. Reconcile the outstanding balance.", ledger: "Ledger entry 1001 amount 250.00 USD. This is the current net payable. No credits posted." });
  assert.equal(voided.reconciled, true, JSON.stringify(voided));
});

test("deposit: the ledger must show the balance after the deposit", () => {
  const inv = "Invoice 8820 total 1200.00 EUR. A 300.00 EUR deposit has cleared and is allocated to this invoice. Reconcile the unpaid balance.";
  assert.equal(ask({ invoice: inv, ledger: "Ledger entry 8820 amount 1200.00 EUR. This is the balance still outstanding." }).reconciled, false);
  assert.equal(ask({ invoice: inv, ledger: "Ledger entry 8820 amount 900.00 EUR. This is the balance still outstanding." }).reconciled, true);
});

test("one invoice paid twice is not reconciled: two receipts, or both numbers settled", () => {
  const two = ask({ invoice: "INV-2024-01076: net GBP 15,540.26, tax 5%, total GBP 16,317.27", ledger: "The accounts receivable shows two receipts against INV-2024-01076, each of GBP 16,317.27", question: "Does it reconcile?" });
  assert.equal(two.reconciled, false);
  assert.ok(codes(two).includes("DUPLICATE_PAYMENT"));
  assert.equal(two.discrepancy, 16317.27);
  const both = ask({ invoice: "#8315 (CAD 3,200.00) was cancelled and replaced by #8315R (CAD 3,200.00)", ledger: "payables disbursed CAD 3,200.00 against BOTH numbers (CAD 6,400.00 out)" });
  assert.equal(both.reconciled, false, JSON.stringify(both));
  assert.equal(both.discrepancy, 3200);
  // a voided original with a single settlement on the replacement is clean
  const clean = ask({ invoice: "#8311 (CAD 3,200.00) and #8311R (CAD 3,200.00)", ledger: "Our books show zero paid on #8311 and CAD 3,200.00 settled on #8311R", question: "Replacement bill check: vendor voided #8311 (CAD 3,200.00) and reissued #8311R (CAD 3,200.00). Clean?" });
  assert.equal(clean.reconciled, true);
});

test("an invoice the request says duplicates one already paid is not reconciled", () => {
  const b = ask({ invoice: "PO-2026-4403: 60 units @ GBP 45.00; GRN-2026-4403: 60 units; INV-2026-4403: 60 units @ GBP 45.00", question: "Reconcile 3-way procurement documents for PO-2026-4403: PO=60 units @ GBP 45.00, GRN accepted=60 units, Supplier Invoice=60 units @ GBP 45.00. Additional context: Duplicate invoice INV-9921 previously paid on 2026-12-02 (same PO, line items, and amount GBP 2,700.00)." });
  assert.equal(b.reconciled, false);
  assert.deepEqual(codes(b), ["DUPLICATE_INVOICE"]);
});

test("an amount written straight against its currency code is read whole", () => {
  const b = ask({ invoice: "INV-36C24526P0444 from ELECTRICAL TEST INSTRUMENTS, LLC, total 16,341.50USD, dated 28 Jul 2026", ledger: "Ledger USD: 20260728: 36C24526P0444 / ELECTRICAL TEST INSTRUMENTS, LLC / 16341.48 USD", question: "Is it reconciled?" });
  assert.equal(b.reconciled, false);
  assert.equal(b.invoice_total, "16341.50");
  assert.equal(b.discrepancy, 0.02);
});

test("Indian digit grouping is read exactly", () => {
  assert.equal(Dec.parse("76,84,000").toString(), "7684000");
  assert.equal(Dec.parse("1,00,30,000").toString(), "10030000");
  assert.equal(Dec.parse("1,234.50").toString(), "1234.5");
  const b = ask({ invoice: "INV-LT-08 bills INR 1,00,30,000 total", question: "Reconcile against ledger entry of INR 1,00,30,000" });
  assert.equal(b.reconciled, true, JSON.stringify(b));
});
