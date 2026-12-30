import { rm } from "node:fs/promises";

// Windows can hold the CLI's working directory briefly after the runner has exited.
export async function removeTestHome(dir: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await rm(dir, { recursive: true, force: true });
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (process.platform !== "win32" || attempt >= 30 || !["EBUSY", "EPERM", "ENOTEMPTY"].includes(code ?? "")) throw error;
      await Bun.sleep(100);
    }
  }
}
