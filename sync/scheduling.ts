// Short polls when a user is active; back off when idle or the network is constrained.
export const LOCAL_CHANGE_DEBOUNCE_MS = 750;
export const DEFAULT_CLOUD_CHECK_MINUTES = 0.25;
export const POLL_POLICY_VERSION = 1;
export const ACTIVE_WINDOW_MS = 60_000;

export function cloudCheckDelay(maxMinutes: number, idlePolls: number, constrained: boolean, hidden: boolean, failure: boolean, active = false): number {
 const idle = Math.max(0, Math.min(8, idlePolls));
 const normal = Math.max(3000, Math.min(maxMinutes * 60_000, 3000 * 2 ** (active && !failure ? 0 : idle)));
 if (failure) return Math.max(normal, Math.min(300_000, 15_000 * 2 ** idle));
 if (constrained || hidden) return Math.max(normal, 30_000);
 return normal;
}


// Bound per-file working memory and avoid overwhelming metered/slow connections.
interface TransferNetwork {
 saveData?: boolean;
 effectiveType?: string;
 downlink?: number;
}

export function fileWorkerPolicy(mobile: boolean, network?: TransferNetwork, rateLimited = false): { limit: number; reason?: string } {
 if (network?.saveData) return {limit: 1, reason: 'Data saver is on'};
 if (rateLimited) return {limit: 1, reason: 'Google Drive is limiting requests'};
 // Browser effectiveType/downlink are estimates, not measured upload speed.
 // Default to bounded concurrency; back off on observed Drive rate limits instead.
 return {limit: mobile ? 2 : 3};
}

export function fileConcurrency(mobile: boolean, network?: TransferNetwork, rateLimited = false): number {
 return fileWorkerPolicy(mobile,network,rateLimited).limit;
}
