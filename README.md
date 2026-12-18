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
Refusals are `422 incomplete_input` (what is missing) or `422 unreadable_*`, never a guess.

Checks: SKU or description pairing, quantity over ordered or over received, partial receipts, unit price, line and
header discounts, tax rate and tax rounding (header versus per-line), charges, subtotal and total, duplicate lines and
invoices, currency mismatch (no conversion), ledger amount and missing or repeated postings.

**Free-form questions.** `question` (aliases `query`, `text`) takes the whole question, for example
"Invoice INV-1001 for $5,000.00 against ledger entry showing $4,850.00" or "Invoice #A-77 total EUR 1,210 incl. 21% VAT;
PO-55 approved 1,000 net". Structured or tabular `invoice`/`ledger` parameters are used first; if they lack figures the
prose is read. Only figures written in the sentence are used; the one derivation is a VAT gross-up from a rate the
sentence states. One figure, none, alternative amounts, or a VAT basis with no rate are refused with `422`.

**Known risk.** The live intent describes its parameters only as "Invoice number or reference" and "Ledger or account", with
no sample inputs published. A request that gives just an invoice number and a ledger name carries no figures, so Tally
refuses it (`422 incomplete_input`, with a `message` saying nothing was compared) and returns no `reconciled` value.
It will not answer `reconciled:false`, because that would claim a mismatch that was never checked. If the judge's
requests are of that kind, they will score as refusals.

`CONTRACT_OBLIGATION_AUDIT_GENERAL` is not served: its scored field is a compliance verdict, which needs a standard to
judge a contract against. Extracting dates and amounts is possible deterministically, but a verdict from it would be a guess.

```
npm install
npm test
npm run typecheck
npm start
```
Tests use synthetic documents only.
