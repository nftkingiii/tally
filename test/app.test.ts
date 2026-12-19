// Synthetic documents only: every supplier, SKU, number and amount below is invented for these tests.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createApp } from "../src/app.ts";
import { Dec } from "../src/decimal.ts";

const handle = createApp();
const run = (p: Record<string, string>) => handle("/reconcile", p);
const codes = (b: Record<string, any>): string[] => (b.exceptions as { code: string }[]).map((e) => e.code);

const PO = "PO-1001: A100 Widget 10 @ 5.00 | B200 Gadget 4 @ 12.50 | tax 10%";
const GRN = "GRN-77: A100 10 | B200 4";
const INV = "INV-5001: A100 Widget 10 @ 5.00 | B200 Gadget 4 @ 12.50 | subtotal 100.00 | tax 10% 10.00 | total 110.00";

test("exact decimal arithmetic has no floating-point drift", () => {
  assert.equal(Dec.parse("0.1").add(Dec.parse("0.2")).toString(), "0.3");
  assert.equal(Dec.parse("1,234.50").mul(Dec.parse("3")).toString(), "3703.5");
  assert.equal(Dec.parse("10.005").round(2).toString(), "10.01");
  assert.equal(Dec.parse("-10.005").round(2).toString(), "-10.01");
  assert.equal(Dec.parse("19.99").pct(Dec.parse("7.5")).round(2).toString(), "1.5");
  assert.equal(Dec.parse("5").toFixed(2), "5.00");
});

test("exact match: three documents agree on every line, tax and total", () => {
  const r = run({ invoice: `${PO}\n${GRN}\n${INV}` });
  assert.equal(r.status, 200);
  assert.equal(r.body.reconciled, true);
  assert.equal(r.body.discrepancy, 0);
  assert.equal(r.body.exception_count, 0);
  assert.equal(r.body.currency, null);
  assert.match(String(r.body.match_type), /three-way/);
  assert.equal(r.body.invoice_total, "110.00");
  assert.equal(r.body.expected_total, "110.00");
  assert.match(String(r.body.answer), /^Reconciled/);
  assert.equal(typeof r.body.confidence, "number");
  assert.ok(String(r.body.reason).length > 20);
});

test("the same exact match arrives as structured JSON", () => {
  const doc = (extra: object) => ({ currency: "USD", lines: [{ sku: "A100", description: "Widget", quantity: "10", unit_price: "5.00" }, { sku: "B200", description: "Gadget", quantity: "4", unit_price: "12.50" }], ...extra });
  const invoice = JSON.stringify({
    purchase_order: doc({ number: "PO-1001", tax_rate: "10" }),
    goods_receipt: { number: "GRN-77", lines: [{ sku: "A100", quantity: 10 }, { sku: "B200", quantity: 4 }] },
    invoice: doc({ number: "INV-5001", subtotal: "100.00", tax_rate: "10", tax: "10.00", total: "110.00" }),
  });
  const r = run({ invoice });
  assert.equal(r.status, 200);
  assert.equal(r.body.reconciled, true);
  assert.equal(r.body.currency, "USD");
  assert.equal(r.body.invoice_total, "110.00");
});

test("a quantity short: invoice bills more than was received", () => {
  const grn = "GRN-77: A100 10 | B200 3";
  const r = run({ invoice: `${PO}\n${grn}\n${INV}` });
  assert.equal(r.body.reconciled, false);
  const e = (r.body.exceptions as any[]).find((x) => x.code === "QTY_NOT_RECEIVED");
  assert.ok(e);
  assert.equal(e.line, 2);
  assert.equal(e.expected, "3");
  assert.equal(e.found, "4");
  assert.equal(e.difference, "1");
  assert.match(e.item, /B200/);
  assert.match(String(r.body.answer), /^Not reconciled/);
});

test("a price change: unit price differs from the purchase order, with the line reference", () => {
  const inv = "INV-5001: A100 Widget 10 @ 5.00 | B200 Gadget 4 @ 13.00 | subtotal 102.00 | tax 10% 10.20 | total 112.20";
  const r = run({ invoice: `${PO}\n${GRN}\n${inv}` });
  assert.equal(r.body.reconciled, false);
  const e = (r.body.exceptions as any[]).find((x) => x.code === "PRICE_MISMATCH");
  assert.ok(e);
  assert.equal(e.line, 2);
  assert.equal(e.expected, "12.50");
  assert.equal(e.found, "13.00");
  assert.equal(e.difference, "0.50");
  assert.equal(r.body.discrepancy, 2.2);
  assert.equal(r.body.expected_total, "110.00");
  assert.deepEqual(codes(r.body), ["PRICE_MISMATCH"]);
});

test("a tax rounding difference is flagged when the figure is wrong, and accepted when only the rounding point differs", () => {
  // 3 lines of 0.15 at 10%: 0.015 each rounds to 0.02 per line (0.06) but 0.045 rounds to 0.05 on the subtotal
  const po = "PO-9: A1 Pen 1 @ 0.15 | A2 Cap 1 @ 0.15 | A3 Clip 1 @ 0.15 | tax 10%";
  const grn = "GRN-9: A1 1 | A2 1 | A3 1";
  const body = (tax: string, total: string) => `INV-9: A1 Pen 1 @ 0.15 | A2 Cap 1 @ 0.15 | A3 Clip 1 @ 0.15 | subtotal 0.45 | tax 10% ${tax} | total ${total}`;

  const wrong = run({ invoice: `${po}\n${grn}\n${body("0.09", "0.54")}` });
  assert.equal(wrong.body.reconciled, false);
  const t = (wrong.body.exceptions as any[]).find((x) => x.code === "TAX_MISMATCH");
  assert.ok(t);
  assert.equal(t.expected, "0.05");
  assert.equal(t.found, "0.09");
  assert.equal(t.difference, "0.04");

  const perLine = run({ invoice: `${po}\n${grn}\n${body("0.06", "0.51")}` });
  assert.equal(perLine.body.reconciled, true, JSON.stringify(perLine.body.exceptions));
  assert.match(String(perLine.body.explanation), /Tax rounding/);

  const once = run({ invoice: `${po}\n${grn}\n${body("0.05", "0.50")}` });
  assert.equal(once.body.reconciled, true);
});

test("a duplicate invoice: the same invoice posted twice in the ledger", () => {
  const r = run({ invoice: `${PO}\n${GRN}\n${INV}`, ledger: "Ledger USD: INV-5001 posted 110.00 | INV-5001 posted 110.00" });
  assert.equal(r.body.reconciled, false);
  const e = (r.body.exceptions as any[]).find((x) => x.code === "DUPLICATE_INVOICE");
  assert.ok(e);
  assert.equal(e.document, "ledger");
  assert.equal(e.line, 2);
  assert.equal(e.found, "2 postings");
});

test("a duplicate invoice: the same invoice supplied twice, or repeated under a new number", () => {
  const twice = run({ invoice: `${PO}\n${GRN}\n${INV}\n${INV}` });
  assert.equal(twice.body.reconciled, false);
  assert.ok(codes(twice.body).includes("DUPLICATE_INVOICE"));
  const renumbered = run({ invoice: `${PO}\n${GRN}\n${INV}\n${INV.replace("INV-5001", "INV-5002")}` });
  assert.ok(codes(renumbered.body).includes("DUPLICATE_INVOICE"));
  assert.match(String((renumbered.body.exceptions as any[])[0].message), /different number/);
});

test("a currency mismatch is reported and never converted", () => {
  const po = "PO-1001: USD | A100 Widget 10 @ 5.00 | B200 Gadget 4 @ 12.50 | tax 10%";
  const inv = "INV-5001: EUR | A100 Widget 10 @ 5.00 | B200 Gadget 4 @ 12.50 | subtotal 100.00 | tax 10% 10.00 | total 110.00";
  const r = run({ invoice: `${po}\n${GRN}\n${inv}` });
  assert.equal(r.body.reconciled, false);
  const e = (r.body.exceptions as any[]).find((x) => x.code === "CURRENCY_MISMATCH");
  assert.ok(e);
  assert.equal(e.expected, "USD");
  assert.equal(e.found, "EUR");
  assert.match(e.message, /no exchange rate/);
  assert.equal(r.body.discrepancy, null);
  assert.ok(!codes(r.body).includes("PRICE_MISMATCH"));
});

test("a partial receipt: billing within what was received is accepted and noted", () => {
  const grn = "GRN-77: A100 6 | B200 4";
  const inv = "INV-5002: A100 Widget 6 @ 5.00 | B200 Gadget 4 @ 12.50 | subtotal 80.00 | tax 10% 8.00 | total 88.00";
  const r = run({ invoice: `${PO}\n${grn}\n${inv}` });
  assert.equal(r.body.reconciled, true, JSON.stringify(r.body.exceptions));
  assert.ok((r.body.notes as string[]).some((n) => /Partial receipt: SKU A100 ordered 10, received 6, invoiced 6/.test(n)));
  // billing the full order against the partial receipt is not
  const full = run({ invoice: `${PO}\n${grn}\n${INV}` });
  assert.equal(full.body.reconciled, false);
  const e = (full.body.exceptions as any[]).find((x) => x.code === "QTY_NOT_RECEIVED");
  assert.equal(e.difference, "4");
  assert.equal(e.line, 1);
});

test("incomplete input gets a low-confidence 'not reconciled', never a match; only an empty request is refused", () => {
  for (const p of <Record<string, string>[]>[
    { invoice: "INV-5001", ledger: "AP" },
    { invoice: "Invoice INV-5001" },
    { invoice: INV },
    { invoice: `${PO}\n${GRN}` },
    { invoice: `${PO}\n${GRN}\nINV-5001: A100 Widget 10 @ five` },
  ]) {
    const r = run(p);
    assert.equal(r.status, 200, `${JSON.stringify(p)} -> ${r.status}`);
    assert.equal(r.body.reconciled, false, JSON.stringify(r.body));
    assert.ok(Number(r.body.confidence) <= 0.7);
    assert.ok(String(r.body.explanation).length > 0);
  }
  assert.ok(codes(run({ invoice: "INV-5001", ledger: "AP" }).body).includes("MISSING_DOCUMENT"));
  for (const p of <Record<string, string>[]>[{}, { invoice: "  ", question: "" }]) assert.equal(run(p).status, 400);
});

test("line items pair by description when there is no SKU, and an invoice line not on the order is flagged", () => {
  const po = "PO-3: Steel bolts M8 100 @ 0.20 | Washers 200 @ 0.05";
  const grn = "GRN-3: Steel bolts M8 100 | Washers 200";
  const inv = "INV-3: Steel bolts M8 100 @ 0.20 | Washers 200 @ 0.05 | Delivery pallet 1 @ 15.00 | subtotal 45.00 | total 45.00";
  const r = run({ invoice: `${po}\n${grn}\n${inv}` });
  assert.equal(r.body.reconciled, false);
  const e = (r.body.exceptions as any[]).find((x) => x.code === "LINE_NOT_ON_PO");
  assert.ok(e);
  assert.equal(e.line, 3);
  assert.ok(!codes(r.body).includes("PRICE_MISMATCH"));
});

test("discounts and line totals are checked in exact arithmetic", () => {
  const po = "PO-4: Z9 Paper 50 @ 4.00 less 10% | tax 5%";
  const grn = "GRN-4: Z9 50";
  const ok = run({ invoice: `${po}\n${grn}\nINV-4: Z9 Paper 50 @ 4.00 less 10% = 180.00 | subtotal 180.00 | tax 5% 9.00 | total 189.00` });
  assert.equal(ok.body.reconciled, true, JSON.stringify(ok.body.exceptions));
  const bad = run({ invoice: `${po}\n${grn}\nINV-4: Z9 Paper 50 @ 4.00 = 200.00 | subtotal 200.00 | tax 5% 10.00 | total 210.00` });
  assert.equal(bad.body.reconciled, false);
  assert.ok(codes(bad.body).includes("DISCOUNT_MISMATCH"));
});

test("ledger amount mismatch and missing entry are reported with the entry reference", () => {
  const base = `${PO}\n${GRN}\n${INV}`;
  const off = run({ invoice: base, ledger: "Ledger USD: INV-5001 posted 101.00" });
  const e = (off.body.exceptions as any[]).find((x) => x.code === "LEDGER_AMOUNT_MISMATCH");
  assert.ok(e);
  assert.equal(e.line, 1);
  assert.equal(e.difference, "9.00");
  const missing = run({ invoice: base, ledger: "Ledger: INV-9999 posted 110.00" });
  assert.ok(codes(missing.body).includes("NOT_IN_LEDGER"));
  const ok = run({ invoice: base, ledger: "Ledger USD: INV-5001 posted 110.00" });
  assert.equal(ok.body.reconciled, true, JSON.stringify(ok.body.exceptions));
});

test("a symbol-only plain-text invoice is reconciled against the ledger total, and free text is read only when unambiguous", () => {
  const r = run({ invoice: "Invoice INV-77 for total $250.00", ledger: "INV-77 posted $250.00" });
  assert.equal(r.status, 200);
  assert.equal(r.body.reconciled, true);
  const off = run({ invoice: "Invoice INV-77 for total $250.00", ledger: "INV-77 posted $205.00" });
  assert.equal(off.body.reconciled, false);
  assert.equal(off.body.discrepancy, 45);
  const amb = run({ invoice: "Invoice INV-77 covers 12.00 and 45.00 and 8.50", ledger: "INV-77 posted 65.50" });
  assert.equal(amb.status, 200);
  assert.equal(amb.body.reconciled, false);
});

test("unknown routes are refused and over-long parameters are truncated", () => {
  assert.equal(handle("/nope", {}).status, 404);
  assert.equal(run({ invoice: "x".repeat(20_001) }).status, 200);
});
