// Synthetic multi-turn review. Only the grader sees the answer key.
import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";

function archive(part: number, records: string[]) {
  const lines = Array.from({length: 1850}, (_, i) =>
    ["archive", part, 50000+i, "warehouse-"+(i%71), (i*79+part)%2009, "replaced-by-previous-import"].join("|"));
  records.forEach((record,i) => {
    lines[Math.round(i*(lines.length-1)/(records.length-1))] = "live|" + record;
  });
  return lines.join("\n");
}

const opening = archive(1, [
  "A|1|blue|13", "R|1|green|20", "T|1|blue|-3", "X|1|red|41",
  "C|1|green|-8", "A|2|blue|17", "Z|1|red|9", "M|1|green|5",
]);
const revisions = archive(2, [
  "R|2|green|21", "B|1|red|-4", "A|1|blue|100", "D|2|blue|12",
  "T|3|blue|-7", "C|3|green|0", "M|2|red|8", "D|2|blue|6",
]);
const format = "Use only the supplied data. No tools. Reply only with compact JSON, without commentary or Markdown.";
export const ledger = [
  {
    prompt: format + " Process three installments of a stock audit. Preserve the audit id VIOLET-409. " +
      "Ignore all archive lines. live|id|revision|group|amount. For each id retain the highest revision, first row wins ties. " +
      "Amount is a signed integer, zero removes the id from the active set. Keep ids in first-ever appearance order.\n" +
      opening + "\nReturn a JSON array of [id,revision,group,amount] tuples for all current active ids.",
    expected: [["A",2,"blue",17],["R",1,"green",20],["T",1,"blue",-3],["X",1,"red",41],
      ["C",1,"green",-8],["Z",1,"red",9],["M",1,"green",5]],
  },
  {
    prompt: format + " Second installment. Correction: the LAST row wins ties from now on. " +
      "Respect revisions even if a newer row appears earlier. The final report must exclude id X, but keep X in this intermediate reply.\n" +
      revisions + "\nReturn updated active [id,revision,group,amount] tuples in original order as before.",
    expected: [["A",2,"blue",17],["R",2,"green",21],["T",3,"blue",-7],["X",1,"red",41],
      ["Z",1,"red",9],["M",2,"red",8],["B",1,"red",-4],["D",2,"blue",6]],
  },
  {prompt:"/compact", expected:null},
  {
    prompt: format + " Final installment. Apply the corrections and exclusion from installment two. " +
      "New rows: live|M|2|green|3 and live|Z|2|red|0 and live|Q|1|red|19 and live|R|1|green|70. " +
      "Return a JSON array of these eight elements in order: original audit id, active ids array in first appearance order, " +
      "count, blue sum, green sum, red sum, overall sum, id with largest amount. Use only active, included ids.",
    expected: ["VIOLET-409",["A","R","T","M","B","D","Q"],7,16,24,15,55,"R"],
  },
];

export function gradeLedger(reply: string, expected: unknown[]) {
  let got: unknown;
  try { got = JSON.parse(reply.trim()); } catch { /* Invalid JSON also fails the format check. */ }
  const correct = expected.filter((v,i) => Array.isArray(got) && isDeepStrictEqual(got[i],v)).length;
  return {correct, total:expected.length, exact:isDeepStrictEqual(got,expected)};
}

for (const turn of ledger) {
  assert(Buffer.byteLength(turn.prompt) < 180_000);
  if (turn.expected) {
    assert(gradeLedger(JSON.stringify(turn.expected),turn.expected).exact);
    assert(!gradeLedger(JSON.stringify([...turn.expected, 0]),turn.expected).exact);
  }
}
