import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { trialPatch } from "./worktrees";

export type Source = {path:string;text:string};
export type Sample = {stdin:string;stdout:string};
export type Verdict = "ok"|`mismatch:${string}`|"error"|"timeout"|"limit"|"unstable";

// Each program sees just its staged source, runtime and one input. Expected output stays in the parent.
const profile=`(version 1)
(deny default)
(allow process-exec (literal (param "BIN")))
(allow file-read* (literal "/"))
(allow file-map-executable file-read* (literal (param "BIN")) (subpath (param "ROOT")) (subpath "/usr/lib") (subpath "/System/Library") (subpath "/usr/share") (literal "/dev/null") (literal "/dev/urandom") (literal "/dev/random") (subpath "/Applications/Xcode.app/Contents/Developer/Library/Frameworks/Python3.framework") (subpath "/Library/Developer/CommandLineTools/Library/Frameworks/Python3.framework"))
(allow sysctl-read)
(allow file-write-data (literal "/dev/null"))
(allow process-info* (target self))
(allow signal (target self))
(allow file-read-metadata (literal "/private") (literal "/private/tmp") (literal (param "PARENT")))`;
const sandbox="/usr/bin/sandbox-exec";

export function runtime(entry:string) {
  const python=entry.endsWith(".py");
  const candidates=python?[
    "/Applications/Xcode.app/Contents/Developer/Library/Frameworks/Python3.framework/Versions/Current/Resources/Python.app/Contents/MacOS/Python",
    "/Library/Developer/CommandLineTools/Library/Frameworks/Python3.framework/Versions/Current/Resources/Python.app/Contents/MacOS/Python",
  ]:["/usr/local/bin/node","/opt/homebrew/bin/node"];
  const exe=candidates.find(path=>existsSync(path));
  if(process.platform!=="darwin"||!existsSync(sandbox)||!exe)throw Error("本机缺少隔离运行器，未降级执行。");
  return {python,bin:realpathSync(exe)};
}

async function execute(root:string,entry:string,input:string,signal:AbortSignal,probe=false) {
  signal.throwIfAborted();
  const {bin,python}=runtime(entry);
  const args=python?["-B","-s","-S"]:["--permission","--allow-fs-read="+root,"--no-addons","--disallow-code-generation-from-strings","--max-old-space-size=128"];
  if(probe)args.push(...python?["-c","print(713)"]:["-e","console.log(713)"]);
  else args.push("./"+entry);
  return new Promise<Buffer|Verdict>((resolve,reject)=>{
    const child=execFile(sandbox,["-D","ROOT="+root,"-D","PARENT="+dirname(root),"-D","BIN="+bin,"-p",profile,bin,...args],{
      cwd:root, env:{HOME:root,PATH:"/usr/bin:/bin",LANG:"en_US.UTF-8",TZ:"UTC",PYTHONHASHSEED:"713"},
      timeout:3000,killSignal:"SIGKILL",signal,maxBuffer:128*1024,encoding:"buffer",
    },(error,stdout)=>{
      if(signal.aborted)return reject(signal.reason);
      if(!error)return resolve(stdout);
      if(error.code==="ERR_CHILD_PROCESS_STDIO_MAXBUFFER")return resolve("limit");
      if(typeof error.code==="string")return reject(Error("无法启动盲测进程，未采用结果。"));
      resolve(error.killed || error.signal==="SIGKILL" ? "timeout":"error");
    });
    child.stdin?.on("error",()=>{});
    child.stdin?.end(input);
  });
}

export async function scoreCopies(copies:Source[][],entry:string,cases:Sample[],order:number[],signal:AbortSignal,check=()=>true){
  signal=AbortSignal.any([signal,AbortSignal.timeout(120_000)]);
  if(!copies.length || copies.length>3 || !cases.length || order.length!==cases.length || new Set(order).size!==cases.length ||
     !order.every(i=>Number.isInteger(i)&&i>=0&&i<cases.length))throw Error("用例顺序不完整。");
  const base=mkdtempSync("/private/tmp/neon-blind-");
  try{
    const probe=await execute(base,entry,"",signal,true);
    if(!Buffer.isBuffer(probe)||probe.toString()!=="713\n")throw Error("隔离运行器自检失败，本次不评分。");
    const results:Verdict[][]=[], patches:string[]=[];
    for(const files of copies){
      const label=["base","A","B"][results.length]!;
      const dir=join(base,"run");
      mkdirSync(dir,{mode:0o700});
      for(const file of files){
        const path=join(dir,file.path);
        if(!path.startsWith(dir+"/"))throw Error("测试副本路径越界。");
        mkdirSync(dirname(path),{recursive:true,mode:0o700});
        writeFileSync(path,file.text,{flag:"wx",mode:0o400});
      }
      const scores:Verdict[]=[];
      for(const i of order){
        const {stdin,stdout}=cases[i]!;
        if(!check())throw Error("验收范围已变化，停止盲测。");
        const actual=await execute(dir,entry,stdin,signal);
        if(!Buffer.isBuffer(actual)){scores[i]=actual;continue}
        if(!check())throw Error("验收范围已变化，停止复测。");
        const again=await execute(dir,entry,stdin,signal);
        if(!Buffer.isBuffer(again)||!again.equals(actual)){scores[i]="unstable";continue}
        scores[i]=actual.equals(Buffer.from(stdout))?"ok":`mismatch:${createHash("sha256").update(actual).digest("hex")}`;
      }
      results.push(scores);
      renameSync(dir,join(base,label));
      if(label==="A"||label==="B")patches.push(await trialPatch(base,label,signal));
    }
    return {results,patches};
  }finally{rmSync(base,{recursive:true,force:true})}
}
