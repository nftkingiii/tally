// Deterministic three-way match: purchase order, goods receipt and invoice, plus an optional ledger posting.
// Every figure compared comes from the supplied documents; arithmetic is exact (src/decimal.ts) and money is
// rounded half away from zero to the currency's minor unit only where a document itself states a rounded amount.
import { HttpError } from "./core.ts";
import { Dec, minorUnits } from "./decimal.ts";
import { normDesc, type Bundle, type Doc, type Entry, type Line } from "./parse.ts";

export interface Exception {
  code: string;
  document: string;
  line?: number;
  item?: string;
  expected?: string;
  found?: string;
  difference?: string;
  message: string;
}

export interface Result {
  reconciled: boolean;
  discrepancy: number | null;
  explanation: string;
  currency: string | null;
  invoice_ref: string | null;
  match_type: string;
  invoice_total: string | null;
  expected_total: string | null;
  exception_count: number;
  exceptions: Exception[];
  notes: string[];
  documents: { purchase_order: string | null; receipts: string[]; invoice: string | null; ledger_entries: number };
  input_form: "structured" | "free-text";
  line_level: boolean;
}

const DOLLARS = new Set(["USD", "CAD", "AUD", "NZD", "SGD", "HKD", "MXN", "TWD"]);
const YEN = new Set(["JPY", "CNY"]);
const refKey = (r: string | undefined) => (r ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");

const docName = (d: Doc): string =>
  ({ po: "purchase order", receipt: "goods receipt", invoice: "invoice" })[d.kind] + (d.ref ? ` ${d.ref}` : "");

const itemName = (l: Line): string => (l.sku ? `SKU ${l.sku}` : `"${l.desc || l.label}"`);

function lineNet(l: Line): Dec | undefined {
  if (!l.price) return undefined;
  const gross = l.qty.mul(l.price);
  const disc = l.discPct ? gross.pct(l.discPct) : (l.discAmt ?? Dec.ZERO);
  return gross.sub(disc);
}

/** Find the one line on `pool` that carries the same SKU, or failing that the same description. */
function findLine(l: Line, pool: Line[]): Line | undefined {
  if (l.sku) {
    const bySku = pool.filter((p) => p.sku === l.sku);
    if (bySku.length) return bySku[0];
  }
  const want = normDesc(l.desc || l.label);
  const full = normDesc(l.label);
  return pool.find((p) => {
    const d = normDesc(p.desc || p.label);
    return (want && (d === want || normDesc(p.label) === want)) || normDesc(p.label) === full;
  });
}

function lineSignature(d: Doc): string {
  return d.lines.map((l) => `${l.sku ?? normDesc(l.desc)}:${l.qty}:${l.price ?? ""}`).join("|") + `#${d.total ?? ""}`;
}

export function reconcile(b: Bundle): Result {
  // ---------- completeness ----------
  const inv = b.invoices[0];
  if (!inv || (inv.lines.length === 0 && inv.total === undefined && inv.subtotal === undefined)) {
    throw new HttpError(422, "incomplete_input", {
      message: "Refused, not reconciled and not unreconciled: the request names an invoice but does not contain its figures, so there is nothing to compare. No result was produced.",
      missing: ["invoice lines or invoice total"],
      hint: "Tally reconciles only the figures written in the request. Send the invoice lines (A100 10 @ 5.00) or its total, not just its number.",
    });
  }
  const ledgerAmounts = b.entries.filter((e) => e.amount !== undefined);
  if (b.pos.length === 0 && ledgerAmounts.length === 0) {
    throw new HttpError(422, "incomplete_input", {
      missing: [b.receipts.length ? "purchase order (prices to check the invoice against)" : "purchase order, goods receipt or ledger amount to reconcile against"],
      hint: "Send the purchase order (and goods receipt) or the ledger posting in the ledger parameter.",
    });
  }
  if (b.pos.length > 1) throw new HttpError(422, "multiple_purchase_orders", { count: b.pos.length, hint: "send one purchase order per request" });
  const po = b.pos[0];
  if (po && inv.lines.length > 0 && po.lines.length === 0 && po.total === undefined) {
    throw new HttpError(422, "incomplete_input", { missing: ["purchase order lines or total"] });
  }

  const ex: Exception[] = [];
  const notes = [...b.notes];
  const add = (e: Exception) => ex.push(e);

  // ---------- duplicate invoices in the request ----------
  for (const other of b.invoices.slice(1)) {
    const sameRef = inv.ref && other.ref && refKey(inv.ref) === refKey(other.ref);
    const sameContent = lineSignature(inv) === lineSignature(other);
    if (!sameRef && !sameContent) {
      throw new HttpError(422, "multiple_invoices", { hint: "send one invoice per request; a second copy is reported as a duplicate" });
    }
    add({
      code: "DUPLICATE_INVOICE",
      document: docName(other),
      expected: "one invoice",
      found: sameRef ? `invoice ${other.ref} supplied twice` : `invoice ${other.ref ?? "(no number)"} repeats the lines and total of ${inv.ref ?? "the first invoice"}`,
      message: sameRef
        ? `Invoice ${inv.ref} appears twice; paying both would pay the same bill twice.`
        : `Invoice ${other.ref ?? "(no number)"} carries the same lines and total as ${inv.ref ?? "the first invoice"}; it is a likely duplicate under a different number.`,
    });
  }

  // ---------- currency ----------
  const docs: Doc[] = [inv, ...(po ? [po] : []), ...b.receipts];
  const currencyOf = new Map<string, Set<string>>();
  for (const d of docs) {
    if (d.codes.size > 1) {
      add({
        code: "CURRENCY_MISMATCH",
        document: docName(d),
        found: [...d.codes].join(", "),
        message: `The ${docName(d)} mixes currencies (${[...d.codes].join(", ")}).`,
      });
    }
    currencyOf.set(docName(d), d.codes);
  }
  const ledgerCodes = new Set(b.entries.flatMap((e) => [...e.codes]));
  if (ledgerCodes.size) currencyOf.set("ledger", ledgerCodes);
  const invCode = inv.codes.size === 1 ? [...inv.codes][0]! : undefined;
  let crossMoney = true;
  const checkAgainst = (name: string, codes: Set<string>, symbols: Set<string>) => {
    if (name === docName(inv)) return;
    const code = codes.size === 1 ? [...codes][0]! : undefined;
    let clash = false;
    if (invCode && code && invCode !== code) clash = true;
    if (invCode && !code && symbols.has("$") && !DOLLARS.has(invCode)) clash = true;
    if (invCode && !code && symbols.has("¥") && !YEN.has(invCode)) clash = true;
    if (!invCode && code && inv.symbols.has("$") && !DOLLARS.has(code)) clash = true;
    if (!invCode && code && inv.symbols.has("¥") && !YEN.has(code)) clash = true;
    if (!clash) return;
    crossMoney = false;
    add({
      code: "CURRENCY_MISMATCH",
      document: docName(inv),
      expected: code ?? [...symbols].join(""),
      found: invCode ?? [...inv.symbols].join(""),
      message: `The invoice is in ${invCode ?? [...inv.symbols].join("")} but the ${name} is in ${code ?? [...symbols].join("")}; amounts in different currencies are not compared, and no exchange rate is applied.`,
    });
  };
  for (const d of docs) checkAgainst(docName(d), d.codes, d.symbols);
  if (b.entries.length) {
    checkAgainst("ledger", ledgerCodes, new Set(b.entries.flatMap((e) => [...e.symbols])));
  }
  const currency = invCode ?? (po && po.codes.size === 1 ? [...po.codes][0]! : undefined) ?? (ledgerCodes.size === 1 ? [...ledgerCodes][0]! : undefined);
  const dp = minorUnits(currency);
  const fmt = (d: Dec) => d.toFixed(Math.max(dp, Math.min(d.s, 6)));
  const amt = (d: Dec) => `${currency ? currency + " " : ""}${fmt(d)}`;
  if (!currency) notes.push(`No currency code is written in the documents; amounts are compared as plain numbers to ${dp} decimal places.`);

  // ---------- invoice arithmetic ----------
  const priced = inv.lines.filter((l) => l.price);
  const lineLevel = priced.length > 0;
  let computedSubtotal: Dec | undefined;
  const lineAmounts = new Map<Line, Dec>();
  if (lineLevel) {
    computedSubtotal = Dec.ZERO;
    for (const l of inv.lines) {
      const net = lineNet(l);
      if (!net) {
        add({ code: "LINE_PRICE_MISSING", document: docName(inv), line: l.no, item: itemName(l), message: `Invoice line ${l.no} (${itemName(l)}) has no unit price.` });
        continue;
      }
      const rounded = net.round(dp);
      if (l.total && !l.total.eq(rounded)) {
        add({
          code: "LINE_TOTAL_MISMATCH",
          document: docName(inv),
          line: l.no,
          item: itemName(l),
          expected: fmt(rounded),
          found: fmt(l.total),
          difference: fmt(l.total.sub(rounded)),
          message: `Invoice line ${l.no} (${itemName(l)}) states ${amt(l.total)} but ${l.qty} × ${fmt(l.price!)}${l.discPct ? ` less ${l.discPct}%` : l.discAmt ? ` less ${fmt(l.discAmt)}` : ""} is ${amt(rounded)}.`,
        });
      }
      lineAmounts.set(l, rounded);
      computedSubtotal = computedSubtotal.add(rounded);
    }
    if (inv.subtotal && !inv.subtotal.eq(computedSubtotal)) {
      add({
        code: "SUBTOTAL_MISMATCH",
        document: docName(inv),
        expected: fmt(computedSubtotal),
        found: fmt(inv.subtotal),
        difference: fmt(inv.subtotal.sub(computedSubtotal)),
        message: `The invoice subtotal ${amt(inv.subtotal)} does not equal the sum of its lines, ${amt(computedSubtotal)}.`,
      });
    }
  }
  const headerDiscount = (doc: Doc, sub: Dec): Dec => (doc.discPct ? sub.pct(doc.discPct).round(dp) : (doc.discAmt ?? Dec.ZERO));
  const invSub = inv.subtotal ?? computedSubtotal;
  const invBase = invSub ? invSub.sub(headerDiscount(inv, invSub)) : undefined;
  let taxMethod: "header" | "line" = "header";
  const lineTax = (amounts: Dec[], rate: Dec) => amounts.reduce((s, a) => s.add(a.pct(rate).round(dp)), Dec.ZERO);
  if (inv.taxRate && invBase) {
    const headerTax = invBase.pct(inv.taxRate).round(dp);
    if (inv.tax && !inv.tax.eq(headerTax)) {
      const perLine = !inv.discPct && !inv.discAmt && lineLevel ? lineTax([...lineAmounts.values()], inv.taxRate) : undefined;
      if (perLine && inv.tax.eq(perLine)) {
        taxMethod = "line";
        notes.push(
          `Tax rounding: the invoice tax ${amt(inv.tax)} is ${inv.taxRate}% rounded line by line; rounding the subtotal once gives ${amt(headerTax)}. The ${fmt(inv.tax.sub(headerTax).abs())} difference comes only from where the rounding is done, so it is accepted.`,
        );
      } else {
        add({
          code: "TAX_MISMATCH",
          document: docName(inv),
          expected: fmt(headerTax),
          found: fmt(inv.tax),
          difference: fmt(inv.tax.sub(headerTax)),
          message: `The invoice states tax of ${amt(inv.tax)}, but ${inv.taxRate}% of ${amt(invBase)} is ${amt(headerTax)}${perLine ? ` (${amt(perLine)} if rounded line by line)` : ""}.`,
        });
      }
    }
  }
  const invTax = inv.tax ?? (inv.taxRate && invBase ? invBase.pct(inv.taxRate).round(dp) : Dec.ZERO);
  const sumCharges = (d: Doc) => d.charges.reduce((s, c) => s.add(c.amount), Dec.ZERO);
  let invoiceTotal: Dec | undefined = inv.total;
  if (invBase) {
    const arithmetic = invBase.add(invTax).add(sumCharges(inv));
    if (inv.total && !inv.total.eq(arithmetic)) {
      add({
        code: "TOTAL_MISMATCH",
        document: docName(inv),
        expected: fmt(arithmetic),
        found: fmt(inv.total),
        difference: fmt(inv.total.sub(arithmetic)),
        message: `The invoice total ${amt(inv.total)} does not equal subtotal${inv.discPct || inv.discAmt ? " less discount" : ""} plus tax${inv.charges.length ? " plus charges" : ""}, ${amt(arithmetic)}.`,
      });
    }
    invoiceTotal ??= arithmetic;
  }

  // ---------- invoice against purchase order and receipts ----------
  let expectedTotal: Dec | undefined;
  const hasReceipts = b.receipts.length > 0;
  if (po) {
    const seen = new Map<string, Line>();
    for (const p of po.lines) {
      const k = p.sku ?? normDesc(p.desc || p.label);
      if (seen.has(k)) add({ code: "DUPLICATE_LINE", document: docName(po), line: p.no, item: itemName(p), message: `Purchase order lines ${seen.get(k)!.no} and ${p.no} are the same item (${itemName(p)}); quantities were not merged.` });
      else seen.set(k, p);
    }
    // received quantity per purchase-order line, summed over every receipt
    const received = new Map<Line, Dec>();
    for (const r of b.receipts) {
      for (const rl of r.lines) {
        const p = findLine(rl, po.lines);
        if (!p) {
          notes.push(`The ${docName(r)} line ${rl.no} (${itemName(rl)}) is not on the purchase order.`);
          continue;
        }
        received.set(p, (received.get(p) ?? Dec.ZERO).add(rl.qty));
      }
    }
    if (lineLevel) {
      const invoiced = new Map<Line, Dec>();
      const firstInvLine = new Map<Line, Line>();
      let expectedSub = Dec.ZERO;
      const expectedLineAmounts: Dec[] = [];
      let missingPoPrice = false;
      for (const l of inv.lines) {
        const p = findLine(l, po.lines);
        if (!p) {
          add({
            code: "LINE_NOT_ON_PO",
            document: docName(inv),
            line: l.no,
            item: itemName(l),
            found: lineAmounts.get(l) ? fmt(lineAmounts.get(l)!) : undefined,
            message: `Invoice line ${l.no} (${itemName(l)}) matches no purchase order line by SKU or description.`,
          });
          continue;
        }
        if (firstInvLine.has(p)) {
          add({
            code: "DUPLICATE_LINE",
            document: docName(inv),
            line: l.no,
            item: itemName(l),
            message: `Invoice lines ${firstInvLine.get(p)!.no} and ${l.no} both bill ${itemName(p)} (purchase order line ${p.no}).`,
          });
        } else firstInvLine.set(p, l);
        const before = invoiced.get(p) ?? Dec.ZERO;
        invoiced.set(p, before.add(l.qty));
        if (p.price && l.price && crossMoney && !p.price.eq(l.price)) {
          const diff = l.price.sub(p.price);
          add({
            code: "PRICE_MISMATCH",
            document: docName(inv),
            line: l.no,
            item: itemName(l),
            expected: fmt(p.price),
            found: fmt(l.price),
            difference: fmt(diff),
            message: `Invoice line ${l.no} (${itemName(l)}) bills ${amt(l.price)} a unit; purchase order line ${p.no} agreed ${amt(p.price)} (${diff.sign() > 0 ? "+" : ""}${fmt(diff)} a unit, ${fmt(diff.mul(l.qty))} on ${l.qty}).`,
          });
        }
        const pd = p.discPct ?? Dec.ZERO;
        const ld = l.discPct ?? Dec.ZERO;
        if (!pd.eq(ld)) {
          add({
            code: "DISCOUNT_MISMATCH",
            document: docName(inv),
            line: l.no,
            item: itemName(l),
            expected: `${pd}%`,
            found: `${ld}%`,
            message: `Invoice line ${l.no} (${itemName(l)}) applies a ${ld}% discount; purchase order line ${p.no} has ${pd}%.`,
          });
        }
        const pa = p.discAmt ?? Dec.ZERO;
        const la = l.discAmt ?? Dec.ZERO;
        if (crossMoney && !pa.eq(la) && !(p.discPct || l.discPct)) {
          add({
            code: "DISCOUNT_MISMATCH",
            document: docName(inv),
            line: l.no,
            item: itemName(l),
            expected: fmt(pa),
            found: fmt(la),
            message: `Invoice line ${l.no} (${itemName(l)}) takes a discount of ${amt(la)}; purchase order line ${p.no} has ${amt(pa)}.`,
          });
        }
        // the quantity this invoice line may bill: not past what was ordered, nor past what was received
        let cap = p.qty.sub(before);
        if (hasReceipts) {
          const rec = (received.get(p) ?? Dec.ZERO).sub(before);
          if (rec.cmp(cap) < 0) cap = rec;
        }
        if (cap.sign() < 0) cap = Dec.ZERO;
        const ok = l.qty.cmp(cap) <= 0 ? l.qty : cap;
        if (!p.price) missingPoPrice = true;
        else {
          const gross = ok.mul(p.price);
          const net = gross.sub(p.discPct ? gross.pct(p.discPct) : (p.discAmt ?? Dec.ZERO)).round(dp);
          expectedSub = expectedSub.add(net);
          expectedLineAmounts.push(net);
        }
      }
      for (const p of po.lines) {
        const q = invoiced.get(p) ?? Dec.ZERO;
        const rec = received.get(p);
        const l = firstInvLine.get(p);
        if (q.cmp(p.qty) > 0) {
          add({
            code: "QTY_OVER_ORDERED",
            document: docName(inv),
            line: l?.no,
            item: itemName(p),
            expected: p.qty.toString(),
            found: q.toString(),
            difference: q.sub(p.qty).toString(),
            message: `The invoice bills ${q} of ${itemName(p)} (line ${l?.no}); purchase order line ${p.no} ordered ${p.qty}.`,
          });
        }
        if (hasReceipts) {
          const r = rec ?? Dec.ZERO;
          if (q.cmp(r) > 0) {
            add({
              code: "QTY_NOT_RECEIVED",
              document: docName(inv),
              line: l?.no,
              item: itemName(p),
              expected: r.toString(),
              found: q.toString(),
              difference: q.sub(r).toString(),
              message: `The invoice bills ${q} of ${itemName(p)} (line ${l?.no}) but the goods receipt shows ${r} received: ${q.sub(r)} short${p.price && crossMoney ? `, ${amt(q.sub(r).mul(p.price))} at the order price` : ""}.`,
            });
          }
          if (r.cmp(p.qty) < 0) {
            notes.push(`Partial receipt: ${itemName(p)} ordered ${p.qty}, received ${r}, invoiced ${q}${q.cmp(r) <= 0 ? " (billing does not exceed what was received)" : ""}.`);
          } else if (r.cmp(p.qty) > 0) {
            notes.push(`Over-receipt: ${itemName(p)} ordered ${p.qty} but ${r} received.`);
          }
        }
        if (q.isZero() && !(hasReceipts && (rec ?? Dec.ZERO).isZero())) notes.push(`Purchase order line ${p.no} (${itemName(p)}) is not billed on this invoice.`);
      }
      if (crossMoney && !missingPoPrice) {
        // header discount, tax and charges as the purchase order sets them
        const poDiscount = po.discPct ? expectedSub.pct(po.discPct).round(dp) : (po.discAmt ?? Dec.ZERO);
        if ((po.discPct || inv.discPct) && !(po.discPct ?? Dec.ZERO).eq(inv.discPct ?? Dec.ZERO)) {
          add({ code: "DISCOUNT_MISMATCH", document: docName(inv), expected: `${po.discPct ?? 0}%`, found: `${inv.discPct ?? 0}%`, message: `The invoice applies a header discount of ${inv.discPct ?? 0}%; the purchase order has ${po.discPct ?? 0}%.` });
        }
        const base = expectedSub.sub(poDiscount);
        let expTax: Dec;
        if (po.taxRate && inv.taxRate && !po.taxRate.eq(inv.taxRate)) {
          add({ code: "TAX_RATE_MISMATCH", document: docName(inv), expected: `${po.taxRate}%`, found: `${inv.taxRate}%`, message: `The invoice charges tax at ${inv.taxRate}%; the purchase order sets ${po.taxRate}%.` });
        }
        const rate = po.taxRate ?? inv.taxRate;
        if (rate) {
          expTax = taxMethod === "line" && !po.discPct && !po.discAmt ? lineTax(expectedLineAmounts, rate) : base.pct(rate).round(dp);
          if (!po.taxRate) notes.push(`The purchase order gives no tax rate; the invoice's ${rate}% was applied to the expected amount.`);
        } else {
          expTax = inv.tax ?? Dec.ZERO;
          if (inv.tax) notes.push("No tax rate is given in any document, so the invoice's tax amount is taken as written and not checked.");
        }
        let expCharges = Dec.ZERO;
        for (const c of inv.charges) {
          const pc = po.charges.find((x) => x.label === c.label);
          if (!pc) {
            add({ code: "CHARGE_NOT_ON_PO", document: docName(inv), item: c.label, found: fmt(c.amount), message: `The invoice adds a ${c.label} charge of ${amt(c.amount)} that the purchase order does not provide for.` });
          } else {
            expCharges = expCharges.add(pc.amount);
            if (!pc.amount.eq(c.amount)) add({ code: "CHARGE_MISMATCH", document: docName(inv), item: c.label, expected: fmt(pc.amount), found: fmt(c.amount), difference: fmt(c.amount.sub(pc.amount)), message: `The invoice ${c.label} charge is ${amt(c.amount)}; the purchase order sets ${amt(pc.amount)}.` });
          }
        }
        expectedTotal = base.add(expTax).add(expCharges);
      } else if (missingPoPrice) {
        notes.push("The purchase order carries no prices, so only quantities were matched.");
      }
    } else if (crossMoney) {
      // invoice gives only a total: compare against the order (or what was received) priced at the order
      notes.push("The invoice lists no lines, so it was compared with the purchase order at total level.");
      let sub = Dec.ZERO;
      let priceable = po.lines.length > 0;
      for (const p of po.lines) {
        if (!p.price) {
          priceable = false;
          break;
        }
        let q = p.qty;
        if (hasReceipts) {
          const r = received.get(p) ?? Dec.ZERO;
          if (r.cmp(q) < 0) {
            q = r;
            notes.push(`Partial receipt: ${itemName(p)} ordered ${p.qty}, received ${r}; the expected amount uses ${r}.`);
          }
        }
        const gross = q.mul(p.price);
        sub = sub.add(gross.sub(p.discPct ? gross.pct(p.discPct) : (p.discAmt ?? Dec.ZERO)).round(dp));
      }
      if (priceable) {
        const base = sub.sub(po.discPct ? sub.pct(po.discPct).round(dp) : (po.discAmt ?? Dec.ZERO));
        const rate = po.taxRate ?? inv.taxRate;
        expectedTotal = base.add(rate ? base.pct(rate).round(dp) : Dec.ZERO).add(sumCharges(po));
      } else if (po.total && !hasReceipts) expectedTotal = po.total;
    }
  }

  // ---------- ledger ----------
  const invKey = refKey(inv.ref);
  let ledgerUsed: Entry | undefined;
  if (b.entries.length) {
    const byRef = invKey ? b.entries.filter((e) => e.ref && refKey(e.ref) === invKey) : [];
    const unref = b.entries.filter((e) => !e.ref);
    const considered = byRef.length ? byRef : invKey && b.entries.some((e) => e.ref) ? [] : unref;
    if (considered.length === 0 && b.entries.some((e) => e.ref)) {
      add({
        code: "NOT_IN_LEDGER",
        document: "ledger",
        expected: inv.ref,
        found: [...new Set(b.entries.map((e) => e.ref).filter(Boolean))].join(", "),
        message: `The ledger holds no entry for invoice ${inv.ref}; it lists ${[...new Set(b.entries.map((e) => e.ref).filter(Boolean))].join(", ")}.`,
      });
    }
    if (considered.length > 1) {
      add({
        code: "DUPLICATE_INVOICE",
        document: "ledger",
        line: considered[1]!.no,
        expected: "1 posting",
        found: `${considered.length} postings`,
        message: `Invoice ${inv.ref ?? ""} is posted ${considered.length} times in the ledger (entries ${considered.map((e) => e.no).join(", ")}${considered.every((e) => e.amount && considered[0]!.amount && e.amount.eq(considered[0]!.amount)) ? `, each ${amt(considered[0]!.amount!)}` : ""}); it would be paid more than once.`.replace("Invoice  is", "The invoice is"),
      });
    }
    ledgerUsed = considered.find((e) => e.amount);
    if (ledgerUsed && invoiceTotal && crossMoney && !ledgerUsed.amount!.eq(invoiceTotal)) {
      add({
        code: "LEDGER_AMOUNT_MISMATCH",
        document: "ledger",
        line: ledgerUsed.no,
        expected: fmt(invoiceTotal),
        found: fmt(ledgerUsed.amount!),
        difference: fmt(invoiceTotal.sub(ledgerUsed.amount!)),
        message: `Ledger entry ${ledgerUsed.no} posts ${amt(ledgerUsed.amount!)} for invoice ${inv.ref ?? ""} but the invoice total is ${amt(invoiceTotal)}.`.replace("invoice  but", "the invoice but"),
      });
    }
    if (!po && !ledgerUsed) {
      throw new HttpError(422, "incomplete_input", { missing: [`ledger amount for invoice ${inv.ref ?? ""}`.trim()], hint: "the ledger entries carry no amount to reconcile against" });
    }
  }
  if (!po && ledgerUsed) expectedTotal = ledgerUsed.amount;

  // ---------- verdict ----------
  let discrepancy: Dec | undefined;
  if (crossMoney && invoiceTotal && expectedTotal) {
    discrepancy = invoiceTotal.sub(expectedTotal);
    if (!discrepancy.isZero() && !ex.some((e) => e.difference !== undefined || e.code === "LINE_NOT_ON_PO" || e.code === "CHARGE_NOT_ON_PO")) {
      add({
        code: "AMOUNT_DIFFERS",
        document: docName(inv),
        expected: fmt(expectedTotal),
        found: fmt(invoiceTotal),
        difference: fmt(discrepancy),
        message: `The invoice total ${amt(invoiceTotal)} differs from the expected ${amt(expectedTotal)}.`,
      });
    }
  }
  if (po && lineLevel && !expectedTotal && crossMoney) notes.push("No expected total could be priced from the purchase order.");

  const reconciled = ex.length === 0 && (discrepancy === undefined || discrepancy.isZero());
  const parts = [po ? "purchase order" : null, hasReceipts ? (b.receipts.length > 1 ? `${b.receipts.length} goods receipts` : "goods receipt") : null, b.entries.length ? "ledger" : null].filter(Boolean);
  const matchType = po && hasReceipts ? `three-way (invoice, purchase order, goods receipt${b.entries.length ? ", plus ledger" : ""})` : `two-way (invoice and ${parts.join(" and ")})`;

  let explanation: string;
  const name = inv.ref ? `Invoice ${inv.ref}` : "The invoice";
  if (reconciled) {
    explanation = `${name}${invoiceTotal ? ` (${amt(invoiceTotal)})` : ""} agrees with the ${parts.join(", ")}${lineLevel && po ? ` on all ${inv.lines.length} line${inv.lines.length === 1 ? "" : "s"}` : ""}${inv.taxRate ? `, the ${inv.taxRate}% tax` : ""} and the total.`;
  } else {
    const diff = discrepancy && !discrepancy.isZero() ? ` The invoice is ${discrepancy.sign() > 0 ? "over" : "under"} the expected ${amt(expectedTotal!)} by ${amt(discrepancy.abs())}.` : "";
    explanation = `${name} does not reconcile: ${ex.length} exception${ex.length === 1 ? "" : "s"}. ${ex.map((e) => e.message).join(" ")}${diff}`;
  }
  if (notes.length) explanation += ` Notes: ${notes.join(" ")}`;

  return {
    reconciled,
    discrepancy: discrepancy ? Number(discrepancy.toFixed(Math.min(6, Math.max(dp, discrepancy.s)))) : reconciled ? 0 : null,
    explanation,
    currency: currency ?? null,
    invoice_ref: inv.ref ?? null,
    match_type: matchType,
    invoice_total: invoiceTotal ? fmt(invoiceTotal) : null,
    expected_total: expectedTotal ? fmt(expectedTotal) : null,
    exception_count: ex.length,
    exceptions: ex,
    notes,
    documents: {
      purchase_order: po ? (po.ref ?? "(unnumbered)") : null,
      receipts: b.receipts.map((r) => r.ref ?? "(unnumbered)"),
      invoice: inv.ref ?? null,
      ledger_entries: b.entries.length,
    },
    input_form: b.freeText ? "free-text" : "structured",
    line_level: lineLevel && Boolean(po),
  };
}
