export function updateStudioAutomatically(options?: Record<string, unknown>): Promise<any>;
export function acquireStudioUse(options: {dataDir: string; timeoutMs?: number; signal?: AbortSignal}): Promise<() => void>;
