import { test } from "node:test";
import assert from "node:assert/strict";
import { splitItems } from "../dist/items.js";

test("headings split a brief into items, text above them is shared", () => {
  const r = splitItems("Context for all.\n\n## Billing rounding\nTicket A\n### detail\nmore\n## Lisbon office\nTicket B\n");
  assert.equal(r.shared, "Context for all.");
  assert.deepEqual(r.items, [
    { title: "Billing rounding", detail: "Ticket A\n### detail\nmore" },
    { title: "Lisbon office", detail: "Ticket B" },
  ]);
});

test("a file without headings is not a brief in items", () => {
  assert.deepEqual(splitItems("just notes\n# Title\n").items, []);
});
