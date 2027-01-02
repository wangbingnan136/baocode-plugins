export function ensureStudio(options?: Record<string, unknown>): Promise<any>;
export function installStudio(options?: Record<string, unknown>): Promise<any>;
export function localStudio(options?: Record<string, unknown>): any;
export function setStudioAutoUpdate(enabled: boolean, options?: Record<string, unknown>): Promise<boolean>;
export function stopStudio(options?: Record<string, unknown>): Promise<any>;
export function studioAccounts(options?: Record<string, unknown>): Promise<any[]>;
export function studioAdmin(
  local: any,
  method: string,
  pathname: string,
  body?: unknown,
  options?: Record<string, unknown>,
): Promise<any>;
export function studioAutoUpdates(dataDir?: string): boolean;
export function studioBrowserSession(local: any, options?: Record<string, unknown>): Promise<string>;
export function studioImportCookie(
  local: any,
  cookies: string,
  options?: Record<string, unknown>,
): Promise<any>;
export function studioProxy(local: any, options?: Record<string, unknown>): Promise<any>;
export function studioStatus(options?: Record<string, unknown>): Promise<Record<string, any>>;
export function validateProxy(proxy: string): string;
