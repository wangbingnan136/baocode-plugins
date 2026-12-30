// Both kernel folders are installed independently. Keep this file identical in each package.
export async function workspaceDiff(cwd: string, args: string, zh: boolean): Promise<string> {
  if (args && !["--cached", "--staged", "--stat"].includes(args)) return "`/diff [--staged | --stat]`";
  const run = async (argv: string[]) => {
    const git = Bun.spawn(["git", "--no-pager", "-c", "core.fsmonitor=false", "-c", "core.quotePath=false", ...argv, "--", "."], {
      cwd, stdin: "ignore", stdout: "pipe", stderr: "ignore", timeout: 8_000,
    });
    const chunks: Uint8Array[] = [];
    let remaining = 64 * 1024;
    for await (const chunk of git.stdout) {
      chunks.push(chunk.subarray(0, remaining));
      remaining -= chunk.length;
      if (remaining < 0) { git.kill(); break; }
    }
    if (await git.exited !== 0 && remaining >= 0) {
      throw new Error(zh ? "读取 Git 差异失败，请确认当前目录是 Git 工作区。" : "Could not read Git changes in this workspace.");
    }
    return Buffer.concat(chunks).toString("utf8").trimEnd() +
      (remaining < 0 ? (zh ? "\n… 输出已截断" : "\n… Output truncated") : "");
  };
  const diff = ["diff", "--no-color", "--no-ext-diff", "--no-textconv", ...(args === "--stat" ? ["--stat"] : [])];
  const sections: string[] = [];
  const add = (title: string, text: string) => {
    if (!text) return;
    const fence = "`".repeat(Math.max(3, ...(text.match(/`+/g) ?? []).map((s) => s.length + 1)));
    sections.push(`**${title}**\n${fence}diff\n${text}\n${fence}`);
  };
  add(zh ? "暂存区" : "Staged", await run([...diff, "--cached"]));
  if (!args || args === "--stat") {
    add(zh ? "工作区" : "Unstaged", await run(diff));
    add(zh ? "未跟踪的文件" : "Untracked files", await run(["ls-files", "--others", "--exclude-standard"]));
  }
  return sections.join("\n\n") || (zh ? "没有 Git 改动。" : "No Git changes.");
}
