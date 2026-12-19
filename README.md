# Tally

A Telegraph miner for `INVOICE_LEDGER_RECONCILE_GENERAL`. It does a deterministic three-way match (purchase order,
goods receipt, invoice, plus an optional ledger posting) on the documents written in the request. It calls no outside
service and never fills in a missing figure.

The live intent has two string parameters, `invoice` and `ledger`, and one scored field, `reconciled` (bool);
`discrepancy` and `explanation` are off-chain. Documents therefore travel inside those strings, as text tables or JSON.

```
PO-1001: A100 Widget 10 @ 5.00 | B200 Gadget 4 @ 12.50 | tax 10%
GRN-77: A100 10 | B200 4
INV-5001: A100 Widget 10 @ 5.00 | B200 Gadget 4 @ 12.50 | subtotal 100.00 | tax 10% 10.00 | total 110.00
```

`GET /reconcile?invoice=...&ledger=...` (or `POST` with a JSON body). Reply: `reconciled`, `discrepancy`, `explanation`,
`exceptions[]` (code, document, line, item, expected, found, difference, message), plus `answer`, `confidence`, `reason`.

Checks: SKU or description pairing, quantity over ordered or over received, partial receipts, unit price, line and
header discounts, tax rate and tax rounding (header versus per-line), charges, subtotal and total, duplicate lines and
invoices, currency mismatch (no conversion), ledger amount and missing or repeated postings.

**Free-form questions.** `question` (aliases `query`, `text`) takes the whole question. Exact documents are read first,
then clean prose, and anything those cannot read gets a best-effort verdict from the figures in all fields: amounts are
paired by the words around them, each assumption is listed in `reason`, and `confidence` is 0.7 or lower.

**No refusals.** The validator counts a 4xx as no answer, so any request with text in it gets `200`. With nothing to
compare against, the reply is `reconciled: false` with a `MISSING_DOCUMENT` exception and confidence 0.3; `discrepancy`
is then the unmatched invoice amount (0 if there is none) and is `null` only for a currency mismatch. Only a completely
empty request is `400`. A best-effort pairing can be wrong on unusual wording, so read `confidence` and `reason`.

**Logging.** The first 300 characters of each parameter are logged. That is acceptable for synthetic test data; change it
before real invoices are sent.

`CONTRACT_OBLIGATION_AUDIT_GENERAL` is not served: its scored field is a compliance verdict, which needs a standard to
judge a contract against. Extracting dates and amounts is possible deterministically, but a verdict from it would be a guess.

```
npm install
npm test
npm run typecheck
npm start
```
Tests use synthetic documents only.
