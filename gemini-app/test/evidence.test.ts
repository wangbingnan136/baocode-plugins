import { test, expect } from "bun:test";
import { Feed } from "../src/feed";
import { Message } from "../src/proto";
import { readReply } from "../src/reply";
import { encode, type Fields } from "./fake_gemini";

function call(id: string, name = "fetch", source = "custom_local_mcp__fetch"): Fields[number] {
  // The App saved the same flag 4=1 for the denied Fetch and three successful operations.
  return [31, [[1, [[1, name], [4, 1], [8, [[1, [[1, source], [2, name]]]]], [10, id]]]]];
}
function replay(...snapshots: Fields[]) {
  const events: any[] = [];
  const emit = new Proxy({}, {get: (_, k) => (...a: any[]) => events.push([k,...a])});
  const feed = new Feed(emit as any,"probe","图片");
  for(const fields of snapshots) feed.update(0,readReply(new Message(encode(fields))));
  feed.close(true);
  return events.filter(([k])=>k==="itemUpserted").map(([, ,item])=>item);
}
test("the captured Fetch refusal and an unverified success never become successful tool results", () => {
  for (const text of ["Refused to fetch", "成功"]) {
    const final: Fields = [call("1"),[3,text],[32,2]];
    for (const items of [replay(final),replay([call("1")],final)]) {
      expect(items.filter(i=>i.t==="tool" || i.t==="terminal")).toHaveLength(0);
      expect(items.filter(i=>i.t==="notice" && i.text.includes("fetch") && i.text.includes("未确认"))).toHaveLength(1);
    }
  }
});
test("anonymous, simultaneous and differently scoped calls cannot overwrite each other", () => {
  const fields:Fields = [call(""),call(""),call("same","read","a"),call("same","read","b")];
  const items = replay(fields,[...fields,[32,2]]);
  expect(items.filter(i=>i.t==="notice" && i.text.includes("未确认"))).toHaveLength(4);
});
test("an unverified native helper result is not reported as a successful command", () => {
  const items=replay([[31,[[11,[[1,"worker"],[2,"worker-1"],[3,[[14,1]]]]]]],[32,2]]);
  expect(items.some(i=>i.status==="succeeded")).toBe(false);
  expect(items.some(i=>i.t==="notice" && i.text.includes("worker"))).toBe(true);
});
