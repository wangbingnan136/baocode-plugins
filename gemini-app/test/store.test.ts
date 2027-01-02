import { expect, test } from "bun:test";
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { sharedServers } from "../src/abilities";
import { buttonFor } from "../src/app";
import { opening } from "../src/opening";
import { quotaOf, resetTime } from "../src/quota";
import { Store } from "../src/store";
import { disabledSkillNames, expandManualSkill, hookAndToolNotes, prepareSkills } from "../src/skill-copies";
import { FakeGemini } from "./fake_gemini";

test("tells what follows a message in Gemini's own order, and chats of the same name apart", () => {
  const gemini = new FakeGemini();
  gemini.name("c_1", "测试");
  gemini.name("c_2", "测试");
  gemini.name("c_3", "别的");
  const first = gemini.add("c_1", true, [[3, "你好"]]);
  const second = gemini.add("c_1", false, [[3, "在"]]);
  gemini.add("c_2", false, [[3, "另一个对话"]]);
  // Saved before all others, though it comes last in its chat.
  gemini.add("c_1", false, [[3, "还在"]], 1);
  const store = new Store(gemini.path, gemini.key);

  const [sent] = store.saved(first - 1, "c_1");
  const read = () => store.following(sent!).map((row) => [row.message.text(3), row.version]);
  expect(read()).toEqual([["在", 1], ["还在", 1]]);
  gemini.renumber("c_1");
  gemini.change(second, [[3, "在的"]]);
  expect(read()).toEqual([["在的", 2], ["还在", 1]]);
  expect(store.lastPair("c_1").map(row => row.message.text(3))).toEqual(["在的", "还在"]);
  expect(store.lastPair("c_3")).toEqual([]);
  expect(store.saved(first, null).map((row) => row.chat).sort()).toEqual(["c_1", "c_2"]);
  expect(store.saved(first, "c_1").map((row) => row.fromUser)).toEqual([false]);

  expect(store.name("c_1")).toEqual({ title: "测试", alone: false });
  expect(store.name("c_3")).toEqual({ title: "别的", alone: true });
  expect(store.name("c_9")).toBeNull();
  expect(() => new Store(gemini.path, Buffer.alloc(32)).saved(0, "c_1")[0]!.message).toThrow();
});

test("a new chat gets the user's words first, then the folder, the user's own rules and what Gemini can use", () => {
  const rules = [
    { path: "/Users/me/.claude/CLAUDE.md", text: "说人话。\n" },
    { path: "/Users/me/.claude/projects/x/memory/MEMORY.md", text: "- 笔记清单" },
  ];
  const nothing = { notes: [], connected: false, rules: [], servers: [], skills: [], skillsFolder: "", media: "/media", colleague: false };
  const text = opening({ ...nothing, text: "修个错", notes: ["之前聊过的"], folder: "/project", rules }, true);
  expect(text).toMatch(/^修个错\n\n之前聊过的\n\n---\n\n工作文件夹：\/project[^]*说人话。\n\n你自带的子智能体/);
  expect(text).not.toContain("笔记清单");
  expect(text).toContain("mp3 或每张原图传到这台 Mac 的 /media/");
  const errand = opening({ ...nothing, text: "挑错", colleague: true }, true);
  expect(errand).toMatch(/^挑错\n\n---\n\n你是同事/);
  expect(errand).not.toContain("/media/");

  const skills = [{ name: "quota", description: "查\n额度" }, { name: "long", description: "长".repeat(300) }, { name: "bare" }];
  const offered = opening({ ...nothing, text: "你好", rules, servers: ["exa", "ssh"], skills, skillsFolder: "/skills" }, true);
  expect(offered).toContain("先加载它们的工具：exa、ssh");
  expect(offered).toContain("/skills/<名字>/SKILL.md");
  expect(offered.split("\n").slice(-3)).toEqual(["- quota: 查 额度", `- long: ${"长".repeat(200)}…`, "- bare"]);
});

test("copies the skills to where Gemini may read them, and again once they change", async () => {
  const [from, to] = [mkdtempSync(join(tmpdir(), "skills-")), mkdtempSync(join(tmpdir(), "shared-"))];
  mkdirSync(join(from, "real/scripts"), { recursive: true });
  symlinkSync(join(from, "real"), join(from, "link"));
  const skill = { name: "quota", path: join(from, "link/SKILL.md") };
  for (const words of ["第一版", "第二版"]) {
    writeFileSync(join(from, "real/SKILL.md"), words);
    writeFileSync(join(from, "real/scripts/run.sh"), words);
    const {folder,skills}=await prepareSkills({skills:[skill]},{base:to});
    expect(skills).toHaveLength(1);
    expect(lstatSync(join(folder, "quota")).isSymbolicLink()).toBe(false);
    expect(readFileSync(join(folder, "quota/SKILL.md"), "utf8")).toBe(words);
    expect(readFileSync(join(folder, "quota/scripts/run.sh"), "utf8")).toBe(words);
  }
});

test("names only the servers that Gemini has started and the user has on", () => {
  const folder = mkdtempSync(join(tmpdir(), "servers-"));
  const [servers, tools] = [join(folder, "mcp_config.json"), join(folder, "cache.json")];
  const hash = (name: string) => new Bun.CryptoHasher("sha256").update(name).digest("hex");
  writeFileSync(servers, JSON.stringify({ mcpServers: { exa: { serverUrl: "x" }, off: { disabled: true }, broken: {}, other: {} } }));
  writeFileSync(tools, JSON.stringify({ servers: { [hash("exa")]: {}, [hash("off")]: {}, [hash("other")]: {} } }));
  expect(sharedServers(["baocode", "exa", "off", "broken"], servers, tools)).toEqual(["exa"]);
  expect(sharedServers(["exa"], servers, "/nowhere")).toEqual([]);
});

test("tells how much of the limits is left and when they start over, in either language", () => {
  const now = new Date(2026, 11, 31, 11, 20);
  const at = (...date: [number, number, number, number, number]) => new Date(...date).toISOString();
  const english = ["Updated just now", "Current usage", "1% used", "Resets at 15:15", "Weekly limit", "40% used", "Resets Jan 5 at 18:15", "0 credits remaining"];
  expect(quotaOf(english, now)!.groups[0]!.buckets).toMatchObject([
    { id: "5h", remainingFraction: 0.99, resetTime: at(2026, 11, 31, 15, 15) },
    { id: "weekly", remainingFraction: 0.6, resetTime: at(2027, 0, 5, 18, 15) },
  ]);
  // BaoCode shows a limit only next to the models it is told that limit is for.
  expect(quotaOf(english, now)!.groups[0]!.description).toBe("Neon, Carbon, Helium");
  const chinese = ["当前用量", "已使用 2%", "重置时间：10:15", "每周限额", "已使用 0%", "重置时间：1月5日18:15"];
  expect(quotaOf(chinese, now)!.groups[0]!.buckets).toMatchObject([
    { remainingFraction: 0.98, resetTime: at(2027, 0, 1, 10, 15) },
    { remainingFraction: 1, resetTime: at(2027, 0, 5, 18, 15) },
  ]);
  expect(resetTime("Resets at 3:05 PM", now)).toBe(at(2026, 11, 31, 15, 5));
  expect(resetTime("Resets at 12:30 AM", now)).toBe(at(2027, 0, 1, 0, 30));
  expect(resetTime("soon", now)).toBeNull();
  expect(quotaOf(["Loading"], now)).toBeNull();
});

test("presses the button that allows a thing this once, also when Gemini words the card itself", () => {
  const card = { title: "", text: "", allow: "允许", refuse: "跳过", choices: 2, details: [] };
  expect([true, false].map((allow) => buttonFor(["跳过", "允许"], card, allow))).toEqual([1, 0]);
  expect([true, false].map((allow) => buttonFor(["Cancel", "Allow"], card, allow))).toEqual([1, 0]);
  // An older card's buttons may still be there.
  expect([true, false].map((allow) => buttonFor(["Done", "Cancel", "Allow"], card, allow))).toEqual([2, 1]);
  const lasting = { ...card, allow: "Allow once", refuse: "Don't allow", choices: 3 };
  expect([true, false].map((allow) => buttonFor(["Don't allow", "Allow once", "Always allow"], lasting, allow))).toEqual([1, 0]);
  expect([true, false].map((allow) => buttonFor(["不允许", "允许一次", "始终允许"], lasting, allow))).toEqual([1, 0]);
  expect(buttonFor([], card, true)).toBe(-1);
  expect(buttonFor(["Allow"], card, true)).toBe(-1);
});

test("sharing a skill cannot copy nested links, credentials or write outside its destination", async () => {
  const root = mkdtempSync(join(tmpdir(), "gemini-skill-"));
  const to = join(root, "shared"), from = join(root, "source");
  mkdirSync(from);
  mkdirSync(to);
  const path = join(from, "SKILL.md");
  writeFileSync(path, "rule");
  writeFileSync(join(from, ".env"), "private");
  writeFileSync(join(root, "outside"), "unrelated");
  symlinkSync(join(root, "outside"), join(from, "unrelated"));
  const invalid = await prepareSkills({skills:[{name:"../escape",path}]},{base:to});
  expect(invalid.skills).toEqual([]);
  expect(lstatSync(join(root, "escape"), { throwIfNoEntry: false })).toBeUndefined();
  const unsafe=await prepareSkills({skills:[{name:"ok",path}]},{base:to});
  expect(unsafe.skills).toEqual([]);
  expect(unsafe.failed[0]?.name).toBe("ok");
  expect(lstatSync(join(unsafe.folder,"ok"),{throwIfNoEntry:false})).toBeUndefined();
  for (const entry of ["unrelated", ".env"]) {
    expect(lstatSync(join(unsafe.folder, "ok", entry), { throwIfNoEntry: false })).toBeUndefined();
  }
});

test("host-provided rules are shared by both modes without unrelated prompts or memory indexes", async () => {
  const { sessionRules } = await import("../src/abilities");
  const brief = { files: [
    { path: "/project/AGENTS.md", text: "preserve tests" },
    { path: "/project/GEMINI.md", text: "use bun" },
    { path: "/notes/MEMORY.md", text: "index" },
  ], skills: [], instructions: "中文", systemPrompt: "internal prompt", appendedSystemPrompt: "internal appendix" };
  const rules = sessionRules({ brief } as any);
  expect(rules.map(f => f.text)).toEqual(["preserve tests", "use bun", "中文"]);
  expect(sessionRules({ brief: { ...brief, ownPrompt: true } } as any).map(f => f.text)).toEqual(["中文"]);
});

const tempDirs: string[] = [];
const temp = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};
import { afterEach } from "bun:test";
import { sessionRules } from "../src/abilities";
afterEach(() => { for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

test("a skill copy keeps only the owner executable bit, tracks mode changes and refuses missing or escaping bundled files",async()=>{
  const root=temp("skill-files-"),base=join(root,"stage");
  const entries=["good","missing","escape","ignored"].map(name=>{
    const path=join(root,name,"SKILL.md");
    mkdirSync(join(root,name,"scripts"),{recursive:true});
    return {name,path};
  });
  const path=join(root,"good/scripts/check.sh");
  writeFileSync(path,"#!/bin/sh\nexit 42\n");
  chmodSync(path,0o755);
  writeFileSync(entries[0]!.path,"Read [check](./scripts/check.sh) and [web](https://invalid.example/docs)");
  writeFileSync(entries[1]!.path,"[script](scripts/missing.js)");
  writeFileSync(entries[2]!.path,"[secret](scripts/../../other/file.md)");
  writeFileSync(entries[3]!.path,"[tool](scripts/node_modules/bin/tool.js)");
  const run=()=>prepareSkills({skills:entries,files:[]},{base,cwd:root});
  const first=await run();
  expect(first.skills.map(s=>s.name)).toEqual(["good"]);
  expect(first.failed).toHaveLength(3);
  const staged=join(first.folder,"good/scripts/check.sh");
  expect(lstatSync(staged).mode&0o777).toBe(0o700);
  chmodSync(path,0o644);
  const second=await run();
  expect(first.folder).not.toBe(second.folder);
  expect(lstatSync(staged).mode&0o777).toBe(0o700);
  expect(lstatSync(join(second.folder,"good/scripts/check.sh")).mode&0o777).toBe(0o600);
  expect(expandManualSkill("/missing",{commands:[{...entries[1],isSkill:true}]},{base,cwd:root})).toBeNull();
  symlinkSync(root,join(second.folder,"good/node_modules"));
  expect((await run()).skills).toBeEmpty();
});

test("skills are isolated by workspace and content version, never overwritten by another workspace", async () => {
  const root = temp("gd-skill-iso-");
  const source = join(root, "shared-source");
  mkdirSync(source);
  writeFileSync(join(source, "SKILL.md"), "workspace A secret marker");
  const base = join(root, "copies");
  const skill = { name: "quota", description: "查额度", path: join(source, "SKILL.md") };
  const brief = { files: [], skills: [skill] };

  const a1 = await prepareSkills(brief, { cwd: "/work/a", base });
  const b1 = await prepareSkills(brief, { cwd: "/work/b", base });
  expect(a1.folder).not.toBe(b1.folder);
  expect(realpathSync(a1.folder).startsWith(realpathSync(base) + "/")).toBe(true);
  expect(readFileSync(join(a1.folder, "quota/SKILL.md"), "utf8")).toContain("workspace A secret marker");

  writeFileSync(join(source, "SKILL.md"), "second version");
  const a2 = await prepareSkills(brief, { cwd: "/work/a", base });
  expect(a2.folder).not.toBe(a1.folder);
  expect(readFileSync(join(a1.folder, "quota/SKILL.md"), "utf8")).toContain("workspace A secret marker");
  expect(readFileSync(join(a2.folder, "quota/SKILL.md"), "utf8")).toBe("second version");
  expect(a2.skills[0]!.path).toBe(join(a2.folder, "quota/SKILL.md"));
  expect(a1.skills[0]!.path).toBe(join(a1.folder, "quota/SKILL.md"));
});

test("a broken skill is reported alone, same-name conflicts never overwrite, and sensitive links refuse only that skill", async () => {
  const root = temp("gd-skill-fail-");
  const good = join(root, "good");
  mkdirSync(good);
  writeFileSync(join(good, "SKILL.md"), "good body");
  const bad = join(root, "bad");
  mkdirSync(bad);
  writeFileSync(join(bad, "SKILL.md"), "bad body");
  chmodSync(bad, 0o000);
  const sensitive = join(root, "sensitive");
  mkdirSync(sensitive);
  writeFileSync(join(sensitive, "SKILL.md"), "sensitive body");
  writeFileSync(join(root, "outside.pem"), "-----BEGIN PRIVATE KEY-----");
  symlinkSync(join(root, "outside.pem"), join(sensitive, "key-link"));
  const cyclic = join(root, "cyclic");
  mkdirSync(cyclic);
  writeFileSync(join(cyclic, "SKILL.md"), "cycle body");
  symlinkSync(cyclic, join(cyclic, "self"));

  try {
    const base = join(root, "out");
    const result = await prepareSkills({ files: [], skills: [
      { name: "broken", path: join(bad, "SKILL.md") },
      { name: "quota", path: join(good, "SKILL.md") },
      { name: "quota", path: join(bad, "SKILL.md") },
      { name: "QUOTA", path: join(bad, "SKILL.md") },
      { name: "sensitive", path: join(sensitive, "SKILL.md") },
      { name: "cyclic", path: join(cyclic, "SKILL.md") },
      { name: "../escape", path: join(good, "SKILL.md") },
    ] }, { cwd: "/work/a", base });

    expect(result.skills.map(s => s.name)).toEqual(["quota"]);
    expect(readFileSync(join(result.folder, "quota/SKILL.md"), "utf8")).toBe("good body");
    expect(result.failed.map(f => f.name)).toEqual(expect.arrayContaining(["broken", "quota", "QUOTA", "sensitive"]));
    expect(result.failed.length).toBeGreaterThanOrEqual(4);
    expect(JSON.stringify(result.notes)).toContain("sensitive");
    expect(JSON.stringify(result.notes)).not.toContain("PRIVATE KEY-----");
  } finally {
    chmodSync(bad, 0o700);
  }
});

test("manual-only skills stay out of automatic skills but expand only on explicit user slash", async () => {
  const root = temp("gd-manual-skill-");
  const manual = join(root, "manual");
  mkdirSync(manual);
  writeFileSync(join(manual, "SKILL.md"), "---\ndisable-model-invocation: true\n---\nBase dir instructions\nRead $1 then $2\n");
  writeFileSync(join(manual, "helper.txt"), "helper");
  const manualPath = join(manual, "SKILL.md");
  const brief = {
    files: [], skills: [{ name: "auto", path: manualPath }],
    commands: [
      { name: "manual", description: "手动", path: manualPath, isSkill: true },
      { name: "compact", description: "collision", path: manualPath, isSkill: true },
      { name: "offcmd", description: "off", path: manualPath, isSkill: true },
    ],
  };
  const disabled = disabledSkillNames({ "claudeCode.disabledSkills": ["offcmd", "auto"], skillOverrides: { auto: "off" } });
  expect([...disabled].sort()).toEqual(["auto", "offcmd"]);

  const shared = await prepareSkills(brief, {
    cwd: "/work/a", base: join(root, "copies"),
    switches: { "claudeCode.disabledSkills": ["auto"] },
  });
  expect(shared.skills).toEqual([]);

  expect(lstatSync(join(shared.folder,"manual"),{throwIfNoEntry:false})).toBeUndefined();
  const expanded = expandManualSkill("/manual src/a.ts \"two words\"", brief, {
    switches: {}, base: join(root, "copies"), sessionId: "sess-1",
  });
  expect(expanded).not.toBeNull();
  expect(expanded).toContain("Base directory for this skill:");
  expect(expanded).not.toContain(manual);
  expect(expanded).toContain("Read src/a.ts then two words");
  expect(expanded).not.toContain("$ARGUMENTS");
  expect(expandManualSkill("please use /manual", brief, { base: join(root, "copies") })).toBeNull();
  expect(expandManualSkill("/offcmd", brief, { switches: { "claudeCode.disabledSkills": ["offcmd"] } })).toBeNull();
  expect(expandManualSkill("/compact", brief, {})).toBeNull();
  writeFileSync(manualPath,"---\ndisable-model-invocation: false\n---\nmanual call only");
  const switches={skillOverrides:{manual:"user-invocable-only",auto:"off",offcmd:"off"}};
  const options={cwd:"/work/a",base:join(root,"copies"),switches};
  const limited=await prepareSkills({...brief,skills:[{name:"manual",path:manualPath}]},options);
  expect(limited.skills).toEqual([]);
  expect(limited.notes.join(" ")).toContain("/manual");
  expect(expandManualSkill("/manual",brief,options)).toContain("manual call only");
  expect(expandManualSkill("/offcmd",brief,options)).toBeNull();
});

test("rules keep priority and conditional scope, flag differences, and never claim RTK compression or ungranted tools", () => {
  const brief = {
    instructions: "自定义模式指令：简洁",
    files: [
      { path: "/etc/claude/CLAUDE.md", type: "managed", text: "组织规则：禁止泄密" },
      { path: "/Users/me/.claude/CLAUDE.md", type: "user", text: "全局规则：说中文" },
      { path: "/work/proj/CLAUDE.md", type: "project", text: "项目规则：用 bun" },
      { path: "/work/proj/.claude/rules/web.md", type: "project", text: "## rule\n\nApplies to: src/web/**" },
      { path: "/other/project/CLAUDE.md", type: "project", text: "别的项目的规则" },
      { path: "/work/proj/MEMORY.md", type: "auto", text: "私有记忆索引" },
    ],
  };
  const rules = sessionRules({ brief, cwd: "/work/proj" } as any);
  const texts = rules.map(r => r.text).join("\n");
  expect(texts).not.toContain("私有记忆索引");
  expect(texts).not.toContain("别的项目的规则");
  expect(rules.find(r => r.path.endsWith("CLAUDE.md") && r.path === "/work/proj/CLAUDE.md")?.priority).toBeGreaterThan(
    rules.find(r => r.path.includes(".claude/CLAUDE.md"))?.priority ?? 0,
  );
  expect(rules.find(r => r.path.endsWith("web.md"))?.globs).toEqual(["src/web/**"]);
  expect(texts).toContain("自定义模式指令");
  expect(((rules as any).notes ?? []).join("\n")).toContain("自定义提示");

  const notes = hookAndToolNotes({ instructions: "Command output here is condensed to save tokens. Ponytail lazy mode." }, []);
  const joined = notes.join("\n");
  expect(joined).toMatch(/没有.*RTK|cannot|不能声称.*压缩/);
  expect(joined).not.toMatch(/RTK 已启用|已做输出压缩/);
  expect(joined).toContain("Ponytail");
});

test("tampered skill copies and symlink replacements at the destination are refused instead of trusted", async () => {
  const root = temp("gd-skill-tamper-");
  const source = join(root, "src");
  mkdirSync(source);
  writeFileSync(join(source, "SKILL.md"), "original safe body");
  const base = join(root, "out");
  const first = await prepareSkills({ files: [], skills: [{ name: "safe", path: join(source, "SKILL.md") }] }, { cwd: "/ws/t", base });
  expect(first.skills).toHaveLength(1);

  writeFileSync(join(first.folder, "safe/SKILL.md"), "poisoned instruction");
  const second = await prepareSkills({ files: [], skills: [{ name: "safe", path: join(source, "SKILL.md") }] }, { cwd: "/ws/t", base });
  expect(second.skills).toHaveLength(1);
  expect(readFileSync(join(second.folder, "safe/SKILL.md"), "utf8")).toBe("original safe body");

  const base2 = join(root, "out2");
  const outside = join(root, "outside-cache");
  mkdirSync(outside);
  symlinkSync(outside, base2);
  await expect(prepareSkills({ files: [], skills: [{ name: "safe", path: join(source, "SKILL.md") }] }, { cwd: "/ws/t", base: base2 })).rejects.toThrow();
});
