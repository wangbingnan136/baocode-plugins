export const checkpoint = (state: string) =>
  ["goal", "progress", "facts", "none", state, "next", "constraints"].map((s, i) => `[${i + 1}] ${s}`).join("\n");
