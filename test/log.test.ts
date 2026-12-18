import assert from "node:assert/strict";
import { test } from "node:test";
import { parse } from "yaml";
import { readFileSync } from "node:fs";
import { requestLine } from "../src/log.ts";

test("request log line is greppable JSON with the fixed fields and no document text", () => {
  const line = requestLine({
    at: new Date("2026-12-17T04:30:00Z"),
    route: "/reconcile",
    query: new URLSearchParams({ invoice: "1450 chars" }),
    status: 422,
    error: "incomplete_input",
    ms: 3.4,
    ip: "13.237.89.59",
  });
  assert.ok(line.startsWith("req {") && !line.includes("\n"));
  assert.deepEqual(JSON.parse(line.slice(4)), {
    ts: "2026-12-17T04:30:00.000Z",
    route: "/reconcile",
    query: { invoice: "1450 chars" },
    status: 422,
    error: "incomplete_input",
    ms: 3,
    ip: "13.237.89.59",
  });
});

test("tally.yaml maps the intent to /reconcile and the signal fields to answer, confidence and reason", () => {
  const y = parse(readFileSync(new URL("../tally.yaml", import.meta.url), "utf8"));
  assert.deepEqual(y.semantics.signal_mapping, { label_field: "answer", confidence_field: "confidence", reason_field: "reason" });
  assert.deepEqual(y.semantics.supported_intents, ["INVOICE_LEDGER_RECONCILE_GENERAL"]);
  const m = y.intent_mapping.INVOICE_LEDGER_RECONCILE_GENERAL;
  assert.equal(m.endpoint, "/reconcile");
  assert.deepEqual(Object.keys(m.output), ["reconciled", "discrepancy", "explanation"]);
  assert.deepEqual(Object.keys(m.input), ["invoice", "ledger", "question"]);
});
