import type { KernelHostContext, KernelSessionContext } from "@baocode/kernel-sdk";

function localHostInfo() {
  return { isRemote: false, platform: process.platform, arch: process.arch };
}

// Keep the v1 plugin fixtures compatible with the host's current RPC surface.
export function makeHost(overrides: Partial<KernelHostContext> = {}): KernelHostContext {
  return {
    protocolVersion: 1,
    appVersion: "1.0.0",
    platform: process.platform,
    arch: process.arch,
    dataDir: "/tmp/baocode-data",
    pluginDataDir: "/tmp/baocode-plugin-data",
    locale: "en",
    config: {},
    secrets: {},
    proxyEnv: {},
    env: { ...process.env },
    hostInfo: localHostInfo(),
    log() {},
    async openUrl() { return false; },
    async beforeEdit() {},
    async afterEdit() {},
    onConfigUpdated() { return () => {}; },
    reportActionProgress() {},
    reportQuotaUpdated() {},
    reportAccountsUpdated() {},
    reportStatusUpdated() {},
    reportModelsUpdated() {},
    async promptInput() { return null; },
    async downloadAsset() { throw new Error("Unexpected download in a plugin test"); },
    async forwardLoopback() { throw new Error("Unexpected port forwarding in a plugin test"); },
    async closeLoopback() {},
    async readLocalCredentials() { return null; },
    async mcpCall() { return null; },
    storeNote() {},
    async readStoreChain() { return { chain: [] }; },
    async getSecret() { return null; },
    async setSecret() {},
    async deleteSecret() {},
    ...overrides,
  };
}

export function sessionDefaults(): Pick<KernelSessionContext,
  "hostInfo" | "mcpServers" | "sdkServers" | "emitStream" | "beforeEdit" | "afterEdit"
> {
  return {
    hostInfo: localHostInfo(),
    mcpServers: [],
    sdkServers: [],
    emitStream() {},
    async beforeEdit() {},
    async afterEdit() {},
  };
}
