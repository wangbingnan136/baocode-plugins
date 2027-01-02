export function updateStudioAutomatically(options?: Record<string, unknown>): Promise<any>;
export function beginMaintenance(dataDir: string): (() => void) | null;
export function acquireStudioUse(options: {dataDir: string; timeoutMs?: number; signal?: AbortSignal}): Promise<() => void>;
