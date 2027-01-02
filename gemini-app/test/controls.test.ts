import { expect, test } from "bun:test";
import { buttonFor, GeminiApp } from "../src/app";
import { quotaOf, resetTime } from "../src/quota";

const card = { title: "", text: "", allow: "Allow once", refuse: "Deny", choices: 3, details: [] };

function rotatingPicker(labels: string[], press?: () => void) {
  const app = new GeminiApp(false);
  let count = 0;
  Object.assign(app, {
    control: () => ({ label: labels[count % labels.length] }),
    command: async () => { count++; press?.(); },
  });
  return { app, count: () => count };
}

test("Next Model can advance the effort within a model before it reaches the next family", async () => {
  const picker = rotatingPicker(["Neon, Choose model", "Neon Medium, Choose model", "Neon High, Choose model", "Carbon, Choose model"]);
  await picker.app.pickModel("Carbon");
  expect(picker.count()).toBe(3);
}, 12_000);

test("localized effort suffixes distinguish slots but do not force a change of model", async () => {
  const picker = rotatingPicker(["Neon 中，选择模型", "Neon 高，选择模型", "Helium，选择模型"]);
  await picker.app.pickModel("Neon");
  expect(picker.count()).toBe(0);
  await picker.app.pickModel("Helium");
  expect(picker.count()).toBe(2);
});

test("a missing model stops after a full cycle, including repeated non-initial slots", async () => {
  const picker = rotatingPicker(["Neon", "Helium", "Auto", "Helium", "Carbon"]);
  await expect(picker.app.pickModel("Carbon")).rejects.toThrow("Carbon");
  expect(picker.count()).toBe(3);
});

test("cancellation prevents further model clicks", async () => {
  const stop = new AbortController();
  const picker = rotatingPicker(["Neon", "Helium", "Carbon"], () => stop.abort());
  await picker.app.pickModel("Carbon", stop.signal);
  expect(picker.count()).toBe(1);
});

test("native tasks never cycle the model to set a thinking level", async () => {
  for (const current of ["Neon", "Neon High", "Neon Low", "Neon Medium"]) {
    const picker = rotatingPicker([current, "Carbon", "Helium"]);
    await picker.app.pickModel("Neon");
    expect(picker.count()).toBe(0);
  }
});

test("a level change by Gemini does not block the selected task model", async () => {
  const app = new GeminiApp(false);
  let draft = "", clicks = 0;
  const box = { text: () => draft, setText: (_: string, text: string) => { draft = text; return true; }, is: (e: unknown) => e === box };
  Object.assign(app, {
    composer: () => box,
    control: (id: string) => {
      if (id === "tab_stop_model_selector") return { label: draft ? "Neon Medium" : "Neon High" };
      return id === "send_button" && draft ? { flag: () => true, perform() { clicks++; return true; } } : null;
    },
  });
  expect(await app.submit("message", [], false, undefined, undefined, { model: "Neon" })).toBe("");
  expect(clicks).toBe(1);
});

test("switching a resumed task to Ask while composing never clicks send", async () => {
  const app = new GeminiApp(false);
  let draft = "", clicks = 0;
  const box = { text: () => draft, setText: (_: string, text: string) => { draft = text; return true; }, is: (e: unknown) => e === box };
  Object.assign(app, {
    selected: () => "c_test",
    composer: () => box,
    control: (id: string) => {
      if (id === "tab_stop_model_selector") return { label: "Neon" };
      if (id === "chat-input-mode-ask") return {flag: (): boolean =>  !!draft};
      return id === "send_button" && draft ? { flag: (): boolean =>  true, perform() { clicks++; return true; } } : null;
    },
  });
  await expect(app.submit("do work", [], false, undefined, undefined, {model:"Neon",chat:"c_test"})).rejects.toThrow();
  expect([draft,clicks]).toEqual(["",0]);
});

test("a newly selected sidebar conversation invalidates the empty composer at click time",async()=>{
  const app=new GeminiApp(false);
  let draft="",scans=0;
  const box={text:()=>draft,setText:(_:string,text:string)=>{draft=text;return true;},is:(e:unknown)=>e===box};
  Object.assign(app,{
    composer:()=>box,
    selected:()=>{scans++;return draft?"unrelated":null},
    control:(id:string)=>{
      if(id==="chat-input-mode-assign")return {flag: (): boolean => true};
      if(id==="tab_stop_model_selector")return {label:"Neon"};
      return id==="send_button"&&draft?{flag: (): boolean => true,perform:()=>{throw Error("clicked")}}:null;
    },
  });
  await expect(app.submit("task",[],false,undefined,undefined,{model:"Neon",chat:null})).rejects.toThrow("changed");
  expect([draft,scans]).toEqual(["",1]);
});

test("a picker change during composition stops the send and restores the draft", async () => {
  const app = new GeminiApp(false);
  let draft = "unsent", clicks = 0;
  const box = { text: () => draft, setText: (_: string, text: string) => { draft = text; return true; }, is: (e: unknown) => e === box };
  Object.assign(app, {
    composer: () => box,
    control: (id: string) => {
      if (id === "tab_stop_model_selector") return { label: draft === "send me" ? "Helium" : "Neon" };
      return id === "send_button" && draft ? { flag: () => true, perform() { clicks++; return true; } } : null;
    },
  });
  await expect(app.submit("send me", [], false, undefined, undefined, { model: "Neon" })).rejects.toThrow("Neon");
  expect([draft, clicks]).toEqual(["unsent", 0]);
});

test("only a complete, unambiguous set of current permission buttons may be used", () => {
  expect(buttonFor(["Allow once", "不允许", "允许一次", "始终允许"], card, true)).toBe(2);
  expect(buttonFor(["Allow once"], card, true)).toBe(-1);
  expect(buttonFor(["拒绝", "始终允许", "允许一次"], card, true)).toBe(2);
  expect(buttonFor(["Deny", "Deny", "Allow once"], card, false)).toBe(-1);
  expect(buttonFor(["A", "B", "C"], card, true)).toBe(-1);
  expect(buttonFor(["Pay", "Allow once", "Always allow"], card, true)).toBe(-1);
  expect(buttonFor(["Deny", "Allow once", "Allow once"], card, false)).toBe(-1);
  expect(buttonFor(["Allow once", "Always allow"], { ...card, choices: 2, refuse: "Always allow" }, false)).toBe(-1);
});

test("stopping while the send control appears restores the draft and does not click", async () => {
  const app = new GeminiApp(false);
  const controller = new AbortController();
  let draft = "unsent";
  let clicks = 0;
  const box = { text: () => draft, setText: (_: string, value: string) => { draft = value; return true; }, is: (other: unknown) => other === box };
  Object.assign(app, {
    composer: () => box,
    control: (id: string) => {
      if (id !== "send_button" || draft !== "new") return null;
      controller.abort();
      return { flag: () => true, perform: () => { clicks++; return true; } };
    },
  });
  await app.submit("new", [], false, controller.signal);
  expect(clicks).toBe(0);
  expect(draft).toBe("unsent");
});

test("switching chats while waiting for Stop must not stop the new chat", async () => {
  const app = new GeminiApp(false);
  let switched = false;
  let clicks = 0;
  const box = { is: (other: unknown) => other === box };
  Object.assign(app, {
    composer: () => switched ? {} : box,
    control: () => {
      switched = true;
      return { perform: () => { clicks++; return true; } };
    },
  });
  expect(await app.stop()).toBe(false);
  expect(clicks).toBe(0);
});

test("rechecks the request after the approval buttons appear", async () => {
  const app = new GeminiApp(false);
  const box = { is: (other: unknown) => other === box };
  let current = true;
  let clicks = 0;
  Object.assign(app, {
    composer: () => box,
    requestButtons: () => {
      current = false;
      return ["Deny", "Allow once", "Always allow"].map((label) => ({ label, perform: () => { clicks++; return true; } }));
    },
  });
  expect(await app.answer(card, true, () => current, new AbortController().signal)).toBe(false);
  expect(clicks).toBe(0);
});

test("a new permission arriving immediately does not turn the previous click into a timeout", async () => {
  const app = new GeminiApp(true);
  let clicks = 0;
  const box = { is: (other: unknown) => other === box };
  Object.assign(app, {
    composer: () => box, selected: () => "A",
    requestButtons: () => ["Deny", "Allow once", "Always allow"].map(label => ({
      label, perform: () => { clicks++; return true; },
    })),
  });
  expect(await app.answer(card, true, () => clicks === 0, new AbortController().signal, "A")).toBe(true);
  expect(clicks).toBe(1);
});

test("an ignored permission click is not success and is never retried", async () => {
  const app = new GeminiApp(true);
  let clicks = 0;
  const box = { is: (other: unknown) => other === box };
  Object.assign(app, {
    composer: () => box, selected: () => "A",
    requestButtons: () => ["Deny", "Allow once", "Always allow"].map(label => ({
      label, perform: () => { clicks++; return true; },
    })),
  });
  await expect(app.answer(card, true, () => true, new AbortController().signal, "A")).rejects.toThrow("未确认");
  expect(clicks).toBe(1);
}, 12000);

test("never sends a draft that changed while waiting for the button", async () => {
  const app = new GeminiApp(false);
  let draft = "";
  let clicks = 0;
  const box = { text: () => draft, setText: (_: string, value: string) => { draft = value; return true; }, is: (other: unknown) => other === box };
  Object.assign(app, {
    composer: () => box,
    control: (id: string) => {
      if (id !== "send_button" || !draft) return null;
      draft = "edited by user";
      return { flag: () => true, perform: () => { clicks++; return true; } };
    },
  });
  await expect(app.submit("new")).rejects.toThrow("Nothing was sent");
  expect(draft).toBe("edited by user");
  expect(clicks).toBe(0);
});

test("after a successful send, never overwrite what the user typed while Gemini was saving", async () => {
  const app = new GeminiApp(false);
  let draft = "original";
  const sent: string[] = [];
  const box = {
    text: () => draft,
    setText(_: string, value: string) { draft = value; return true; },
    is(other: unknown): boolean { return other === box; },
  };
  Object.assign(app, {
    composer: () => box,
    control: (id: string) => id === "send_button" && draft ? {
      flag: () => true,
      perform() { sent.push(draft); draft = ""; return true; },
    } : null,
  });
  const previous = await app.submit("new");
  expect(sent).toEqual(["new"]);
  expect(previous).toBe("original");
  draft = "typed in the meantime";
  await app.leaveDraft(previous!, true);
  expect(draft).toBe("typed in the meantime");
  draft = "";
  await app.leaveDraft(previous!, true);
  expect(draft).toBe("original");
});

test("usage ignores unrelated percentages and does not display negative balances", () => {
  const lines = ["80% off", "Current usage", "2% used", "Resets at 15:15", "Weekly limit", "1% used", "Resets Jan 5 at 18:15"];
  expect(quotaOf(lines)!.groups[0]!.buckets.map((bucket) => bucket.remainingFraction)).toEqual([0.98, 0.99]);
  expect(quotaOf(["140% used", "Resets at 12:00", "40% used", "Resets at 17:00"])).toBeNull();
  expect(quotaOf(["2% を使用済み", "15:15にリセット", "40% を使用済み", "1月5日の18:15にリセットされます"])!.groups[0]!.buckets[1]!.remainingFraction).toBe(0.6);
});

test("recognizes localized twelve-hour reset times and rejects malformed clocks", () => {
  const now = new Date(2026, 11, 31, 11, 20);
  expect(resetTime("重置时间：1月5日下午3:15", now)).toBe(new Date(2027, 0, 5, 15, 15).toISOString());
  expect(resetTime("1月5日の午前12:30にリセットされます", now)).toBe(new Date(2027, 0, 5, 0, 30).toISOString());
  expect(resetTime("Resets at 25:90", now)).toBeNull();
});
