export function dailyUsageWindows(
  local: any,
  accounts: any[],
  now?: Date,
  options?: Record<string, unknown>,
): Promise<Array<{ name: string; display: string }>>;
