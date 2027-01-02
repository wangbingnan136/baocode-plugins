import type { Patch } from "./task-test";

// Only explicit, independent checklist items are numbered. Never infer that a line of code is a requirement.
export function criteria(question:string) {
  const items:string[]=[];
  let fenced=false;
  for(const line of question.split(/\r?\n/)){
    if (/^\s*(?:\x60{3}|~~~)/.test(line)){fenced=!fenced;continue}
    if(fenced)continue;
    const m=/^\s*(?:[-*•]\s+(?:\[[ xX]\]\s*)?|\d+[.)、]\s*|(?:验收(?:条件|标准)?|要求|约束|更正|acceptance|requirement)\s*[:：]\s*)(\S.*)$/i.exec(line);
    if(m)items.push(m[1]!.trim());
  }
  return [...new Set(items)];
}

export const checkFormat = '逐一核对 criteria。每项主动设计一个能揭示错误的边界输入及预期结果。只返回 JSON 数组，每项形如 {"id":1,"status":"met","path":"文件名","quote":"改动后代码原文","counterexample":"具体边界输入","expected":"预期表现"}。id 从 1 开始，status 仅用 met、missing、unknown。仅从 changes 的 after 引用可核查代码。证据不足用 unknown。不要声称运行了反例。';

export function evaluateChecks(text:string,items:string[],changes:Patch[]){
  let checks:unknown;
  try{checks=JSON.parse(text)}catch{return null}
  if(!Array.isArray(checks)||checks.length!==items.length)return null;
  const seen=new Set<number>();
  const missing:string[]=[];
  for(const entry of checks){
    if(!entry||typeof entry!=="object")return null;
    const {id,status,path,quote,counterexample,expected}=entry;
    if(!Number.isSafeInteger(id)||id<1||id>items.length||seen.has(id)||!["met","missing"].includes(status))return null;
    if(![quote,counterexample,expected].every(s=>typeof s==="string" && s.trim() && s.length<=500))return null;
    const patch=changes.find(p=>p.path===path);
    if(!patch||!patch.after.includes(quote))return null;
    seen.add(id);
    if(status==="missing")missing.push("未满足第 "+id+" 项 "+items[id-1]+"（"+path+"），反例 "+counterexample+"，预期 "+expected);
  }
  return missing.join("\n");
}
