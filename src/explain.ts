// A plain-language answer, a confidence and the reason for it, added to every successful reply.
// tally.yaml points the node's signal mapping at these three fields (label -> answer, confidence -> confidence,
// reason -> reason). Nothing here changes a value: every sentence is built from fields already in the body.
type Body = Record<string, unknown>;

export function explain(path: string, b: Body): { answer: string; confidence: number; reason: string } {
  if (path !== "/reconcile") return { answer: "", confidence: 0, reason: "" };
  const n = Number(b.exception_count ?? 0);
  const list = (b.exceptions as { message: string }[] | undefined) ?? [];
  const priced = b.line_level === true;
  const answer = b.reconciled
    ? `Reconciled: ${String(b.explanation).replace(/ Notes: .*$/, "")}`
    : `Not reconciled: ${n} exception${n === 1 ? "" : "s"}. ${list.map((e) => e.message).join(" ")}`.trim();
  if (b.best_effort) {
    const made = (b.assumptions as string[]).join(" ");
    return {
      answer,
      confidence: Number(b.confidence_hint),
      reason: `The documents could not be read line by line, so this is a ${String(b.match_type)} of the figures written in the request, using exact decimal arithmetic, no outside data and no exchange rate. ${made ? `Assumptions: ${made}` : "Amounts were paired by the words around them."}`,
    };
  }
  return {
    answer,
    // Arithmetic on the supplied figures is exact; confidence is lower only where the match rests on a
    // description rather than a SKU, or on a total-level comparison with no invoice lines.
    confidence: priced ? 0.98 : 0.9,
    reason: `Deterministic ${String(b.match_type)} on the documents in the request: lines paired by SKU or description, quantities, unit prices, discounts, tax and totals computed in exact decimal arithmetic and compared to the currency's minor unit, currency codes compared without any exchange rate. No outside data was used and no missing figure was assumed.`,
  };
}
