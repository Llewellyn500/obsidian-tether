import { App, Notice, Platform, TFile } from 'obsidian';
import type { Stat } from 'obsidian';
import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import { GoogleDriveClient, DriveFile, DriveRevision, HISTORY_DOWNLOAD_LIMIT, GoogleDriveApiError, isSessionExpiredError, type HistoryReadOptions } from './gdrive';
import { encryptionConfig, encryptionProperties, sameEncryption, type EncryptionConfig } from './encryption';
import { isPlainVaultProtocol, isEncryptedVaultProtocol, isGuardedVaultProtocol, stableVaultProtocol } from './protocol';
import { StateManager, Operation, ROOT, isHiddenSyncPath } from './state';
import { localContent, digest, ChunkSource, openRangeSource, LocalFileChangedError } from './content';
import { mergeMarkdown } from './merge';
import type { SyncEntry, ConflictDecision, RemoteRetry } from './state';
import { syncDiagnostics } from './diagnostics';
import { SyncStatusView, SyncStats, VIEW_TYPE_SYNC_STATUS, ConflictView, VIEW_TYPE_CONFLICTS, statusBarLabel, visibleDeferred, isWaitingForClose } from '../ui/sync-view';
import { fileWorkerPolicy } from './scheduling';

const LOCAL_INVENTORY_INTERVAL_MS = 60 * 60 * 1000;
const STATE_SAVE_CHANGE_LIMIT = 40;
const STATE_SAVE_INTERVAL_MS = 10000;
const MOBILE_STATE_SAVE_CHANGE_LIMIT = 120;
const MOBILE_STATE_SAVE_INTERVAL_MS = 20000;
const MANUAL_STATUS_UPDATE_MS = 500;
const MOBILE_STATUS_UPDATE_MS = 1000;
const WORK_YIELD_ITEM_LIMIT = 15;
const MOBILE_WORK_YIELD_ITEM_LIMIT = 16;
const MOBILE_WORK_YIELD_MS = 16;
const CATASTROPHIC_DELETE_RATIO = 0.8;
const UPLOAD_PROGRESS_DETAIL_BYTES = 256 * 1024;
const MOBILE_CHUNKED_DOWNLOAD_BYTES = 4 * 1024 * 1024;
const MOBILE_DOWNLOAD_CHUNK_BYTES = 2 * 1024 * 1024;
// Automatic merging holds three decoded notes at once. Larger conflicts
// keep both copies for review. File transfers have no size cutoff.
const AUTO_MERGE_BYTES = 8 * 1024 * 1024;
const HIDDEN_LOCAL_NEWER_MS = 2 * 60_000;
const MISSING_RECHECK_MS = 5 * 60_000;
class DownloadIntegrityError extends Error {}
const PARTIAL_DOWNLOAD_SUFFIX = '.tether-part';
const EXCLUDED_PATH_SEGMENTS = new Set([
	'.git',
	'.codex-worktrees',
	'.trash',
	'node_modules',
	'.venv',
	'venv',
	'__pycache__',
	'.next',
	'dist',
	'build',
	'target',
	'.cache',
	'.turbo',
	'.parcel-cache',
	'coverage',
	'.pytest_cache',
	'.mypy_cache',
	'.tox',
	'.idea',
	'.vscode',
]);

export type SyncMode = 'pull' | 'push' | 'sync';
const GOOGLE_FOLDER_MIME_TYPE = 'application/vnd.google-apps.folder';

export class SyncStoppedError extends Error {
	constructor() {
		super('Sync stopped by user.');
		this.name = 'SyncStoppedError';
	}
}

interface SyncOptions {
	mode?: SyncMode;
	silent?: boolean;
	selectedVault?: DriveFile;
	statusUpdateIntervalMs?: number;
	localPaths?: ReadonlySet<string>;
	scan?: boolean;
}

export type HistorySnapshot = {
	path: string;
	rootId: string;
	file: DriveFile;
	localHash?: string;
};

type LocalFile = { stat: Stat; checksum: string; content: ArrayBuffer | ChunkSource };
const parentOf = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf('/')));
const nameOf = (path: string) => path.slice(path.lastIndexOf('/') + 1);

export class SyncEngine {
	app: App;
	client: GoogleDriveClient;
	stateManager: StateManager;
	folderId: string;
	selectedRootId = '';
	createNewVault = false;
	// During an existing-vault restore, this device's live Obsidian defaults
	// are never allowed to become the authoritative Drive settings.
	protectConfiguration = false;
	// The main plugin chooses the default. Explicit vault-wide settings on
	// Drive override the cached preference on all updated devices.
	syncOtherPluginData = false;
	onPluginDataPolicyChanged?: (enabled: boolean) => Promise<void>;
	private cloudPluginDataPolicy?: 'on' | 'off';
	private nextPluginDataCleanup = 0;
	private configurationInventoryComplete = false;
	private actualDriveRoot = '';
	statusBarItem: HTMLElement;
	private folderCache: Map<string, string> = new Map();
	private folderEnsurePromises: Map<string, Promise<string>> = new Map();
	private remoteFolderCache: Map<string, DriveFile[]> = new Map();
	private remoteFolderLoadPromises: Map<string, Promise<DriveFile[]>> = new Map();
	private silent = false;
	private statusUpdateIntervalMs = MANUAL_STATUS_UPDATE_MS;
	private lastStatusUpdateAt = 0;
	private lastStatusBarLabel = '';
	private processedSinceYield = 0;
	private stopRequested = false;
	private applyingRemotePaths = new Set<string>();
	private activeFiles = new Map<string, NonNullable<SyncStats['activeFiles']>[number]>();
	
	public stats: SyncStats = {
		totalFiles: 0,
		processed: 0,
		failed: 0,
		currentFile: '',
		detail: '',
		status: 'Idle',
		lastSync: '',
		errors: [],
		conflicts: [],
		deferred: []
	};

	constructor(app: App, client: GoogleDriveClient, stateManager: StateManager, folderId: string, statusBarItem: HTMLElement,
		private confirmAction = async (message: string) => window.confirm(message)) {
		this.app = app;
		this.client = client;
		this.stateManager = stateManager;
		this.folderId = folderId;
		this.statusBarItem = statusBarItem;
		const previous = stateManager.get(ROOT)?.lastSuccess;
		if (previous) this.stats.lastSync = new Date(previous).toLocaleString();
		if (stateManager.pending?.size) this.stats.status = 'Pending';
	}

	requestStop() {
		this.stopRequested = true;
		this.updateStatus('Stopping...', undefined, true);
	}

	private isConfigurationPath(path: string): boolean {
		const config = (this.app.vault.configDir || '.obsidian').toLowerCase();
		const lower = path.toLowerCase();
		return lower === config || lower.startsWith(config + '/');
	}

	private isProtectedConfig(path: string): boolean {
		return this.protectConfiguration && this.isConfigurationPath(path);
	}

	resetConfigurationInventory() { this.configurationInventoryComplete = false; }
	requestLocalInventory() { this.lastLocalScanAt = 0; }

	// On a fresh app launch, verify the actual restored bytes before permitting
	// configuration uploads again. File timestamps alone are not sufficient.
	configurationFingerprint(): string {
		// A matching local state is not sufficient if that state itself was
		// from an older unsafe restore; compare the before/after Drive heads.
		const entries = Object.entries(this.stateManager.state).filter(([path, entry]) =>
			this.isConfigurationPath(path) && !this.isExcluded(path) && !entry.deletedAt && !entry.folder)
			.map(([path, entry]) => [path, entry.driveId, entry.etag]).sort((a, b) => a[0].localeCompare(b[0]));
		return JSON.stringify(entries);
	}

	async configurationMatchesState(): Promise<boolean> {
		if (this.stateManager.get(ROOT)?.remoteRetries?.some(retry => this.isConfigurationPath(retry.path))) return false;
		for (const [path, entry] of Object.entries(this.stateManager.state)) {
			if (!this.isConfigurationPath(path) || this.isExcluded(path) || entry.deletedAt || entry.folder) continue;
			const stat = await this.safeStat(path);
			if (!entry.etag || !stat || stat.type !== 'file') return false;
			try {
				const local = await localContent(this.app.vault.adapter, path, stat, () => {}, entry.etag);
				if (local.checksum !== entry.etag || !this.sameLocalFile(stat, await this.safeStat(path))) return false;
			} catch { return false; }
		}
		return true;
	}

	shouldScheduleLocalChange(path: string, stat?: Stat): boolean {
		if (this.isProtectedConfig(path) || this.isExcluded(path) || this.applyingRemotePaths.has(path)) return false;
		const previous = this.stateManager.get(path);
		return !stat || !previous || !previous.etag ||
			previous.lastSyncedMtime !== stat.mtime || previous.localCtime !== stat.ctime ||
			previous.localSize !== stat.size;
	}

	updateStatus(text: string, partialStats?: Partial<SyncStats>, force = false) {
		// This runs for every item in a large sync. Mutating the stable stats object avoids
		// producing thousands of short-lived copies that put pressure on mobile garbage collection.
		this.stats.status = text;
		if (partialStats) Object.assign(this.stats, partialStats);
		if (partialStats?.transfer && this.activeFiles.has(partialStats.transfer.path)) {
			this.activeFiles.set(partialStats.transfer.path, { path: partialStats.transfer.path, transfer: partialStats.transfer });
			this.stats.activeFiles = Array.from(this.activeFiles.values());
		}

		const now = Date.now();
		const shouldRender = force ||
			text === 'Idle' ||
			text === 'Failed' ||
			now - this.lastStatusUpdateAt >= this.statusUpdateIntervalMs;

		if (!shouldRender) return;
		this.lastStatusUpdateAt = now;

		const label = statusBarLabel(this.stats, [...(this.stateManager.pending?.keys() ?? [])].filter(path => !isHiddenSyncPath(path)).length);
		if (label !== this.lastStatusBarLabel) {
			this.lastStatusBarLabel = label;
			this.statusBarItem.setText(`Tether: ${label}`);
		}

		const visibleLeaves = this.app.workspace.getLeavesOfType(VIEW_TYPE_SYNC_STATUS);
		if (visibleLeaves.length > 0) {
			const view = visibleLeaves[0].view as SyncStatusView;
			if (typeof view.updateStats === 'function') {
				view.updateStats(this.stats);
			}
		}
		this.refreshConflicts();
	}

	private refreshConflicts() {
		for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE_CONFLICTS)) {
			const view = leaf.view as ConflictView;
			if (typeof view.updateStats === 'function') view.updateStats(this.stats);
		}
	}

	async sync(options: SyncOptions = {}) {
		if (this.running) return this.running;
		this.running = this.reconcile(options).finally(() => { this.running = undefined; });
		return this.running;
	}

	private running?: Promise<void>;
	private lastLocalScanAt = 0;
	private remoteRetries = new Map<string, RemoteRetry>();
	private attemptedRemote = new Map<string, string>();
	private hiddenDeferred = new Set<string>();
	private blocked = new Set<string>();
	private checked = new Set<string>();
	private forceRead = new Set<string>();
	private cachedConflicts = new Map<string, { stat: Stat; conflict: SyncStats['conflicts'][number] }>();
	private decisions = new Map<string, ConflictDecision>();
	// Only known Tether recovery names are candidates; never scan for them on idle polls.
	private recoveryCandidates = new Map<string, Set<string>>();

	async queueChange(path: string, op: Operation) {
		if (this.isProtectedConfig(path) || (op.from && this.isProtectedConfig(op.from)) ||
			this.isExcluded(path) || this.applyingRemotePaths.has(path)) return;
		if (op.from?.endsWith(PARTIAL_DOWNLOAD_SUFFIX) || op.from?.endsWith('.tether-backup')) return;
		if (op.from && (this.applyingRemotePaths.has(op.from) || this.isExcluded(op.from))) {
			if (this.applyingRemotePaths.has(op.from)) return;
			op = { kind: 'write', folder: op.folder };
		}
		this.cachedConflicts.delete(path);
		if (op.from) this.cachedConflicts.delete(op.from);
		const saved = this.stateManager.queue(path, op);
		if (!this.running) this.updateStatus(typeof navigator !== 'undefined' && !navigator.onLine ? 'Offline' : 'Pending',
			undefined, this.stats.status !== 'Pending' && this.stats.status !== 'Offline');
		await saved;
	}

	// The draft may only treat edits as conflicting when their last agreed
	// content is available and its checksum still matches this conflict.
	async readConflictBase(conflict: SyncStats['conflicts'][number]): Promise<string | undefined> {
		const entry = this.stateManager.get(conflict.originalPath);
		if (!conflict.baseHash || !entry?.etag || entry.etag !== conflict.baseHash || !/^[A-Za-z0-9_-]+$/.test(entry.driveId)) return;
		const adapter = this.app.vault.adapter;
		const path = `${this.stateManager.localDir}/${entry.driveId}.base`;
		try {
			const stat = await adapter.stat(path);
			if (!stat || stat.size > 512 * 1024) return;
			const bytes = await adapter.readBinary(path);
			const latest = this.stateManager.get(conflict.originalPath);
			if (bytes.byteLength > 512 * 1024 || digest(bytes) !== conflict.baseHash || latest?.driveId !== entry.driveId || latest?.etag !== entry.etag) return;
			return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
		} catch { return; }
	}

	async resolveConflict(conflict: SyncStats['conflicts'][number], choice: 'local' | 'remote' | 'merged', draft?: string) {
		const path = conflict.originalPath;
		if (this.isExcluded(path) || (this.stateManager.pending.get(path) && this.stateManager.pending.get(path)?.kind !== 'write')) {
			throw new Error('The file moved or was deleted. Sync and review again.');
		}
		// Journal the choice before leaving the reviewer. A running pass has its
		// own operation snapshot and cannot acknowledge this newer operation.
		await this.stateManager.queue(path, { kind: 'write', review: { choice, conflict, draft } });
		this.cachedConflicts.delete(path);
	}

	async reviewedVersions(path: string) {
		const entry = this.stateManager.get(path);
		if (!entry?.preserved) return;
		this.stateManager.set(path, { ...entry, preserved: undefined });
		await this.stateManager.save();
	}

	// History exclusively uses IDs already linked to this vault. Revalidate
	// every parent against Drive before listing, pinning or restoring.
	private async historyFile(path: string): Promise<{ rootId: string; file: DriveFile }> {
		if (!path || path.split('/').some(part => !part || part === '.' || part === '..' || /[\\:\x00-\x1f]/.test(part)) ||
			this.isExcluded(path) || isHiddenSyncPath(path)) throw new Error('Version history is available for synced vault files.');
		const state = this.stateManager;
		const root = state.get(ROOT);
		const entry = state.get(path);
		if (!root?.driveId || root.pendingCreate || !entry?.driveId || entry.folder || entry.deletedAt || entry.pendingCreate ||
			(this.selectedRootId && this.selectedRootId !== root.driveId) || state.paths.get(entry.driveId) !== path) {
			throw new Error('Sync this file before opening its history.');
		}
		const client = this.client;
		const folderId = this.folderId;
		const parent = folderId === 'root' ? (await client.getFile('root')).id : folderId;
		const liveRoot = await client.getFile(root.driveId);
		if (this.encryption) {
			if (!client.vaultCipher || !sameEncryption(this.encryption, client.vaultCipher.config) ||
				!sameEncryption(this.encryption, encryptionConfig(liveRoot.properties))) throw new Error('Unlock the correct encrypted vault before opening history.');
		} else if ((liveRoot.properties?.tetherSync && !isPlainVaultProtocol(liveRoot.properties.tetherSync)) || isEncryptedVaultProtocol(root.protocol)) {
			throw new Error('Unlock the encrypted vault before opening history.');
		}
		if (liveRoot.trashed || liveRoot.mimeType !== GOOGLE_FOLDER_MIME_TYPE || !liveRoot.parents?.includes(parent)) {
			throw new Error('The linked Drive vault moved. Check the connection, then sync.');
		}
		let parentId = root.driveId;
		const parts = path.split('/');
		let folderPath = '';
		for (const part of parts.slice(0, -1)) {
			folderPath = folderPath ? folderPath + '/' + part : part;
			const item = state.get(folderPath);
			if (!item?.folder || item.deletedAt || item.pendingCreate) throw new Error('The file moved. Sync before viewing history.');
			const folder = await client.getFile(item.driveId);
			if (folder.trashed || folder.mimeType !== GOOGLE_FOLDER_MIME_TYPE || folder.name !== part || !folder.parents?.includes(parentId)) {
				throw new Error('The Drive folder moved. Sync before viewing history.');
			}
			parentId = folder.id;
		}
		const file = await client.getFile(entry.driveId);
		if (file.trashed || !file.headRevisionId || file.mimeType.startsWith('application/vnd.google-apps.') ||
			file.name !== nameOf(path) || !file.parents?.includes(parentId) ||
			this.client !== client || this.folderId !== folderId || state.get(ROOT)?.driveId !== root.driveId ||
			state.get(path)?.driveId !== entry.driveId) throw new Error('This file changed or moved. Sync before opening history.');
		return { rootId: root.driveId, file };
	}

	private async historyLocalHash(path: string): Promise<string | undefined> {
		const stat = await this.safeStat(path);
		if (!stat || stat.type !== 'file' || stat.size > HISTORY_DOWNLOAD_LIMIT || !this.markdown(path)) return;
		const bytes = await this.app.vault.adapter.readBinary(path);
		if (bytes.byteLength !== stat.size || !this.sameLocalFile(stat, await this.safeStat(path))) return;
		const hash = digest(bytes);
		if (this.isOpenFilePath(path) && !this.canApplyOpenReview(path, hash)) return;
		return hash;
	}

	async historySnapshot(path: string): Promise<HistorySnapshot> {
		const identity = await this.historyFile(path);
		const agreed = this.stateManager.get(path);
		const clean = ![...this.stateManager.pending.keys()].some(key => key === path || path.startsWith(key + '/')) && !agreed?.upload && !agreed?.preserved?.length &&
			!this.stats.conflicts.some(conflict => conflict.originalPath === path) &&
			agreed?.etag && agreed.etag === identity.file.sha256Checksum && agreed.revision === identity.file.headRevisionId;
		const localHash = clean ? await this.historyLocalHash(path) : undefined;
		return { path, ...identity, localHash: localHash === agreed?.etag ? localHash : undefined };
	}

	private async verifyHistorySnapshot(snapshot: HistorySnapshot) {
		const latest = await this.historyFile(snapshot.path);
		if (latest.rootId !== snapshot.rootId || latest.file.id !== snapshot.file.id ||
			latest.file.headRevisionId !== snapshot.file.headRevisionId || latest.file.sha256Checksum !== snapshot.file.sha256Checksum) {
			throw new Error('A newer version is available. Refresh history before continuing.');
		}
		return latest.file;
	}

	async historyPage(snapshot: HistorySnapshot, pageToken?: string) {
		await this.verifyHistorySnapshot(snapshot);
		return this.client.listRevisionsPage(snapshot.file.id, pageToken);
	}


	// Current Drive head preview is read-only and never pins a revision.
	async historyCurrent(snapshot: HistorySnapshot): Promise<ArrayBuffer> {
		const file = await this.verifyHistorySnapshot(snapshot);
		const size = file.size === undefined ? NaN : Number(file.size);
		if (!Number.isSafeInteger(size) || size < 0 || size > HISTORY_DOWNLOAD_LIMIT || !file.sha256Checksum) {
			throw new Error('The current Drive version is too large or cannot be verified for preview.');
		}
		const bytes = await this.client.downloadFile(file.id);
		if (bytes.byteLength !== size || digest(bytes) !== file.sha256Checksum) throw new Error('The current Drive version failed integrity verification.');
		await this.verifyHistorySnapshot(snapshot);
		return bytes;
	}

	async openHistoryVersion(snapshot: HistorySnapshot, revision: DriveRevision, keep: boolean, history?: HistoryReadOptions): Promise<ArrayBuffer> {
		await this.verifyHistorySnapshot(snapshot);
		if (revision.id === snapshot.file.headRevisionId) throw new Error('This is the current version.');
		const latest = await this.client.getRevision(snapshot.file.id, revision.id);
		const size = latest.size === undefined ? NaN : Number(latest.size);
		if (!Number.isSafeInteger(size) || size < 0 || size > HISTORY_DOWNLOAD_LIMIT || !latest.md5Checksum) {
			throw new Error('This version cannot be safely opened on this device. Use Manage versions in Google Drive.');
		}
		if (!latest.keepForever) {
			if (!keep) throw new Error('Choose Keep and preview to open this version.');
			await this.client.pinRevision(snapshot.file.id, revision.id);
		}
		// Readable historic Markdown is legitimate after enabling encryption,
		// but damaged binary data must never be treated as restorable text.
		const bytes = await this.client.downloadRevision(snapshot.file.id, revision.id, history);
		if (this.markdown(snapshot.path)) {
			try { new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
			catch { throw new Error('This historical note is not valid UTF-8 text. Nothing was replaced.'); }
		}
		await this.verifyHistorySnapshot(snapshot);
		return bytes;
	}

	// Called while the plugin holds its sync slot. Restoring an older revision
	// is a local edit followed by ordinary reconciliation, never a blind PATCH
	// of the Drive head. Simultaneous remote edits still use conflict handling.
	async restoreHistoryVersion(snapshot: HistorySnapshot, revision: DriveRevision, asCopy: boolean, history?: HistoryReadOptions): Promise<string> {
		if (this.running) throw new Error('Wait for sync to finish before restoring a version.');
		const path = snapshot.path;
		const bytes = await this.openHistoryVersion(snapshot, revision, false, history);
		if (asCopy) {
			// Attachments and notes can always be restored non-destructively.
			// Use Obsidian's create API: it refuses to overwrite existing files.
			const dot = path.lastIndexOf('.');
			const stem = dot > path.lastIndexOf('/') + 1 ? path.slice(0, dot) : path;
			const extension = dot > path.lastIndexOf('/') + 1 ? path.slice(dot) : '';
			const stamp = new Date(revision.modifiedTime);
			const label = Number.isFinite(stamp.getTime()) ? stamp.toISOString().slice(0, 10) : 'version';
			for (let i = 1; i <= 100; i++) {
				const copy = stem + ' (restored ' + label + (i === 1 ? '' : ' ' + i) + ')' + extension;
				if (await this.app.vault.adapter.exists(copy)) continue;
				await this.verifyHistorySnapshot(snapshot);
				await this.app.vault.createBinary(copy, bytes);
				await this.queueChange(copy, { kind: 'write' });
				return copy;
			}
			throw new Error('Too many restored copies. Rename one and try again.');
		}
		if (!snapshot.localHash || !this.markdown(path) || typeof this.app.vault.process !== 'function') {
			throw new Error('Sync the current note first, or restore a separate copy.');
		}
		const before = await this.historySnapshot(path);
		if (before.localHash !== snapshot.localHash || before.rootId !== snapshot.rootId ||
			before.file.id !== snapshot.file.id || before.file.headRevisionId !== snapshot.file.headRevisionId ||
			before.file.sha256Checksum !== snapshot.file.sha256Checksum) {
			throw new Error('The current note changed since you opened history. Sync and review again.');
		}
		const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
		if (digest(new TextEncoder().encode(text).buffer) !== digest(bytes)) throw new Error('This version cannot be safely restored as text. Save a copy instead.');
		// The current data has been independently verified on both sides.
		// Preserve the exact current Drive head so it remains recoverable.
		await this.client.pinRevision(snapshot.file.id, snapshot.file.headRevisionId!);
		const latest = await this.historySnapshot(path);
		if (latest.localHash !== snapshot.localHash || latest.file.headRevisionId !== snapshot.file.headRevisionId ||
			latest.rootId !== snapshot.rootId || latest.file.id !== snapshot.file.id) {
			throw new Error('The current note changed while preserving it. Refresh history before restoring.');
		}
		const file = this.app.vault.getAbstractFileByPath(path);
		if (!(file instanceof TFile)) throw new Error('The note was moved or deleted.');
		// Persist the operation before writing. If the app closes midway,
		// normal sync determines whether the change actually happened.
		if (this.stateManager.pending.has(path)) throw new Error('A newer edit is queued. Sync and review again.');
		await this.queueChange(path, { kind: 'write' });
		await this.verifyHistorySnapshot(snapshot);
		await this.app.vault.process(file, current => {
			const pending = this.stateManager.pending.get(path);
			if (file.path !== path || pending?.kind !== 'write' || pending.review ||
				digest(new TextEncoder().encode(current).buffer) !== snapshot.localHash ||
				(this.isOpenFilePath(path) && !this.canApplyOpenReview(path, snapshot.localHash!))) {
				throw new Error('The note changed while restoring. Nothing was overwritten.');
			}
			return text;
		});
		return path;
	}

	private async reconcile(options: SyncOptions) {
		if (!this.folderId) throw new Error('Select a Drive folder in Tether settings.');
		this.silent = !!options.silent;
		this.statusUpdateIntervalMs = options.statusUpdateIntervalMs ?? (Platform.isMobileApp ? MOBILE_STATUS_UPDATE_MS : MANUAL_STATUS_UPDATE_MS);
		this.stopRequested = false;
		this.activeFiles.clear();
		this.stats.activeFiles = [];
		this.refreshWorkerPolicy();
		this.folderCache.clear();
		this.remoteFolderCache.clear();
		this.blocked.clear();
		this.checked.clear();
		this.forceRead.clear();
		this.remoteRetries.clear();
		this.attemptedRemote.clear();
		this.hiddenDeferred.clear();
		syncDiagnostics.startSession('sync');
		this.updateStatus('Syncing', {
			automatic: !!options.silent,
			previousWaiting: visibleDeferred(this.stats).filter(isWaitingForClose),
			backgroundCheck: !!options.silent && this.stats.status === 'Synced' && ![...this.stateManager.pending.keys()].some(path => !isHiddenSyncPath(path)),
			processed: 0, totalFiles: 0, failed: 0, errors: [], conflicts: [], deferred: [], detail: '', currentFile: '', transfer: undefined,
			discovery: this.selectedRootId && this.stateManager.paths.size <= 1 && !this.stateManager.get(ROOT)?.changeToken
				? { folders: 0, items: 0 } : undefined
		}, true);
		const state = this.stateManager;
		try {
			await state.save();
			const root = await this.ensureVaultRoot(this.app.vault.getName(), options.selectedVault);
			this.folderCache.set('', root);
			await this.cleanupAdditionalPluginData(root);
			const operations = new Map(state.pending);
			// Queued writes/deletes/moves from a previously interrupted restore
			// cannot escape the guard. A cross-boundary move must not move a
			// remote settings file out of its configuration folder.
			for (const [path, op] of operations) {
				const original = op.id && state.paths.get(op.id);
				if (this.isProtectedConfig(path) || (op.from && this.isProtectedConfig(op.from)) ||
					(original && this.isProtectedConfig(original)) ||
					this.isExcluded(path) || (op.from && this.isExcluded(op.from)) ||
					(original && this.isExcluded(original))) {
					operations.delete(path);
					state.ack(path, op);
				}
			}
			await state.save();
			const hadCursor = !!state.get(ROOT)?.changeToken;
			const writes = new Set<string>(options.localPaths);
			for (const [path, op] of operations) {
				this.forceRead.add(path);
				if (op.kind === 'write') writes.add(path);
				if (op.review) {
					this.decisions.set(path, op.review);
					this.cachedConflicts.delete(path);
				}
			}
			await this.applyMoves(operations, root, writes);
			await this.applyDeletes(operations);
			await state.save();
			this.throwIfStopped();
			// Resolve chosen files before general discovery or bulk transfers.
			// Fetch the current Drive head, never trust a cached comparison.
			for (const [path, decision] of this.decisions) {
				const op = operations.get(path);
				if (!op || state.pending.get(path) !== op || this.blocked.has(path)) continue;
				this.stats.currentFile = path;
				const stat = await this.safeStat(path);
				if (!stat || stat.type !== 'file') {
					await state.clearReview(path, decision);
					this.addDeferredFile(path, 'The reviewed file moved or was deleted. Review the latest copies.');
					continue;
				}
				try {
					await this.processLocalPath(path, root);
				} catch (error) {
					if (error instanceof SyncStoppedError || isSessionExpiredError(error)) throw error;
					this.addDeferredFile(path, 'Saved choice could not be applied: ' + this.getErrorMessage(error));
				}
				if (!this.blocked.has(path)) {
					const agreed = state.get(path);
					const expected = decision.choice === 'local' ? decision.conflict.hash :
						decision.choice === 'merged' && decision.draft !== undefined ? digest(new TextEncoder().encode(decision.draft).buffer) : undefined;
					if (agreed?.etag && !agreed.deletedAt && !agreed.preserved?.length &&
						(expected ? agreed.etag === expected : agreed.revision === decision.conflict.revision)) {
						state.ack(path, op);
						await state.save();
						this.checked.add(path);
						this.decisions.delete(path);
					} else {
						this.addDeferredFile(path, 'The reviewed copy could not be confirmed. Check both versions.');
					}
				}
				this.refreshConflicts();
			}
			await this.pullFromRemote(root);
			await this.cleanupAdditionalPluginData(root);
			// Linked devices may already have a change cursor and bad defaults
			// recorded as the agreed baseline. Re-read the settings subtree once
			// per guarded session, including unchanged Drive revisions.
			if (this.protectConfiguration && !this.configurationInventoryComplete) {
				if (hadCursor) await this.refreshConfiguration(root);
				this.configurationInventoryComplete = !this.stats.failed &&
					![...this.hiddenDeferred].some(path => this.isConfigurationPath(path));
			}
			for (const [path, op] of operations) {
				if (!op.id || op.kind === 'delete') continue;
				const moved = state.paths.get(op.id);
				if (moved && moved !== path) {
					this.forceRead.add(moved);
					writes.add(moved);
				}
			}
			if (!this.stats.failed) {
				const scan = !this.lastLocalScanAt || Date.now() - this.lastLocalScanAt >= LOCAL_INVENTORY_INTERVAL_MS ||
					options.scan || Array.from(operations.values()).some(op => op.folder && op.kind !== 'delete');
				await this.pushToRemote(root, scan ? undefined : writes);
				// A completed inventory is still valid while a note waits for review.
				if (scan && !this.stats.failed) this.lastLocalScanAt = Date.now();
			}
			this.throwIfStopped();
			if (!this.stats.failed) {
				const cursor = state.get(ROOT)?.changeToken;
				if (cursor) await this.saveChangeToken(root, cursor);
				for (const [path, op] of operations) {
					if (!op.review && !this.blocked.has(path) && !this.blocked.has(op.from || path)) state.ack(path, op);
				}
			}
			// Unacknowledged remote changes stay behind the cursor. Only local
			// work needs an explicit retry if we found it during an inventory.
			for (const { path } of this.stats.deferred) {
				if (!state.pending.has(path) && state.get(path)?.preserved) await state.queue(path, { kind: 'write', retry: true });
			}
			const visiblePending = [...state.pending.keys()].some(path => !isHiddenSyncPath(path));
			const success = !this.stats.failed && !this.stats.conflicts.length && !this.stats.deferred.length && !visiblePending;
			if (success) {
				const lastSuccess = new Date().toISOString();
				if (this.stats.processed || !state.get(ROOT)?.lastSuccess) state.set(ROOT, { ...state.get(ROOT)!, lastSuccess });
			}
			await state.save();
			if (!this.stats.failed) await this.cleanupSyncedRecoveryCopies();
			const status = this.stats.failed ? 'Failed' : this.stats.conflicts.length ? 'Conflict'
				: this.stats.deferred.length || visiblePending ? 'Pending' : 'Synced';
			if (status === 'Synced') {
				const lastSuccess = state.get(ROOT)?.lastSuccess;
				if (lastSuccess) this.stats.lastSync = new Date(lastSuccess).toLocaleString();
			}
			this.updateStatus(status, { currentFile: '', detail: '', transfer: undefined, previousWaiting: this.stats.failed ? this.stats.previousWaiting : undefined }, true);
			syncDiagnostics.endSession(status, this.stats);
			if (!this.silent) new Notice(status === 'Synced' ? 'Vault synced.' : 'Check the Tether sidebar for files that need attention.');
		} catch (error) {
			const stopped = error instanceof SyncStoppedError;
			const offline = typeof navigator !== 'undefined' && navigator.onLine === false;
			const message = error instanceof GoogleDriveApiError && error.hint ? error.hint : this.getErrorMessage(error);
			if (!stopped) {
				this.stats.failed++;
				this.stats.errors.push({ path: this.stats.currentFile || 'Sync', message });
				syncDiagnostics.error(message, this.stats.currentFile);
			}
			this.updateStatus(stopped ? 'Pending' : offline ? 'Offline' : 'Failed', { discovery: undefined }, true);
			throw error;
		} finally {
			this.activeFiles.clear();
			this.stats.activeFiles = [];
			this.decisions.clear();
			this.remoteFolderCache.clear();
			this.checked.clear();
			this.forceRead.clear();
		}
	}

	private async pullFromRemote(root: string) {
		const rootEntry = this.stateManager.get(ROOT);
		const token = rootEntry?.changeToken;
		for (const retry of rootEntry?.remoteRetries ?? []) this.remoteRetries.set(retry.id, retry);
		if (token) {
			try {
				const next = await this.pullChanges(root, token);
				if (next) {
					await this.saveChangeToken(root, next);
					return;
				}
			} catch (error) {
				if (!(error instanceof GoogleDriveApiError) || (error.status !== 410 &&
					error.reason !== 'invalidPageToken' && error.reason !== 'pageTokenExpired')) throw error;
			}
		}
		const start = await this.client.getStartPageToken();
		// A new device has no tracked IDs to move or delete. Start with the
		// first complete folder. Rebuilding an existing index still needs the
		// complete tree before interpreting paths, moves or trash.
		if (!token && root === this.selectedRootId && this.stateManager.paths.size === 1) {
			await this.restoreVault(root);
			await this.saveChangeToken(root, start);
			return;
		}
		this.updateStatus('Syncing', { discovery: { folders: 0, items: 0 } }, true);
		const missing = new Set<string>();
		for (const key in this.stateManager.state) {
			const entry = this.stateManager.get(key)!;
			if (key !== ROOT && !entry.deletedAt && !entry.pendingCreate && !this.isExcluded(key)) missing.add(entry.driveId);
		}
		const items = new Map<string, DriveFile>();
		await this.collectTree(root, '', items, true);
		this.stats.discovery = undefined;
		for (const id of items.keys()) missing.delete(id);
		for (const id of missing) {
			const path = this.stateManager.paths?.get(id) || 'Drive';
			const current = await this.lookup(id);
			if (current && (current.trashed || current.parents?.some(parent => parent === root || items.has(parent)))) items.set(id, current);
			else this.rememberMissing(id, path);
		}
		if (!items.size && [...missing].some(id => !isHiddenSyncPath(this.stateManager.paths.get(id) || 'Drive'))) throw new Error('Drive returned an empty inventory. Check the linked folder.');
		await this.applyRemote(root, items);
		await this.saveChangeToken(root, start);
	}

	private async restoreVault(root: string) {
		const folders: { id: string; path: string; file?: DriveFile }[] = [{ id: root, path: '' }];
		const seen = new Set([root]);
		const attachments = new Map<string, DriveFile>();
		const listings = new Map<string, Promise<{ files: DriveFile[] } | { error: unknown }>>();
		let next = 0;
		let found = 0;
		// Prefetch metadata only. Canonical names, folders and file writes still
		// go through the same ordered checks as every other reconciliation.
		const prefetch = () => {
			const limit = this.refreshWorkerPolicy();
			while (next < folders.length && listings.size < limit) {
				const { id } = folders[next++];
				const cached = this.remoteFolderCache.get(id);
				const request = cached ? Promise.resolve(cached) : this.client.listFiles(id);
				listings.set(id, request.then(files => ({ files }), error => ({ error })));
			}
		};
		try {
			prefetch();
			for (let i = 0; i < folders.length; i++) {
				this.throwIfStopped();
				const { id, path, file } = folders[i];
				const result = await listings.get(id)!;
				listings.delete(id);
				if ('error' in result) throw result.error;
				this.throwIfStopped();
				const children = await this.listCanonicalRemoteItems(id, path, result.files);
				const notes = new Map<string, DriveFile>();
				if (file) notes.set(id, file);
				for (const child of children) {
					if (seen.has(child.id) || !child.parents?.includes(id)) throw new Error('The Drive folder changed during setup. Retry sync.');
					seen.add(child.id);
					if (child.mimeType === GOOGLE_FOLDER_MIME_TYPE) {
						folders.push({ id: child.id, path: this.remotePath(path, child.name), file: child });
					} else if (this.markdown(child.name)) notes.set(child.id, child);
					else attachments.set(child.id, child);
				}
				found += children.length;
				this.updateStatus('Syncing', { discovery: { folders: i + 1, items: found } }, i === 0);
				prefetch();
				if (notes.size) await this.applyRemote(root, notes);
			}
			this.stats.discovery = undefined;
			await this.applyRemote(root, attachments);
		} finally {
			await Promise.all(listings.values());
			this.stats.discovery = undefined;
		}
	}

	private rememberMissing(id: string, path: string) {
		this.remoteRetries.set(id, { id, path, after: Date.now() + MISSING_RECHECK_MS });
		this.addDeferredFile(path, 'Drive copy is unavailable. Tether will recheck it automatically.');
	}

	private async saveChangeToken(rootId: string, token: string) {
		if (this.stats.failed || this.stats.conflicts.some(item => !this.stateManager.pending?.has(item.originalPath))) return;
		// Persist each deferred remote ID together with the new cursor. A
		// single open note or missing item must not replay the entire vault.
		for (const path of [...this.stats.deferred.map(item => item.path), ...this.hiddenDeferred]) {
			const id = this.attemptedRemote.get(path) ?? this.stateManager.get(path)?.driveId;
			if (id && id !== rootId) {
				if (!this.remoteRetries.has(id)) this.remoteRetries.set(id, { id, path });
			} else if (!this.stateManager.pending.has(path)) return;
		}
		const root = this.stateManager.get(ROOT);
		if (root?.driveId !== rootId) throw new Error('Drive vault folder changed during sync.');
		const remoteRetries = [...this.remoteRetries.values()];
		if (root.changeToken === token && JSON.stringify(root.remoteRetries ?? []) === JSON.stringify(remoteRetries)) return;
		this.stateManager.set(ROOT, { ...root, changeToken: token, remoteRetries: remoteRetries.length ? remoteRetries : undefined });
		try {
			await this.stateManager.save();
		} catch (error) {
			this.stateManager.set(ROOT, root);
			throw error;
		}
	}

	private async pullChanges(root: string, pageToken: string): Promise<string | undefined> {
		const items = new Map<string, DriveFile>();
		const paths = this.stateManager.paths;
		const removed = new Set<string>();
		const seen = new Set<string>();
		for (;;) {
			this.throwIfStopped();
			if (seen.has(pageToken)) throw new Error('Drive repeated a change page.');
			seen.add(pageToken);
			const page = await this.client.listChangesPage(pageToken);
			for (const change of page.changes) {
				let file = change.file;
				const tracked = paths?.has(change.fileId);
				if (change.fileId === root) {
					if (!file || file.trashed || change.removed) throw new Error('The linked vault folder is unavailable.');
					await this.applyPluginDataPolicy(file);
					continue;
				}
				if (!file || change.removed) {
					items.delete(change.fileId);
					if ((tracked && !this.stateManager.get(paths.get(change.fileId)!)?.deletedAt) || this.remoteRetries.has(change.fileId)) removed.add(change.fileId);
					continue;
				}
				removed.delete(change.fileId);
				const parent = file.parents?.[0];
				if (!tracked && parent !== root && (!parent || !paths?.has(parent))) continue;
				if (this.client.decodeVaultFile) file = await this.client.decodeVaultFile(file);
				if (file.mimeType === GOOGLE_FOLDER_MIME_TYPE && !tracked && !file.trashed) {
					const folder = this.remotePath(parent === root ? '' : paths.get(parent!)!, file.name);
					if (this.isExcluded(folder)) continue;
					await this.collectTree(file.id, folder, items);
				}
				items.set(file.id, file);
			}
			if (!page.nextPageToken) {
				if (!page.newStartPageToken) throw new Error('Drive did not finish the change listing.');
				// Recheck only previously deferred IDs, not the entire folder tree.
				for (const id of removed) {
					const path = paths.get(id) ?? this.remoteRetries.get(id)?.path;
					if (path) this.remoteRetries.set(id, { id, path });
				}
				for (const retry of [...this.remoteRetries.values()]) {
					this.throwIfStopped();
					if (items.has(retry.id)) continue;
					if (retry.after && Date.now() < retry.after) {
						this.addDeferredFile(retry.path, 'Drive copy is unavailable. Tether will recheck it automatically.');
						continue;
					}
					const current = await this.lookup(retry.id);
					if (current) {
						items.set(current.id, current);
						const parent = current.parents?.[0];
						if (!current.trashed && current.mimeType === GOOGLE_FOLDER_MIME_TYPE && !paths.has(current.id) &&
							parent && (parent === root || paths.has(parent))) {
							const folder = this.remotePath(parent === root ? '' : paths.get(parent)!, current.name);
							if (!this.isExcluded(folder)) await this.collectTree(current.id, folder, items);
						}
					} else this.rememberMissing(retry.id, retry.path);
				}
				await this.applyRemote(root, items);
				return page.newStartPageToken;
			}
			pageToken = page.nextPageToken;
		}
	}

	private async collectTree(folder: string, path: string, items: Map<string, DriveFile>, showDiscovery = false) {
		const folders = [{ id: folder, path }];
		const seen = new Set([folder]);
		let scanned = 0;
		// Fetch sibling listings concurrently, but canonicalize and apply
		// metadata in order. No writes or deletion decisions use a partial tree.
		for (let offset = 0; offset < folders.length;) {
			this.throwIfStopped();
			const batch = folders.slice(offset, offset + this.refreshWorkerPolicy());
			offset += batch.length;
			const results = await Promise.allSettled(batch.map(({ id }) =>
				this.remoteFolderCache.has(id) ? Promise.resolve(this.remoteFolderCache.get(id)!) : this.client.listFiles(id)));
			for (let i = 0; i < batch.length; i++) {
				this.throwIfStopped();
				const result = results[i];
				if (result.status === 'rejected') throw result.reason;
				const current = batch[i];
				const children = await this.listCanonicalRemoteItems(current.id, current.path, result.value);
				for (const file of children) {
					this.throwIfStopped();
					if (seen.has(file.id)) throw new Error('Drive returned a circular or repeated folder path.');
					seen.add(file.id);
					items.set(file.id, file);
					if (file.mimeType === GOOGLE_FOLDER_MIME_TYPE) folders.push({ id: file.id, path: this.remotePath(current.path, file.name) });
				}
				scanned++;
				if (showDiscovery) this.updateStatus('Syncing', { discovery: { folders: scanned, items: items.size } });
			}
		}
	}

	private async applyRemote(root: string, items: Map<string, DriveFile>) {
		const tombstones = new Set<string>();
		const paths = this.stateManager.paths;
		const order = (file: DriveFile) => file.mimeType === GOOGLE_FOLDER_MIME_TYPE ? 0 : /\.md$/i.test(file.name) ? 1 : 2;
		const changes = Array.from(items.values()).sort((a, b) => order(a) - order(b));
		this.stats.totalFiles += changes.length;
		const visiting = new Set<string>();
		const apply = async (file: DriveFile) => {
			if (!items.has(file.id)) return;
			if (visiting.has(file.id)) throw new Error('Drive returned a circular folder path.');
			visiting.add(file.id);
			const parent = file.parents?.[0];
			if (parent && items.has(parent)) await apply(items.get(parent)!);
			items.delete(file.id);
			const applyItem = async () => {
				const old = paths?.get(file.id);
				const previous = old ? this.stateManager.get(old) : undefined;
				const priorRetry = this.remoteRetries.get(file.id);
				this.remoteRetries.delete(file.id);
				if (old) this.attemptedRemote.set(old, file.id);
				if (file.trashed) {
					if (old && !previous?.deletedAt) tombstones.add(old);
					return;
				}
				if (previous?.deletedAt) {
					file = await this.client.getFile(file.id);
					if (file.trashed) return;
				}
				const folder = parent === root ? '' : parent && paths?.get(parent);
				if (folder === undefined || !parent || (folder && !this.stateManager.get(folder)?.folder)) {
					const parentRetry = parent && (this.remoteRetries.get(parent)?.path ??
						[...this.attemptedRemote].find(([, id]) => id === parent)?.[0]);
					const retryPath = old || priorRetry?.path || (parentRetry && this.remotePath(parentRetry, file.name));
					if (retryPath) this.rememberMissing(file.id, retryPath);
					else if (parent && changes.some(item => item.id === parent)) throw new Error('A Drive folder could not be indexed. Retrying its changes.');
					return;
				}
				const path = this.remotePath(folder, file.name);
				if (this.cloudPluginDataPolicy === 'off' && this.isAdditionalPluginData(path)) {
					this.nextPluginDataCleanup = 0;
					return;
				}
				this.attemptedRemote.set(path, file.id);
				const target = this.stateManager.get(path);
				const hiddenReplacement = isHiddenSyncPath(path) && target && target.driveId !== file.id && this.remoteRetries.has(target.driveId);
				if (this.isExcluded(path) || (this.blocked.has(path) && !hiddenReplacement) || (old && this.blocked.has(old) && !hiddenReplacement)) return;
				if (target && target.driveId !== file.id && !target.deletedAt) {
					if (hiddenReplacement && !target.folder && file.mimeType !== GOOGLE_FOLDER_MIME_TYPE) {
						const original = await this.lookup(target.driveId);
						if (!original || original.trashed) {
							// A verified file replaced the missing hidden ID. Compare
							// its content with local bytes, preserving the losing copy.
							this.remoteRetries.delete(target.driveId);
							this.hiddenDeferred.delete(path);
							this.blocked.delete(path);
							this.stateManager.remove(path);
						} else {
							this.addDeferredFile(path, 'Two Drive items have the same path. Rename one in Drive.');
							return;
						}
					} else {
						this.addDeferredFile(path, 'Two Drive items have the same path. Rename one in Drive.');
						return;
					}
				}
				if (old && old !== path && !previous?.deletedAt) await this.moveLocal(old, path);
				this.stats.currentFile = path;
				try { await this.processRemoteFile(path, file); }
				catch (error) {
					if (!isHiddenSyncPath(path) || error instanceof SyncStoppedError || isSessionExpiredError(error)) throw error;
					this.addDeferredFile(path, this.getErrorMessage(error));
				}
				this.checked.add(path);
			};
			await applyItem();
			this.stats.processed++;
			await this.afterWorkItem();
		};
		// Resolve every folder, rename, and tombstone serially before independent content work.
		for (const file of changes) if (file.mimeType === GOOGLE_FOLDER_MIME_TYPE || file.trashed) await apply(file);
		const leafPath = (file: DriveFile) => {
			const parent = file.parents?.[0];
			const folder = parent === root ? '' : parent ? paths?.get(parent) : undefined;
			return folder === undefined || !parent ? undefined : this.remotePath(folder, file.name);
		};
		const counts = new Map<string, number>();
		for (const file of changes) {
			if (!items.has(file.id)) continue;
			const path = leafPath(file)?.toLowerCase();
			if (path !== undefined) counts.set(path, (counts.get(path) ?? 0) + 1);
		}
		const independent: DriveFile[] = [];
		for (const file of changes) {
			if (!items.has(file.id)) continue;
			const path = leafPath(file);
			const old = paths?.get(file.id);
			const previous = old ? this.stateManager.get(old) : undefined;
			const target = path === undefined ? undefined : this.stateManager.get(path);
			if (path === undefined || counts.get(path.toLowerCase()) !== 1 || (old && old !== path) ||
				previous?.deletedAt || (target && target.driveId !== file.id) || items.has(file.parents?.[0] || '')) {
				await apply(file);
			} else independent.push(file);
		}
		// Reassess actual Drive backoff between bounded windows, including a long first download.
		for (let offset = 0; offset < independent.length; offset += 64) {
			await this.runFileWorkers(independent.slice(offset, offset + 64), file => leafPath(file) || file.name, apply);
		}
		if (tombstones.size) await this.applyTrash(tombstones);
	}

	private async refreshConfiguration(root: string) {
		const config = this.app.vault.configDir || '.obsidian';
		const folders = (await this.client.listFiles(root)).filter(file =>
			file.mimeType === GOOGLE_FOLDER_MIME_TYPE && file.name.toLowerCase() === config.toLowerCase());
		if (folders.length > 1) throw new Error('Duplicate Drive configuration folders. Review them before restoring settings.');
		if (!folders.length) return;
		const items = new Map([[folders[0].id, folders[0]]]);
		await this.collectTree(folders[0].id, config, items);
		// A stat-based shortcut could otherwise mistake the runtime rewrite
		// immediately following a download for the restored settings.
		for (const [path, entry] of Object.entries(this.stateManager.state))
			if (this.isConfigurationPath(path) && items.has(entry.driveId)) this.forceRead.add(path);
		await this.applyRemote(root, items);
	}

	private async pushToRemote(root: string, changed?: ReadonlySet<string>) {
		const local = changed ?? await this.collectLocalPathSet('');
		if (!changed && this.stateManager.paths) {
			// A missing local path without a recorded delete is never an
			// instruction to remove the Drive copy. Recover it by ID.
			const missing = new Map<string, DriveFile>();
			for (const path in this.stateManager.state) {
				const entry = this.stateManager.get(path)!;
				if (path === ROOT || entry.deletedAt || entry.pendingCreate || this.isExcluded(path) || local.has(path) ||
					this.blocked.has(path) || this.stateManager.pending.has(path)) continue;
				const file = await this.lookup(entry.driveId);
				if (file) missing.set(file.id, file);
				else this.rememberMissing(entry.driveId, path);
			}
			if (missing.size) await this.applyRemote(root, missing);
		}
		const paths = Array.from(local).filter(path => !this.checked.has(path) && !this.blocked.has(path));
		const priority = (path: string) => (this.stateManager.pending?.has(path) ? 2 : 0) + (/\.md$/i.test(path) ? 1 : 0);
		paths.sort((a, b) => priority(b) - priority(a));
		this.stats.totalFiles += paths.length;
		const process = async (path: string, parallel = false) => {
			this.throwIfStopped();
			if (this.isExcluded(path) || this.blocked.has(path)) {
				this.stats.processed++;
				await this.afterWorkItem();
				return true;
			}
			this.stats.currentFile = path;
			try { if (await this.processLocalPath(path, root, parallel) === false) return false; }
			catch (error) {
				if (!isHiddenSyncPath(path) || error instanceof SyncStoppedError || isSessionExpiredError(error)) throw error;
				this.addDeferredFile(path, this.getErrorMessage(error));
			}
			if (this.blocked.has(path) && this.stateManager.pending && !this.stateManager.pending.has(path)) {
				await this.stateManager.queue(path, { kind: 'write', retry: true });
			}
			this.stats.processed++;
			await this.afterWorkItem();
			return true;
		};
		const counts = new Map<string, number>();
		for (const path of paths) {
			const key = path.toLowerCase();
			counts.set(key, (counts.get(key) ?? 0) + 1);
		}
		for (let offset = 0; offset < paths.length; offset += 64) {
			const candidates: { path: string; key: string }[] = [];
			// This preflight never overlaps uploads. Folder creation and duplicate consolidation
			// are structural operations; prepare their caches before scheduling independent files.
			for (const path of paths.slice(offset, offset + 64)) {
				this.throwIfStopped();
				if (this.isProtectedConfig(path) || this.isExcluded(path) || this.blocked.has(path)) { await process(path); continue; }
				const stat = await this.safeStat(path);
				const entry = this.stateManager.get(path);
				if (!stat || stat.type === 'folder' || entry?.deletedAt || counts.get(path.toLowerCase()) !== 1 ||
					(entry && this.stateManager.paths && this.stateManager.paths.get(entry.driveId) !== path)) {
					await process(path);
					continue;
				}
				if (entry?.etag && !entry.upload && !entry.preserved && !this.forceRead.has(path) && this.unchanged(entry, stat)) {
					this.stats.processed++;
					await this.afterWorkItem();
					continue;
				}
				const parent = await this.ensureRemotePathByPath(parentOf(path), root);
				if (!entry) await this.listCanonicalRemoteItems(parent, parentOf(path));
				candidates.push({ path, key: parent ? parent + '/' + nameOf(path).toLowerCase() : path.toLowerCase() });
			}
			const remoteKeys = new Map<string, number>();
			for (const item of candidates) remoteKeys.set(item.key, (remoteKeys.get(item.key) ?? 0) + 1);
			const deferred: string[] = [];
			await this.runFileWorkers(candidates.filter(item => remoteKeys.get(item.key) === 1), item => item.path, async item => {
				if (!await process(item.path, true)) deferred.push(item.path);
			});
			// Races that turned a file into a structural operation, or aliasing names, run alone.
			for (const item of candidates) if (remoteKeys.get(item.key) !== 1) deferred.push(item.path);
			for (const path of deferred) await process(path);
		}
	}

	private refreshWorkerPolicy() {
		const network = typeof navigator === 'undefined' ? undefined :
			(navigator as Navigator & { connection?: { saveData?: boolean; effectiveType?: string; downlink?: number } }).connection;
		const policy = fileWorkerPolicy(Platform.isMobileApp, network, !!this.client.recentRateLimit);
		this.stats.workerLimit = policy.limit;
		this.stats.workerLimitReason = policy.reason;
		return policy.limit;
	}

	private async runFileWorkers<T>(items: T[], pathOf: (item: T) => string, work: (item: T) => Promise<unknown>) {
		if (!items.length) return;
		const limit = this.refreshWorkerPolicy();
		let next = 0;
		let failure: { path: string; error: unknown } | undefined;
		const worker = async () => {
			while (!failure && next < items.length) {
				const item = items[next++];
				const path = pathOf(item);
				try {
					this.throwIfStopped();
					this.activeFiles.set(path, { path });
					this.stats.activeFiles = Array.from(this.activeFiles.values());
					// Let all slots register before the throttled first dashboard render.
					await Promise.resolve();
					this.updateStatus('Syncing', { currentFile: path });
					await work(item);
				} catch (error) {
					failure ??= { path, error };
				} finally {
					this.activeFiles.delete(path);
					this.stats.activeFiles = Array.from(this.activeFiles.values());
				}
			}
		};
		// Drain all started work before any error can advance the cursor or clear shared state.
		await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
		if (failure) {
			this.stats.currentFile = failure.path;
			throw failure.error;
		}
		this.stats.currentFile = '';
		this.stats.transfer = undefined;
	}

	private async lookup(id: string) {
		try { return await this.client.getFile(id); }
		catch (error) {
			if (this.isNotFound(error)) return undefined;
			throw error;
		}
	}

	private async moveLocal(from: string, to: string) {
		const adapter = this.app.vault.adapter;
		if (await adapter.exists(from)) {
			if (await adapter.exists(to) && from.toLowerCase() !== to.toLowerCase()) {
				throw new Error(`Cannot move ${from} over ${to}. Rename the local copy first.`);
			}
			await this.ensureLocalPath(parentOf(to));
			this.applyingRemotePaths.add(from);
			this.applyingRemotePaths.add(to);
			try {
				await adapter.rename(from, to);
			} finally {
				this.applyingRemotePaths.delete(from);
				this.applyingRemotePaths.delete(to);
			}
		}
		this.stateManager.move(from, to);
		if (this.forceRead.has(from)) this.forceRead.add(to);
		this.folderCache.clear();
		this.remoteFolderCache.clear();
	}

	private async applyMoves(operations: Map<string, Operation>, root: string, writes: Set<string>) {
		const state = this.stateManager;
		// Offline folder renames rewrite queued child destinations. Move their
		// parents first so a child never creates a second destination folder.
		const moves = Array.from(operations).filter(([, op]) => op.kind === 'move');
		moves.sort(([a], [b]) => a.split('/').length - b.split('/').length);
		for (const [path, op] of moves) {
			if (!op.from || !op.id) continue;
			this.throwIfStopped();
			const original = state.paths.get(op.id);
			if (original === path) { writes.add(path); continue; }
			if (!original || !await this.safeStat(path)) {
				this.addDeferredFile(path, 'The moved file is unavailable. Check the local folder.');
				continue;
			}
			const existing = state.get(path);
			if (existing && !existing.deletedAt && existing.driveId !== op.id) throw new Error(`Move blocked. Check both files at ${path}.`);
			let remote = await this.client.getFile(op.id);
			const oldParent = remote.parents?.[0];
			if (oldParent && !state.paths.has(oldParent)) {
				const parents = new Map<string, DriveFile>();
				let next: string | undefined = oldParent;
				while (next && !state.paths.has(next)) {
					if (parents.has(next)) throw new Error('Drive returned a circular folder path.');
					const item: DriveFile = await this.client.getFile(next);
					if (item.trashed || item.mimeType !== GOOGLE_FOLDER_MIME_TYPE) throw new Error('The Drive parent folder is unavailable.');
					parents.set(next, item);
					next = item.parents?.[0];
				}
				if (!next) throw new Error('Drive moved this file outside the synced folder.');
				await this.applyRemote(root, parents);
			}
			const folder = oldParent && state.paths.get(oldParent);
			if (folder === undefined || !oldParent) throw new Error('The original Drive folder is unavailable.');
			const remotePath = this.remotePath(folder, remote.name);
			if (remote.trashed) remote = await this.client.patchFile(op.id, { trashed: false });
			if (remotePath !== path && remotePath !== original) {
				// Both sides renamed one ID. Follow Drive's committed name and keep the local bytes.
				if (this.isExcluded(remotePath)) throw new Error('The Drive name points to an excluded folder.');
				await this.moveLocal(path, remotePath);
				state.move(original, remotePath);
				writes.add(remotePath);
				syncDiagnostics.warn(`Both devices renamed ${original}. Kept the Drive name ${remotePath}.`, path);
				continue;
			}
			if (remotePath !== path) {
				const target = await this.ensureRemotePathByPath(parentOf(path), root);
				const name = nameOf(path);
				const siblings = await this.listCanonicalRemoteItems(target, parentOf(path));
				if (siblings.some(file => file.id !== op.id && file.name.toLowerCase() === name.toLowerCase())) {
					throw new Error(`A Drive item already exists at ${path}. Rename the local file first.`);
				}
				this.throwIfStopped();
				const current = await this.client.getFile(op.id);
				if (!this.sameDriveRevision(remote, current)) throw new Error('Drive changed during the move. Retry sync.');
				if (target === oldParent) await this.client.renameFile(op.id, name);
				else await this.client.moveFile(op.id, oldParent, target, name);
				const moved = await this.client.getFile(op.id);
				if (moved.trashed || moved.name !== name || !moved.parents?.includes(target)) throw new Error('Drive did not confirm the move.');
			}
			state.move(original, path);
			this.folderCache.clear();
			this.remoteFolderCache.clear();
			writes.add(path);
		}
	}

	private async applyDeletes(operations: Map<string, Operation>) {
		const state = this.stateManager;
		const candidates = new Set<string>();
		for (const [path, op] of operations) {
			if (op.kind !== 'delete' || !op.id) continue;
			const source = state.paths.get(op.id);
			if (!source || state.get(source)?.deletedAt || await this.safeStat(path)) continue;
			candidates.add(source);
			if (op.folder) {
				for (const child in state.state) {
					if (child.startsWith(source + '/') && !state.get(child)?.deletedAt) candidates.add(child);
				}
			}
		}
		if (!candidates.size) return;
		if (!await this.allowTrash(candidates.size)) {
			for (const path of candidates) this.addDeferredFile(path, 'Run a manual sync to review the trash batch.');
			for (const [path, op] of operations) if (op.kind === 'delete') this.blocked.add(path);
			return;
		}
		for (const path of candidates) {
			const entry = state.get(path)!;
			if (!entry.folder) continue;
			const current = await this.client.getFile(entry.driveId);
			if (current.name !== nameOf(path) || !current.parents?.includes(state.get(parentOf(path) || ROOT)!.driveId)) {
				for (const child of candidates) {
					if (child === path || child.startsWith(path + '/')) candidates.delete(child);
				}
				const subtree = new Map([[current.id, current]]);
				if (!current.trashed) await this.collectTree(current.id, path, subtree);
				await this.applyRemote(state.get(ROOT)!.driveId, subtree);
			}
		}
		for (const path of Array.from(candidates).sort((a,b) => b.length - a.length)) {
			this.throwIfStopped();
			const entry = state.get(path)!;
			if (this.isExcluded(path) || entry.deletedAt || await this.safeStat(path)) continue;
			const current = await this.client.getFile(entry.driveId);
			const parent = state.get(parentOf(path) || ROOT)?.driveId;
			if (!current.trashed) {
				if (current.name !== nameOf(path) || !current.parents?.includes(parent!)) {
					await this.applyRemote(state.get(ROOT)!.driveId, new Map([[current.id, current]]));
					continue;
				}
				if (entry.folder) {
					if ((await this.client.listFiles(current.id)).length) {
						await this.ensureLocalPath(path);
						continue;
					}
				} else if (!entry.etag || entry.etag !== current.sha256Checksum) {
					await this.download(path, current);
					this.checked.add(path);
					continue;
				}
				if (await this.safeStat(path)) continue;
				this.throwIfStopped();
				await this.client.trashFile(current.id);
				const after = await this.client.getFile(current.id);
				if (!after.trashed) throw new Error('Drive did not confirm the trash operation.');
				if (after.sha256Checksum !== current.sha256Checksum || after.name !== current.name || after.parents?.[0] !== current.parents?.[0] ||
					(entry.folder && (await this.client.listFiles(current.id)).length)) {
					await this.client.patchFile(current.id, { trashed: false });
					throw new Error('Drive changed during deletion. Restored the item for review.');
				}
			}
			state.set(path, { ...entry, deletedAt: Date.now() });
			await this.afterWorkItem();
		}
	}

	private async allowTrash(count: number) {
		const tracked = Object.values(this.stateManager.state).filter(item => !item.deletedAt).length - 1;
		if (count < 20 && (count === 1 || count < tracked * CATASTROPHIC_DELETE_RATIO)) return true;
		return !this.silent && this.confirmAction(`Move ${count} synced items to trash? Review recent deletions on your other devices first.`);
	}

	private async applyTrash(candidates: Set<string>) {
		const state = this.stateManager;
		if ([...candidates].some(path => this.isAdditionalPluginData(path))) {
			const root = state.get(ROOT);
			if (root) await this.applyPluginDataPolicy(await this.client.getFile(root.driveId));
			if (this.cloudPluginDataPolicy === 'off') for (const path of candidates) if (this.isAdditionalPluginData(path)) candidates.delete(path);
		}

		for (const path of candidates) {
			if (state.get(path)?.folder) {
				for (const child in state.state) {
					if (child.startsWith(path + '/') && !state.get(child)?.deletedAt) candidates.add(child);
				}
			}
		}
		if (!await this.allowTrash(candidates.size)) {
			for (const path of candidates) this.addDeferredFile(path, 'Run a manual sync to review the trash batch.');
			return;
		}
		for (const path of Array.from(candidates).sort((a,b) => b.length - a.length)) {
			this.throwIfStopped();
			const entry = state.get(path);
			if (!entry || entry.deletedAt || this.isExcluded(path)) continue;
			const remote = await this.client.getFile(entry.driveId);
			if (!remote.trashed) continue;
			if (this.isProtectedConfig(path)) {
				// Do not resurrect a deleted cloud setting from fresh defaults.
				state.set(path, { ...entry, deletedAt: Date.now() });
				continue;
			}
			const stat = await this.safeStat(path);
			if (stat) {
				if (stat.type === 'folder') {
					const contents = await this.app.vault.adapter.list(path);
					if (contents.files.length || contents.folders.length) {
						await this.client.patchFile(remote.id, { trashed: false });
						continue;
					}
				} else {
					const local = await this.readStableLocalFile(path, stat);
					if (!local) continue;
					if (!entry.etag || local.checksum !== entry.etag || remote.sha256Checksum !== entry.etag) {
						const parents: string[] = [];
						for (let parent = parentOf(path); parent && candidates.has(parent); parent = parentOf(parent)) parents.push(parent);
						for (const parent of parents.reverse()) {
							await this.client.patchFile(state.get(parent)!.driveId, { trashed: false });
						}
						const restored = await this.client.patchFile(remote.id, { trashed: false });
						if (restored.trashed) throw new Error('Restore the parent folder from Drive Trash before syncing.');
						await this.reconcileFile(path, restored, stat, local);
						continue;
					}
					if (this.isOpenFilePath(path)) {
						this.addDeferredFile(path, 'Close this note tab before moving the file to trash.', 'close-note');
						continue;
					}
				}
				const latest = await this.client.getFile(entry.driveId);
				if (!latest.trashed || !this.sameDriveRevision(remote, latest) || !this.sameLocalFile(stat, await this.safeStat(path))) {
					this.addDeferredFile(path, 'File changed during trash review. Retry sync.');
					continue;
				}
				this.applyingRemotePaths.add(path);
				try { await this.app.vault.adapter.trashLocal(path); }
				finally { this.applyingRemotePaths.delete(path); }
			}
			state.set(path, { ...entry, deletedAt: Date.now() });
			await this.afterWorkItem();
		}
	}

	private formatBytes(bytes: number): string {
		if (bytes < 1024) return `${bytes} B`;
		if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
		if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
		return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
	}

	private createUploadProgressHandler(path: string) {
		const fileName = path.split('/').pop() || path;
		return (uploadedBytes: number, totalBytes: number) => {
			this.throwIfStopped();
			const pct = totalBytes > 0 ? Math.min(100, Math.round((uploadedBytes / totalBytes) * 100)) : 0;
			const detail = totalBytes > UPLOAD_PROGRESS_DETAIL_BYTES
				? `Uploading ${fileName}: ${this.formatBytes(uploadedBytes)} / ${this.formatBytes(totalBytes)} (${pct}%)`
				: `Uploading ${fileName}: ${this.formatBytes(totalBytes)}`;
			this.stats.detail = detail;
			this.updateStatus('Syncing', { currentFile: path, detail, transfer: { direction: 'upload', path, transferred: uploadedBytes, total: totalBytes } });
		};
	}

	private isAdditionalPluginData(path: string): boolean {
		const config = (this.app.vault.configDir || '.obsidian').toLowerCase();
		const lower = path.toLowerCase();
		if (!lower.startsWith(config + '/')) return false;
		const relative = lower.slice(config.length + 1);
		const plugin = relative.split('/')[1];
		if (!plugin || EXCLUDED_PATH_SEGMENTS.has(plugin) || /^\.env($|\.)|^\.ssh$|^\.aws$|^credentials\.json$|^\.npmrc$/.test(plugin)) return false;
		return /^plugins\/[^/]+\/data\.json$/.test(relative) &&
			!['plugins/tether/data.json', 'plugins/handwriting/data.json', 'plugins/homepage/data.json', 'plugins/obsidian-icon-folder/data.json'].includes(relative);
	}

	// The root has already been validated by ensureVaultRoot. Do not expose a
	// newly enabled configuration to uploads until its durable restore guard.
	private async applyPluginDataPolicy(root: DriveFile) {
		const policy = root.properties?.tetherPluginData;
		if (policy !== 'on' && policy !== 'off') return;
		const enabled = policy === 'on';
		const changed = this.cloudPluginDataPolicy !== policy;
		if (enabled !== this.syncOtherPluginData) {
			await this.onPluginDataPolicyChanged?.(enabled);
			this.syncOtherPluginData = enabled;
			if (enabled) {
				this.protectConfiguration = true;
				this.resetConfigurationInventory();
				this.requestLocalInventory();
			}
		}
		this.cloudPluginDataPolicy = policy;
		if (!enabled && changed) {
			this.nextPluginDataCleanup = 0;
			// Forget agreements and queued changes, never remove local files.
			for (const [path, entry] of Object.entries(this.stateManager.state)) {
				if (!this.isAdditionalPluginData(path)) continue;
				this.stateManager.remove(path);
				this.remoteRetries.delete(entry.driveId);
			}
			const entry = this.stateManager.get(ROOT);
			if (entry?.remoteRetries?.some(retry => this.isAdditionalPluginData(retry.path))) {
				this.stateManager.set(ROOT, { ...entry, remoteRetries: entry.remoteRetries.filter(retry => !this.isAdditionalPluginData(retry.path)) });
			}
			for (const [path, op] of this.stateManager.pending) {
				if (this.isAdditionalPluginData(path) || (op.from && this.isAdditionalPluginData(op.from))) this.stateManager.ack(path, op);
			}
			await this.stateManager.save();
		}
	}

	// The only write of this Drive preference is the deliberate Settings toggle.
	async changeOtherPluginDataPolicy(enabled: boolean) {
		if (this.running) throw new Error('Wait for sync to finish.');
		const entry = this.stateManager.get(ROOT);
		if (!entry || entry.pendingCreate) throw new Error('Finish connecting your vault first.');
		const rootId = await this.ensureVaultRoot(this.app.vault.getName());
		const root = await this.client.getFile(rootId);
		const policy = enabled ? 'on' : 'off';
		const guarded = !enabled || isGuardedVaultProtocol(root.properties?.tetherSync);
		const protocol = stableVaultProtocol(!!this.encryption, guarded);
		const updated = await this.client.patchFile(rootId, { properties: { ...root.properties, tetherSync: protocol, tetherPluginData: policy, ...(guarded ? { tetherPluginDataGuard: '1' } : {}) } });
		if (updated.id !== rootId || updated.properties?.tetherPluginData !== policy || updated.properties?.tetherSync !== protocol) throw new Error('Drive did not confirm the plugin settings preference.');
		// The reconciliation will adopt the policy, so partial cleanup survives restart.
		this.nextPluginDataCleanup = 0;
	}

	private async cleanupAdditionalPluginData(root: string) {
		if (this.cloudPluginDataPolicy !== 'off' || Date.now() < this.nextPluginDataCleanup) return;
		// Exact paths under the linked root only. Never trash plugin folders or
		// the always-synced presentation settings, backups, or named secrets.
		const config = this.app.vault.configDir || '.obsidian';
		const findFolder = async (parent: string, name: string) => {
			const matches = (await this.client.listFiles(parent)).filter(file => file.mimeType === GOOGLE_FOLDER_MIME_TYPE && !file.trashed && file.parents?.includes(parent) && file.name.toLowerCase() === name.toLowerCase());
			if (matches.length > 1) throw new Error('Duplicate Drive settings folders. Resolve them before removing plugin data.');
			return matches[0];
		};
		const configFolder = await findFolder(root, config);
		const plugins = configFolder && await findFolder(configFolder.id, 'plugins');
		if (plugins) {
			for (const folder of await this.client.listFiles(plugins.id)) {
				this.throwIfStopped();
				if (folder.mimeType !== GOOGLE_FOLDER_MIME_TYPE || folder.trashed || !folder.parents?.includes(plugins.id) ||
					!this.isAdditionalPluginData(this.remotePath(this.remotePath(config + '/plugins', folder.name), 'data.json'))) continue;
				for (const file of await this.client.listFiles(folder.id)) {
					if (file.trashed || file.name.toLowerCase() !== 'data.json' || file.mimeType?.startsWith('application/vnd.google-apps.') || !file.parents?.includes(folder.id)) continue;
					// Recheck the opt-out and exact ancestry before each recoverable trash.
				const currentRoot = await this.client.getFile(root);
				if (currentRoot.trashed || currentRoot.properties?.tetherPluginData !== 'off' || !isGuardedVaultProtocol(currentRoot.properties.tetherSync)) return;
				const current = await this.client.getFile(file.id);
				const owner = await this.client.getFile(folder.id);
				const livePlugins = await this.client.getFile(plugins.id);
				const liveConfig = await this.client.getFile(configFolder!.id);
				if (livePlugins.trashed || livePlugins.name.toLowerCase() !== 'plugins' || !livePlugins.parents?.includes(liveConfig.id) ||
					liveConfig.trashed || liveConfig.name.toLowerCase() !== config.toLowerCase() || !liveConfig.parents?.includes(root)) continue;
				if (!current.trashed && current.name.toLowerCase() === 'data.json' && !current.mimeType?.startsWith('application/vnd.google-apps.') &&
					current.parents?.includes(folder.id) && owner.name === folder.name && owner.parents?.includes(plugins.id) && !owner.trashed) {
					await this.client.trashFile(file.id);
				}
				}
			}
		}
		// Idle checks don't recurse through every plugin on every poll.
		// Retry on restart and periodically in case an older client uploaded again.
		this.nextPluginDataCleanup = Date.now() + LOCAL_INVENTORY_INTERVAL_MS;
	}

	private isExcluded(path: string): boolean {
		const statePath = this.stateManager.getStatePath().toLowerCase();
		path = path.toLowerCase();
		const segments = path.split('/');

		if (path === '__vault_root__' || path === statePath || path.startsWith(`${statePath}.`) || path.startsWith(`${statePath}/`)) return true;
		if (path.endsWith(PARTIAL_DOWNLOAD_SUFFIX) || path.endsWith(PARTIAL_DOWNLOAD_SUFFIX + '.json') || path.endsWith('.tether-backup')) return true;
		if (segments.some(segment => segment.includes(' (tether recovery '))) return true;

		const configDir = (this.app.vault.configDir || '.obsidian').toLowerCase();
		if (configDir !== '.obsidian' && (path === '.obsidian' || path.startsWith('.obsidian/'))) return true;
		if (segments.some(part => /^\.env($|\.)|^\.ssh$|^\.aws$|^credentials\.json$|^\.npmrc$/.test(part))) return true;
		if (path.startsWith(`${configDir}/`)) {
			const relative = path.slice(configDir.length + 1);
			if (relative === 'workspace.json' || relative === 'workspace-mobile.json' ||
				relative === 'tether-diagnostics.txt' || relative === 'plugins/tether' || relative === 'workspaces.json' ||
				relative.startsWith('plugins/tether/')) return true;
			// Explicitly allow presentation settings whose format is known. Do not
			// sync other plugins' account tokens or device-local data, nor backup copies.
			if (/^plugins\/[^/]+\/data\.json(?:\.|$)/i.test(relative) &&
				relative !== 'plugins/handwriting/data.json' &&
				relative !== 'plugins/homepage/data.json' &&
				relative !== 'plugins/obsidian-icon-folder/data.json' &&
				!(this.syncOtherPluginData && /^plugins\/[^/]+\/data\.json$/i.test(relative))) return true;
		}

		for (const segment of segments) {
			if (EXCLUDED_PATH_SEGMENTS.has(segment)) return true;
		}

		return false;
	}

	private isOpenFilePath(path: string): boolean {
		// getActiveFile() can return the last note while a mobile custom view
		// is active. Only a real open file leaf can block a replacement.
		let isOpen = false;
		this.app.workspace.iterateAllLeaves((leaf) => {
			const view = leaf.view as { file?: { path?: string } | null };
			if (view.file?.path === path) {
				isOpen = true;
			}
		});

		return isOpen;
	}

	// An explicit review authorizes replacement of the exact reviewed bytes,
	// not unsaved edits. Use Obsidian's atomic note API for open Markdown.
	private canApplyOpenReview(path: string, hash: string): boolean {
		if (!this.markdown(path) || typeof this.app.vault.process !== 'function' ||
			!(this.app.vault.getAbstractFileByPath(path) instanceof TFile)) return false;
		let safe = true;
		this.app.workspace.iterateAllLeaves(leaf => {
			const view = leaf.view as { file?: { path?: string }; editor?: { getValue(): string } };
			if (view.file?.path !== path || !view.editor) return;
			if (digest(new TextEncoder().encode(view.editor.getValue()).buffer) !== hash) safe = false;
		});
		return safe;
	}

	private async flushStateIfNeeded(force = false) {
		const changeLimit = Platform.isMobileApp ? MOBILE_STATE_SAVE_CHANGE_LIMIT : STATE_SAVE_CHANGE_LIMIT;
		const intervalMs = Platform.isMobileApp ? MOBILE_STATE_SAVE_INTERVAL_MS : STATE_SAVE_INTERVAL_MS;
		if (force || this.stateManager.shouldSave(changeLimit, intervalMs)) {
			await this.stateManager.save();
		}
	}

	private async afterWorkItem() {
		this.stats.transfer = undefined;
		this.stats.detail = '';
		await this.flushStateIfNeeded();
		this.throwIfStopped();

		this.processedSinceYield++;
		const yieldItemLimit = Platform.isMobileApp ? MOBILE_WORK_YIELD_ITEM_LIMIT : WORK_YIELD_ITEM_LIMIT;
		if (this.processedSinceYield >= yieldItemLimit) {
			this.processedSinceYield = 0;
			const delayMs = 0;
			await new Promise<void>(resolve => window.setTimeout(resolve, delayMs));
			this.throwIfStopped();
		}
	}

	private throwIfStopped() {
		if (this.stopRequested) {
			throw new SyncStoppedError();
		}
	}

	private isNotFound(error: unknown): boolean {
		const status = typeof error === 'object' && error !== null && 'status' in error
			? (error as { status?: number }).status
			: undefined;
		return status === 404 || this.getErrorMessage(error).includes('404');
	}

	private isENOENT(error: unknown): boolean {
		const message = this.getErrorMessage(error).toLowerCase();
		const code = typeof error === 'object' && error !== null && 'code' in error
			? String((error as { code?: string }).code).toLowerCase()
			: '';
		return code === 'enoent' || message.includes('enoent');
	}

	private async safeStat(path: string): Promise<Stat | null> {
		try {
			return await this.app.vault.adapter.stat(path);
		} catch (error) {
			if (this.isENOENT(error)) {
				syncDiagnostics.warn(`Skipped missing path during sync: ${path}`, path);
				return null;
			}
			throw error;
		}
	}

	private getErrorMessage(error: unknown): string {
		return error instanceof Error ? error.message : String(error);
	}

	private async collectLocalPathSet(folderPath: string): Promise<Set<string>> {
		const items = new Set<string>();
		const folders = [folderPath];
		let scanned = 0;
		this.updateStatus('Syncing', { discovery: { folders: 0, items: 0, phase: 'local' } }, true);
		try {
			for (let offset = 0; offset < folders.length;) {
				this.throwIfStopped();
				const batch = folders.slice(offset, offset + this.refreshWorkerPolicy());
				offset += batch.length;
				const results = await Promise.allSettled(batch.map(folder => this.app.vault.adapter.list(folder)));
				for (let i = 0; i < batch.length; i++) {
					this.throwIfStopped();
					const result = results[i];
					if (result.status === 'rejected') {
						if (!this.isENOENT(result.reason)) throw result.reason;
						syncDiagnostics.warn(`Skipped missing folder during scan: ${batch[i]}`, batch[i]);
						continue;
					}
					for (const file of result.value.files) {
						this.throwIfStopped();
						if (!this.isExcluded(file)) items.add(file);
						else this.trackRecoveryCopy(file);
					}
					for (const folder of result.value.folders) {
						this.throwIfStopped();
						if (!this.isExcluded(folder)) { items.add(folder); folders.push(folder); }
					}
					this.updateStatus('Syncing', { discovery: { folders: ++scanned, items: items.size, phase: 'local' } });
					await this.afterWorkItem();
				}
			}
			return items;
		} finally {
			this.stats.discovery = undefined;
		}
	}

	private async processLocalPath(path: string, root: string, parallel = false) {
		const stat = await this.safeStat(path);
		if (this.isProtectedConfig(path)) {
			// Do not create, rename, delete or push settings on an unverified
			// device. Reapply a known Drive copy if Obsidian rewrote it locally.
			const entry = this.stateManager.get(path);
			if (!entry || entry.deletedAt || entry.pendingCreate || entry.folder) return;
			if (stat && entry.etag && !this.forceRead.has(path) && this.unchanged(entry, stat)) return;
			const remote = await this.lookup(entry.driveId);
			if (!remote) { this.rememberMissing(entry.driveId, path); return; }
			if (remote.trashed) return;
			if (remote.name !== nameOf(path) || !remote.parents?.includes(this.stateManager.get(parentOf(path) || ROOT)?.driveId!)) {
				this.addDeferredFile(path, 'Drive moved this setting. Retrying after the next Drive check.');
				return;
			}
			await this.processRemoteFile(path, remote);
			return;
		}
		if (!stat) return;
		if (parallel && (stat.type !== 'file' || this.stateManager.get(path)?.deletedAt)) return false;
		const cached = this.cachedConflicts.get(path);
		if (cached && this.sameLocalFile(cached.stat, stat) && await this.app.vault.adapter.exists(cached.conflict.path)) {
			this.blocked.add(path);
			this.stats.conflicts.push(cached.conflict);
			this.refreshConflicts();
			return;
		}
		let entry = this.stateManager.get(path);
		if (entry?.deletedAt) {
			if (!this.forceRead.has(path) || this.stateManager.pending.get(path)?.retry) {
				this.addDeferredFile(path, 'A previously deleted file reappeared. Rename it to restore it as a new file.');
				return;
			}
			this.stateManager.remove(path);
			entry = undefined;
		}
		if (stat.type === 'folder') {
			if (!entry?.folder || entry.pendingCreate) await this.ensureRemotePathByPath(path, root);
			return;
		}
		if (entry?.etag && !entry.upload && !entry.preserved && !this.forceRead.has(path) && this.unchanged(entry, stat)) return;
		// A delayed vault notification can enqueue a note we just downloaded.
		// After the Drive pull, verify small unchanged-stat files locally instead
		// of making another Drive metadata request for every such notification.
		if (entry?.etag && !entry.upload && !entry.preserved && !this.decisions.has(path) &&
			this.stateManager.pending?.get(path)?.kind === 'write' && this.unchanged(entry, stat) && stat.size <= 1024 * 1024) {
			const verified = await this.readStableLocalFile(path, stat, entry.etag);
			if (!verified || verified.checksum === entry.etag) return;
		}
		if (parallel && parentOf(path) && !this.folderCache.has(parentOf(path))) return false;
		const parent = await this.ensureRemotePathByPath(parentOf(path), root);
		if (parallel && !entry && !this.remoteFolderCache.has(parent)) return false;
		const remote = entry ? await this.lookup(entry.driveId) : await this.findRemoteFileByName(parent, parentOf(path), nameOf(path));
		if (this.decisions.has(path) && (!remote || remote.trashed)) {
			this.addDeferredFile(path, 'The reviewed Drive copy is no longer available. Restore it or review the latest versions.');
			return;
		}
		if (!remote && entry && !entry.pendingCreate) {
			this.addDeferredFile(path, 'Drive file unavailable. Check access or rename your local file to keep a new copy.');
			return;
		}
		if (remote?.trashed) {
			if (parallel) return false;
			await this.applyTrash(new Set([path]));
			return;
		}
		if (remote && (remote.name !== nameOf(path) || !remote.parents?.includes(parent))) {
			this.addDeferredFile(path, 'Drive moved this file. Check its location and retry.');
			return;
		}
		const local = await this.readStableLocalFile(path, stat, remote?.sha256Checksum);
		if (!local) return;
		if (remote) await this.reconcileFile(path, remote, stat, local);
		else await this.upload(path, local, parent);
	}

	private async processRemoteFile(path: string, remote: DriveFile) {
		this.cachedConflicts.delete(path);
		const entry = this.stateManager.get(path);
		if (remote.mimeType === GOOGLE_FOLDER_MIME_TYPE) {
			await this.ensureLocalPath(path);
			this.stateManager.set(path, { driveId: remote.id, remoteMtime: remote.modifiedTime, lastSyncedMtime: 0, etag: '', folder: true });
			this.folderCache.set(path, remote.id);
			return;
		}
		const adapter = this.app.vault.adapter;
		let stat = await this.safeStat(path);
		if (!stat && entry && !entry.deletedAt && await adapter.exists(path + '.tether-backup')) {
			this.applyingRemotePaths.add(path);
			try {
				await adapter.rename(path + '.tether-backup', path);
				stat = await this.safeStat(path);
			} finally {
				this.applyingRemotePaths.delete(path);
			}
		}
		if (!stat) {
			if (this.stateManager.pending?.get(path)?.kind === 'delete') {
				this.addDeferredFile(path, 'A local deletion is pending.');
				return;
			}
			await this.download(path, remote);
			return;
		}
		if (stat.type !== 'file') throw new Error(`A local folder already exists at ${path}.`);
		if (entry?.etag && !entry.upload && !entry.preserved && entry.etag === remote.sha256Checksum && entry.driveId === remote.id && !entry.deletedAt &&
			!this.isProtectedConfig(path) && (!this.forceRead.has(path) && this.unchanged(entry, stat)) && (!this.markdown(path) || entry.revision)) {
			// Encryption conversions commit new Drive revisions with the same
			// verified plaintext hash. Advance the agreed head without reading or
			// uploading the unchanged local file, so history restore stays usable.
			const revision = this.revision(remote);
			if (entry.revision !== revision || entry.remoteMtime !== remote.modifiedTime)
				this.stateManager.set(path, { ...entry, revision, remoteMtime: remote.modifiedTime });
			return;
		}
		const local = await this.readStableLocalFile(path, stat, remote.sha256Checksum);
		if (local) await this.reconcileFile(path, remote, stat, local);
	}

	private async reconcileFile(path: string, remote: DriveFile, stat: Stat, local: LocalFile) {
		if (!remote.sha256Checksum) {
			this.addDeferredFile(path, 'Drive did not provide a file checksum.');
			return;
		}
		const entry = this.stateManager.get(path);
		let decision = this.decisions.get(path);
		if (decision && this.stateManager.pending.get(path)?.review !== decision) {
			this.addDeferredFile(path, 'The review choice changed. Applying the latest choice on the next pass.');
			return;
		}
		if (decision && (decision.conflict.revision !== this.revision(remote) || decision.conflict.hash !== local.checksum)) {
			// A previous attempt may have completed just before interruption.
			const expected = decision.choice === 'local' ? decision.conflict.hash :
				decision.choice === 'merged' && decision.draft !== undefined ? digest(new TextEncoder().encode(decision.draft).buffer) : remote.sha256Checksum;
			if (local.checksum !== remote.sha256Checksum || local.checksum !== expected ||
				(decision.choice === 'remote' && decision.conflict.revision !== this.revision(remote))) {
				await this.stateManager.clearReview(path, decision);
				this.decisions.delete(path);
				if (!isHiddenSyncPath(path)) {
					await this.preserveConflict(path, remote, local.checksum, stat);
					return;
				}
				decision = undefined;
			}
		}
		if (entry?.preserved) {
			if (isHiddenSyncPath(path)) {
				// The competing Drive revisions were already preserved. The
				// hidden-file policy can proceed without asking for a decision.
				this.stateManager.set(path, { ...entry, preserved: undefined });
				await this.stateManager.save();
			} else {
				this.addDeferredFile(path, 'A concurrent edit is saved in Drive. Review Manage versions before continuing.');
				return;
			}
		}
		if (entry?.upload && remote.headRevisionId) {
			await this.auditUpload(path, remote);
			if (this.blocked.has(path) && local.checksum !== remote.sha256Checksum) return;
		}
		if (local.checksum === remote.sha256Checksum) {
			await this.recordAgreement(path, remote, stat, local.content,
				entry?.upload?.hash === local.checksum ? entry.upload.base : undefined);
			return;
		}
		const agreed = entry?.driveId === remote.id && !entry.deletedAt ? entry.etag : undefined;
		const choice = decision?.choice;
		// An untracked settings file can be a brand-new Obsidian default,
		// not a genuine user edit. Its recent mtime must never win an existing
		// remote vault's configuration, including interrupted/legacy restores.
		if (this.isProtectedConfig(path) || (!choice && this.isConfigurationPath(path) && !agreed)) {
			await this.backupLocal(path, local.checksum);
			await this.download(path, remote, stat);
			return;
		}
		if (!choice && isHiddenSyncPath(path) && agreed !== remote.sha256Checksum && agreed !== local.checksum) {
			const driveTime = Date.parse(remote.modifiedTime);
			const preferLocal = Number.isFinite(driveTime) && stat.mtime - driveTime > HIDDEN_LOCAL_NEWER_MS;
			if (preferLocal) {
				// Save the losing Drive bytes locally as an excluded recovery copy.
				const backup = await this.verifiedRecoveryPath(path, 'drive', remote.sha256Checksum);
				this.trackRecoveryCopy(backup);
				if (!await this.app.vault.adapter.exists(backup) && !await this.downloadAndWrite(backup, remote)) {
					this.transferDeferredToOriginal(backup, path);
					return;
				}
				await this.upload(path, local, remote.parents![0], remote);
			} else {
				await this.backupLocal(path, local.checksum);
				await this.download(path, remote, stat);
			}
			return;
		}
		if (choice === 'merged' && this.markdown(path) && decision?.draft !== undefined) {
			if (this.isOpenFilePath(path) && !this.canApplyOpenReview(path, local.checksum)) {
				this.addDeferredFile(path, 'The original note has an open editor with unsaved changes or cannot be updated safely. Close it to continue.', 'close-note');
				return;
			}
			await this.backupLocal(path, local.checksum);
			await this.applyMerged(path, remote, local, decision.draft);
			return;
		}
		if (choice === 'local' || agreed === remote.sha256Checksum) {
			await this.upload(path, local, remote.parents![0], remote);
			return;
		}
		const baseRevision = remote.properties?.tetherBaseRevision || remote.appProperties?.tetherBaseRevision;
		const race = entry?.pushedFrom && entry.pushedFrom === baseRevision;
		if (race && remote.headRevisionId && !choice) {
			await this.client.preserveIntervening(remote.id, baseRevision!, remote.headRevisionId);
		}
		if (choice === 'remote' || (agreed === local.checksum && !race)) {
			if (this.isOpenFilePath(path) && !(choice === 'remote' && this.canApplyOpenReview(path, local.checksum))) {
				this.addDeferredFile(path, 'A newer Drive copy is waiting. Close this note tab so Tether can apply it without interrupting your edits.', 'close-note');
				return;
			}
			if (choice === 'remote') await this.backupLocal(path, local.checksum);
			await this.download(path, remote, stat);
			return;
		}
		if (agreed && !race && this.markdown(path) && local.content instanceof ArrayBuffer &&
			!this.isOpenFilePath(path) && await this.merge(path, remote, agreed, local)) return;
		await this.preserveConflict(path, remote, local.checksum, stat);
	}

	private revision(file: DriveFile) {
		return file.headRevisionId || file.version || file.sha256Checksum || '';
	}

	private async auditUpload(path: string, result: DriveFile) {
		const state = this.stateManager;
		const entry = state.get(path)!;
		const upload = entry.upload!;
		if (!result.headRevisionId) throw new Error('Drive did not confirm the uploaded revision.');
		const retained = await this.client.preserveIntervening(result.id, upload.base, result.headRevisionId);
		if (retained.length) {
			state.set(path, { ...entry, preserved: retained, upload: undefined });
			await state.save();
			if (isHiddenSyncPath(path)) {
				// preserveIntervening pinned the losing revisions before this.
				state.set(path, { ...state.get(path)!, preserved: undefined });
				await state.save();
			} else this.addDeferredFile(path, 'A concurrent edit is saved in Drive. Review Manage versions before continuing.');
			return;
		}
		state.set(path, { ...entry, upload: undefined });
	}

	private async upload(path: string, local: LocalFile, parent: string, remote?: DriveFile) {
		const additional = this.isAdditionalPluginData(path);
		const rootId = this.stateManager.get(ROOT)?.driveId;
		if (additional && rootId) {
			await this.applyPluginDataPolicy(await this.client.getFile(rootId));
			if (!this.syncOtherPluginData) return;
		}
		// Defence in depth: no code path may publish device settings during
		// a restore, even when recovering an interrupted operation.
		if (this.isProtectedConfig(path)) {
			this.addDeferredFile(path, 'Settings uploads are held until Obsidian is reopened after restore.');
			return;
		}
		const state = this.stateManager;
		let id = remote?.id || state.get(path)?.driveId;
		if (!id) {
			id = await this.client.generateFileId();
			state.set(path, { driveId: id, lastSyncedMtime: 0, remoteMtime: '', etag: '', pendingCreate: true });
			await state.save();
		}
		if (remote) {
			if (remote.headRevisionId) {
				const entry = state.get(path) ?? { driveId: id, etag: '', remoteMtime: '', lastSyncedMtime: 0 };
				state.set(path, { ...entry, upload: { base: remote.headRevisionId, hash: local.checksum } });
				await state.save();
			}
			const current = await this.client.getFile(id);
			if (!remote.headRevisionId || current.trashed || !this.sameDriveRevision(remote, current)) {
				this.addDeferredFile(path, 'Drive changed during sync. Retry to compare both copies.');
				return;
			}
		}
		this.throwIfStopped();
		const mime = this.getMimeType(path.split('.').pop()!.toLowerCase());
		const progress = this.createUploadProgressHandler(path);
		const base = remote?.headRevisionId || '';
		const key = { hash: local.checksum, base, size: local.stat.size, parent, name: nameOf(path) };
		const saved = state.get(path)?.transfer;
		const checkpoint = !this.encryption && local.stat.size > 1024 * 1024 ? {
			url: saved && Object.entries(key).every(([k, v]) => saved[k as keyof typeof key] === v) ? saved.url : undefined,
			async save(url?: string) {
				const entry = state.get(path);
				if (!entry || entry.driveId !== id) throw new Error('File identity changed during upload.');
				state.set(path, { ...entry, transfer: url ? { ...key, url } : undefined });
				await state.save();
			}
		} : undefined;
		const result = remote
			? await this.client.updateFile(id, local.content, mime, progress, remote.headRevisionId, checkpoint, local.checksum)
			: await this.client.uploadFile(nameOf(path), parent, local.content, mime, progress, id, checkpoint, local.checksum);
		if (result.id !== id || result.sha256Checksum !== local.checksum) throw new Error('Drive did not confirm the uploaded checksum.');
		if (additional && rootId) {
			await this.applyPluginDataPolicy(await this.client.getFile(rootId));
			if (!this.syncOtherPluginData) {
				// The policy may have changed while uploading. Re-run exact-path
				// cleanup on the next pass; do not record or resurrect this copy.
				this.nextPluginDataCleanup = 0;
				state.remove(path);
				await state.save();
				return;
			}
		}
		if (remote && state.get(path)?.upload) await this.auditUpload(path, result);
		const head = await this.client.getFile(id);
		if (head.trashed || !this.sameDriveRevision(result, head)) {
			this.addDeferredFile(path, 'Drive changed after upload. Retry to compare versions.');
			return;
		}
		this.updateCachedRemoteFile(parent, head);
		await this.recordAgreement(path, head, local.stat, local.content, remote?.headRevisionId);
		await this.deferIfChangedAfterUpload(path, local.stat);
	}

	private sameDriveRevision(expected: DriveFile, current: DriveFile) {
		// Drive can advance the metadata version while processing an unchanged blob.
		return expected.id === current.id && (!!expected.headRevisionId || expected.version === current.version) &&
			expected.headRevisionId === current.headRevisionId && expected.name === current.name &&
			expected.parents?.[0] === current.parents?.[0] && expected.sha256Checksum === current.sha256Checksum &&
			expected.modifiedTime === current.modifiedTime;
	}

	private unchanged(entry: SyncEntry, stat: Stat) {
		return entry.lastSyncedMtime === stat.mtime && entry.localCtime === stat.ctime && entry.localSize === stat.size;
	}

	private markdown(path: string) { return /\.md$/i.test(path); }

	private async recordAgreement(path: string, remote: DriveFile, stat: Stat, content?: LocalFile['content'], pushedFrom?: string) {
		const state = this.stateManager;
		const existing = state.get(path);
		const etag = remote.sha256Checksum!;
		if (this.markdown(path) && state.localDir) {
			const adapter = this.app.vault.adapter;
			const base = `${state.localDir}/${remote.id}.base`;
			await this.ensureLocalPath(state.localDir);
			if (content instanceof ArrayBuffer) await adapter.writeBinary(base, content);
			else if (typeof adapter.copy === 'function') {
				if (await adapter.exists(base)) await adapter.remove(base);
				await adapter.copy(path, base);
			}
		}
		state.set(path, {
			driveId: remote.id, lastSyncedMtime: stat.mtime, remoteMtime: remote.modifiedTime,
			etag, localCtime: stat.ctime, localSize: stat.size, revision: this.revision(remote),
			preserved: existing?.preserved,
			pushedFrom: pushedFrom ?? (existing?.etag === etag ? existing?.pushedFrom : undefined),
		});
	}

	private async merge(path: string, remote: DriveFile, agreed: string, local: LocalFile) {
		const adapter = this.app.vault.adapter;
		const base = `${this.stateManager.localDir}/${remote.id}.base`;
		if (!this.stateManager.localDir || !await adapter.exists(base)) return false;
		const baseStat = await adapter.stat(base);
		if (!baseStat || baseStat.size > AUTO_MERGE_BYTES || local.stat.size > AUTO_MERGE_BYTES ||
			!remote.size || Number(remote.size) < 0 || Number(remote.size) > AUTO_MERGE_BYTES) return false;
		const original = await adapter.readBinary(base);
		if (digest(original) !== agreed) return false;
		const theirs = await this.client.downloadFile(remote.id);
		if (digest(theirs) !== remote.sha256Checksum) {
			if (await this.deferChangedDrive(path, remote)) return true;
			throw new Error('The Drive note failed checksum verification.');
		}
		const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
		let merged: string | null;
		try {
			merged = mergeMarkdown(decoder.decode(original), decoder.decode(local.content as ArrayBuffer), decoder.decode(theirs));
		} catch { return false; }
		if (merged === null) return false;
		await this.applyMerged(path, remote, local, merged);
		return true;
	}

	private async applyMerged(path: string, remote: DriveFile, local: LocalFile, merged: string) {
		const adapter = this.app.vault.adapter;
		if (await this.app.vault.adapter.exists(path + '.tether-backup')) throw new Error('Restore the previous backup before merging.');
		const bytes = new TextEncoder().encode(merged).buffer;
		const temp = path + PARTIAL_DOWNLOAD_SUFFIX;
		if (!await this.stage(path, remote, local.stat, () => adapter.writeBinary(temp, bytes))) return;
		const stat = await this.safeStat(path);
		if (!stat) throw new Error('The merged note was moved before upload.');
		const checksum = digest(bytes);
		if (checksum === remote.sha256Checksum) await this.recordAgreement(path, remote, stat, bytes);
		else await this.upload(path, { stat, checksum, content: bytes }, remote.parents![0], remote);
	}

	private recoveryName(path: string, suffix: string) {
		const dot = path.lastIndexOf('.');
		const extension = dot > path.lastIndexOf('/') + 1 ? path.slice(dot) : '';
		const name = extension ? path.slice(0, dot) : path;
		return `${name} (Tether recovery ${suffix})${extension}`;
	}

	// The first format is the conflict snapshot; the second is a verified
	// losing copy. Older releases also used a timestamp for local backups.
	private recoveryInfo(path: string) {
		const match = /^(.*) \(Tether recovery (?:([a-f0-9]{12})|(?:local|drive) ([a-f0-9]{12})(?: [0-9]+)?|local ([0-9]{13}))\)(\.[^/.]+)?$/.exec(path);
		if (!match) return;
		const original = match[1] + (match[5] || '');
		if (this.isExcluded(original)) return;
		return { original, hash: match[2] || match[3], created: match[4] ? Number(match[4]) : undefined };
	}

	private trackRecoveryCopy(path: string) {
		const info = this.recoveryInfo(path);
		if (!info) return;
		let copies = this.recoveryCandidates.get(info.original);
		if (!copies) this.recoveryCandidates.set(info.original, copies = new Set());
		copies.add(path);
	}

	private async cleanupSyncedRecoveryCopies() {
		const adapter = this.app.vault.adapter;
		const state = this.stateManager;
		for (const [path, copies] of this.recoveryCandidates) {
			this.throwIfStopped();
			const entry = state.get(path);
			const ready = () => state.get(path) === entry && !state.pending.has(path) && !this.blocked.has(path);
			if (!entry?.etag || entry.folder || entry.deletedAt || entry.upload || entry.preserved || !ready()) continue;
			try {
				const stat = await this.safeStat(path);
				if (!stat || stat.type !== 'file' || !this.unchanged(entry, stat)) continue;
				// Check actual disk bytes and the current Drive head, not a stale
				// status label. Nothing is removed until agreement was saved.
				const local = await localContent(adapter, path, stat, () => this.throwIfStopped());
				if (local.checksum !== entry.etag || !this.sameLocalFile(stat, await this.safeStat(path))) continue;
				const head = await this.lookup(entry.driveId);
				const parent = state.get(parentOf(path) || ROOT)?.driveId;
				if (!head || head.trashed || head.sha256Checksum !== entry.etag ||
					head.name !== nameOf(path) || !head.parents?.includes(parent!) ||
					this.revision(head) !== entry.revision) continue;
				for (const copy of copies) {
					this.throwIfStopped();
					const info = this.recoveryInfo(copy);
					const backup = await this.safeStat(copy);
					if (!backup) { copies.delete(copy); continue; }
					if (!info || backup.type !== 'file' || this.isOpenFilePath(copy)) continue;
					if (info.hash) {
						const saved = await localContent(adapter, copy, backup, () => this.throwIfStopped());
						// An edited recovery note is no longer a disposable copy.
						if (!saved.checksum.startsWith(info.hash)) { copies.delete(copy); continue; }
					} else if (!info.created || backup.mtime > info.created + 2000) {
						// Legacy timestamp names cannot prove their contents.
						// Do not remove a copy modified after its creation.
						copies.delete(copy);
						continue;
					}
					if (!ready() || !this.sameLocalFile(stat, await this.safeStat(path))) break;
					if (!this.sameLocalFile(backup, await this.safeStat(copy)) || this.isOpenFilePath(copy)) continue;
					this.throwIfStopped();
					// Legacy timestamp copies lack a checksum; move those to
					// Obsidian trash rather than irreversibly deleting them.
					if (info.hash) await adapter.remove(copy);
					else await adapter.trashLocal(copy);
					copies.delete(copy);
				}
			} catch (error) {
				if (error instanceof SyncStoppedError || isSessionExpiredError(error)) throw error;
				syncDiagnostics.warn('Recovery cleanup will retry: ' + this.getErrorMessage(error), path);
			}
			if (!copies.size) this.recoveryCandidates.delete(path);
		}
	}

	private async verifiedRecoveryPath(path: string, source: string, hash: string) {
		const adapter = this.app.vault.adapter;
		const name = source + ' ' + hash.slice(0, 12);
		let backup = this.recoveryName(path, name);
		let suffix = 0;
		while (await adapter.exists(backup)) {
			const stat = await this.safeStat(backup);
			if (stat?.type === 'file' && (await localContent(adapter, backup, stat, () => this.throwIfStopped())).checksum === hash) return backup;
			backup = this.recoveryName(path, name + ' ' + ++suffix);
		}
		return backup;
	}

	private async backupLocal(path: string, hash: string) {
		const backup = await this.verifiedRecoveryPath(path, 'local', hash);
		this.trackRecoveryCopy(backup);
		if (!await this.app.vault.adapter.exists(backup)) await this.app.vault.adapter.copy(path, backup);
		if (hash) {
			const stat = await this.safeStat(backup);
			if (!stat || (await localContent(this.app.vault.adapter, backup, stat, () => this.throwIfStopped())).checksum !== hash) throw new Error('Local recovery copy changed while saving.');
		}
	}

	private transferDeferredToOriginal(recoveryPath: string, path: string) {
		const index = this.stats.deferred.findIndex(item => item.path === recoveryPath);
		const detail = index >= 0 ? this.stats.deferred.splice(index,1)[0].reason : 'Drive copy changed while being read.';
		this.hiddenDeferred.delete(recoveryPath);
		this.addDeferredFile(path, detail);
	}

	private async preserveConflict(path: string, remote: DriveFile, hash: string, stat: Stat) {
		const revision = this.revision(remote);
		const recoveryPath = this.recoveryName(path, remote.sha256Checksum!.slice(0, 12));
		this.trackRecoveryCopy(recoveryPath);
		if (this.blocked.has(path)) return;
		if (!(await this.app.vault.adapter.exists(recoveryPath))) {
			if (!await this.downloadAndWrite(recoveryPath, remote)) {
				this.transferDeferredToOriginal(recoveryPath, path);
				return;
			}
		}
		this.blocked.add(path);
		if (this.stateManager.pending && !this.stateManager.pending.has(path)) {
			await this.stateManager.queue(path, { kind: 'write' });
		}
		const conflict = { path: recoveryPath, originalPath: path, timestamp: remote.modifiedTime, revision, hash, baseHash: this.stateManager.get(path)?.etag || undefined };
		this.cachedConflicts.set(path, { stat, conflict });
		this.stats.conflicts.push(conflict);
		this.refreshConflicts();
		syncDiagnostics.warn('Kept the local file and saved a separate Drive copy.', path);
	}

	private async ensureRemotePathByPath(path: string, vaultRootId: string): Promise<string> {
		if (!path || path === '.' || path === '/') return vaultRootId;
		if (this.folderCache.has(path)) return this.folderCache.get(path)!;

		const promiseKey = path.toLowerCase();
		const pending = this.folderEnsurePromises.get(promiseKey);
		if (pending) return pending;

		const ensurePromise = this.resolveRemotePathByPath(path, vaultRootId);
		this.folderEnsurePromises.set(promiseKey, ensurePromise);

		try {
			return await ensurePromise;
		} finally {
			if (this.folderEnsurePromises.get(promiseKey) === ensurePromise) {
				this.folderEnsurePromises.delete(promiseKey);
			}
		}
	}

	private async resolveRemotePathByPath(path: string, vaultRootId: string): Promise<string> {
		const parts = path.split('/');
		const folderName = parts.pop() || '';
		const parentPath = parts.join('/');
		const known = this.stateManager.get(path);
		if (known?.folder && !known.pendingCreate && !known.deletedAt) {
			const current = await this.client.getFile(known.driveId);
			const parent = this.stateManager.get(parentPath || ROOT)?.driveId;
			if (current.trashed || current.name !== folderName || !current.parents?.includes(parent!)) {
				throw new Error(`Drive folder changed: ${path}. Retry sync.`);
			}
			this.folderCache.set(path, known.driveId);
			return known.driveId;
		}
		
		const parentDriveId = await this.ensureRemotePathByPath(parentPath, vaultRootId);
		
		const existingItems = await this.listCanonicalRemoteItems(parentDriveId, parentPath);
		const existing = existingItems.find(
			f => f.mimeType === GOOGLE_FOLDER_MIME_TYPE && f.name.toLowerCase() === folderName.toLowerCase()
		);
		
		if (existing) {
			this.stateManager.set(path, {
				driveId: existing.id,
				folder: true,
				lastSyncedMtime: 0,
				remoteMtime: existing.modifiedTime,
				etag: ''
			});
			this.folderCache.set(path, existing.id);
			await this.flushStateIfNeeded();
			return existing.id;
		}

		const remoteFolder = await this.createFolder(path, folderName, parentDriveId);
		this.updateCachedRemoteFile(parentDriveId, remoteFolder);
		this.stateManager.set(path, {
			driveId: remoteFolder.id,
			folder: true,
			lastSyncedMtime: 0,
			remoteMtime: remoteFolder.modifiedTime,
			etag: ''
		});
		this.folderCache.set(path, remoteFolder.id);
		await this.flushStateIfNeeded();

		return remoteFolder.id;
	}

	private async findRemoteFileByName(folderId: string, parentPath: string, fileName: string): Promise<DriveFile | undefined> {
		const items = await this.listCanonicalRemoteItems(folderId, parentPath);
		const normalizedFileName = fileName.toLowerCase();
		return items.find(item => item.mimeType !== GOOGLE_FOLDER_MIME_TYPE && item.name.toLowerCase() === normalizedFileName);
	}

	private async listCanonicalRemoteItems(folderId: string, parentPath: string, listed?: DriveFile[]): Promise<DriveFile[]> {
		if (this.remoteFolderCache.has(folderId)) {
			return this.remoteFolderCache.get(folderId)!;
		}

		const pending = this.remoteFolderLoadPromises.get(folderId);
		if (pending) return pending;

		const loadPromise = (async () => {
			const items = (listed ?? await this.client.listFiles(folderId))
				.filter(item => !this.isExcluded(this.remotePath(parentPath, item.name)));
			const canonicalItems = await this.consolidateDuplicateRemoteItems(folderId, parentPath, items);
			this.remoteFolderCache.set(folderId, canonicalItems);
			return canonicalItems;
		})();
		this.remoteFolderLoadPromises.set(folderId, loadPromise);

		try {
			return await loadPromise;
		} finally {
			if (this.remoteFolderLoadPromises.get(folderId) === loadPromise) {
				this.remoteFolderLoadPromises.delete(folderId);
			}
		}
	}

	private updateCachedRemoteFile(folderId: string, file: DriveFile) {
		const cached = this.remoteFolderCache.get(folderId);
		if (!cached) return;

		const index = cached.findIndex(item => item.id === file.id);
		if (index >= 0) {
			cached[index] = file;
		} else {
			cached.push(file);
		}
	}

	private async consolidateDuplicateRemoteItems(_folderId: string, parentPath: string, items: DriveFile[]): Promise<DriveFile[]> {
		const itemGroups = new Map<string, DriveFile[]>();
		const canonicalItems: DriveFile[] = [];

		for (const item of items) {
			if (item.mimeType === GOOGLE_FOLDER_MIME_TYPE || this.canMergeRemoteFile(item)) {
				const type = item.mimeType === GOOGLE_FOLDER_MIME_TYPE ? 'folder' : 'file';
				const key = `${type}:${item.name.toLowerCase()}`;
				const group = itemGroups.get(key) || [];
				group.push(item);
				itemGroups.set(key, group);
			} else {
				canonicalItems.push(item);
			}
		}

		const extras = items.length - canonicalItems.length - itemGroups.size;
		if (extras >= 20 && (this.silent || !await this.confirmAction(`Review ${extras} duplicate items in Drive first. Consolidate matching copies and keep different files under new names?`))) {
			throw new Error('Run a manual sync to review duplicate Drive items.');
		}
		for (const group of itemGroups.values()) {
			if (group.length === 1) {
				canonicalItems.push(group[0]);
				continue;
			}

			const isFolderGroup = group[0].mimeType === GOOGLE_FOLDER_MIME_TYPE;
			if (this.isProtectedConfig(this.remotePath(parentPath, group[0].name))) {
				throw new Error('Duplicate Drive settings at ' + this.remotePath(parentPath, group[0].name) + '. Review them before restoring settings.');
			}
			try {
				canonicalItems.push(isFolderGroup
					? await this.mergeDuplicateRemoteFolders(group, parentPath)
					: await this.mergeDuplicateRemoteFiles(group, parentPath));
			} catch (e) {
				if (isSessionExpiredError(e) || e instanceof SyncStoppedError) throw e;
				const displayName = parentPath ? `${parentPath}/${group[0].name}` : group[0].name;
				console.error(`Failed to merge Drive duplicates for ${displayName}`, e);
				this.stats.failed++;
				this.stats.errors.push({
					path: displayName,
					message: `Failed to merge duplicate Drive ${isFolderGroup ? 'folders' : 'files'}: ${this.getErrorMessage(e)}`
				});
				if (isFolderGroup) {
					throw e;
				} else {
					canonicalItems.push(this.chooseCanonicalRemoteItem(group));
				}
			}
		}

		return canonicalItems;
	}

	private async mergeDuplicateRemoteFolders(group: DriveFile[], parentPath: string): Promise<DriveFile> {
		const canonical = this.chooseCanonicalRemoteItem(group);
		const displayName = parentPath ? `${parentPath}/${canonical.name}` : canonical.name;

		this.updateStatus(`Merging duplicate folders: ${displayName}`);

		for (const duplicate of group) {
			if (duplicate.id === canonical.id) continue;
			this.throwIfStopped();

			const canonicalItems = await this.client.listFiles(canonical.id);
			const duplicateItems = await this.client.listFiles(duplicate.id);

			for (const child of duplicateItems) {
				this.throwIfStopped();
				const sameName = canonicalItems.filter(item => item.name.toLowerCase() === child.name.toLowerCase());
				const childIsFolder = child.mimeType === GOOGLE_FOLDER_MIME_TYPE;
				const hasFolderCollision = sameName.some(item => item.mimeType === GOOGLE_FOLDER_MIME_TYPE);
				const hasFileCollision = sameName.some(item => item.mimeType !== GOOGLE_FOLDER_MIME_TYPE);
				let moved: DriveFile;

				if (sameName.length === 0 || (childIsFolder && hasFolderCollision && !hasFileCollision)) {
					moved = await this.client.moveFile(child.id, duplicate.id, canonical.id);
				} else if (childIsFolder || hasFolderCollision) {
					throw new Error(`Cannot safely merge "${displayName}" because "${child.name}" exists as both a file and a folder.`);
				} else {
					const original = this.chooseCanonicalRemoteItem(sameName);
					if (this.sameRemoteContent(original, child)) {
						this.repointStateEntry(child.id, original.id, original.modifiedTime);
						await this.flushStateIfNeeded(true);
						this.throwIfStopped();
						await this.client.trashFile(child.id);
						continue;
					}

					const conflictName = this.makeRemoteConflictName(child.name, child.id, canonicalItems);
					this.removeStateEntriesForDriveId(child.id);
					await this.flushStateIfNeeded(true);
					this.throwIfStopped();
					moved = await this.client.moveFile(child.id, duplicate.id, canonical.id, conflictName);
					syncDiagnostics.warn(
						`Preserved differing Drive duplicate as "${conflictName}".`,
						`${displayName}/${child.name}`
					);
				}

				canonicalItems.push(moved);
				await this.flushStateIfNeeded();
			}

			this.remoteFolderCache.delete(canonical.id);
			this.remoteFolderCache.delete(duplicate.id);
			const remaining = await this.client.listFiles(duplicate.id);
			if (remaining.length > 0) {
				throw new Error(`Drive folder "${displayName}" still contains ${remaining.length} item${remaining.length === 1 ? '' : 's'} after merge.`);
			}

			this.repointStateEntry(duplicate.id, canonical.id, canonical.modifiedTime);
			await this.flushStateIfNeeded(true);
			this.throwIfStopped();
			await this.client.trashFile(duplicate.id);
		}

		this.remoteFolderCache.delete(canonical.id);
		this.throwIfStopped();
		await this.listCanonicalRemoteItems(canonical.id, displayName);
		this.repointStateEntry(canonical.id, canonical.id, canonical.modifiedTime);
		await this.flushStateIfNeeded();
		return canonical;
	}

	private makeRemoteConflictName(name: string, driveId: string, items: DriveFile[]): string {
		const dot = name.lastIndexOf('.');
		const hasExtension = dot > 0;
		const base = hasExtension ? name.slice(0, dot) : name;
		const extension = hasExtension ? name.slice(dot) : '';
		const suffix = ` (Tether conflict ${driveId.slice(0, 8)})`;
		const taken = new Set(items.map(item => item.name.toLowerCase()));
		let candidate = `${base}${suffix}${extension}`;
		let counter = 2;

		while (taken.has(candidate.toLowerCase())) {
			candidate = `${base}${suffix} ${counter}${extension}`;
			counter++;
		}
		return candidate;
	}

	private async mergeDuplicateRemoteFiles(group: DriveFile[], parentPath: string): Promise<DriveFile> {
		const canonical = this.chooseCanonicalRemoteItem(group);
		const displayName = parentPath ? `${parentPath}/${canonical.name}` : canonical.name;
		const resolvedItems = [canonical];

		this.updateStatus(`Merging duplicates: ${displayName}`);

		for (const duplicate of group) {
			if (duplicate.id === canonical.id) continue;
			this.throwIfStopped();

			if (this.sameRemoteContent(canonical, duplicate)) {
				this.repointStateEntry(duplicate.id, canonical.id, canonical.modifiedTime);
				await this.flushStateIfNeeded(true);
				this.throwIfStopped();
				await this.client.trashFile(duplicate.id);
			} else {
				const conflictName = this.makeRemoteConflictName(duplicate.name, duplicate.id, resolvedItems);
				this.removeStateEntriesForDriveId(duplicate.id);
				await this.flushStateIfNeeded(true);
				this.throwIfStopped();
				const renamed = await this.client.renameFile(duplicate.id, conflictName);
				resolvedItems.push(renamed);
				syncDiagnostics.warn(`Preserved differing Drive duplicate as "${conflictName}".`, displayName);
			}
		}

		this.repointStateEntry(canonical.id, canonical.id, canonical.modifiedTime);
		await this.flushStateIfNeeded();
		return canonical;
	}

	private chooseCanonicalRemoteItem(group: DriveFile[]): DriveFile {
		return [...group].sort((a, b) => {
			const aTime = new Date(a.createdTime || a.modifiedTime).getTime();
			const bTime = new Date(b.createdTime || b.modifiedTime).getTime();
			if (aTime !== bTime) return aTime - bTime;
			return a.id.localeCompare(b.id);
		})[0];
	}

	private repointStateEntry(oldDriveId: string, newDriveId: string, remoteMtime: string) {
		for (const [path, entry] of Object.entries(this.stateManager.state)) {
			if (entry.driveId === oldDriveId) {
				this.stateManager.set(path, {
					...entry,
					driveId: newDriveId,
					remoteMtime
				});
			}
		}

		for (const [path, driveId] of this.folderCache.entries()) {
			if (driveId === oldDriveId) {
				this.folderCache.set(path, newDriveId);
			}
		}
	}

	private removeStateEntriesForDriveId(driveId: string) {
		for (const [path, entry] of Object.entries(this.stateManager.state)) {
			if (entry.driveId === driveId) {
				this.stateManager.remove(path);
			}
		}
	}

	private canMergeRemoteFile(file: DriveFile): boolean {
		return file.mimeType !== GOOGLE_FOLDER_MIME_TYPE && !file.mimeType.startsWith('application/vnd.google-apps.');
	}

	private sameRemoteContent(a: DriveFile, b: DriveFile): boolean {
		return a.mimeType === b.mimeType &&
			!!a.size &&
			!!b.size &&
			a.size === b.size &&
			!!a.md5Checksum &&
			!!b.md5Checksum &&
			a.md5Checksum === b.md5Checksum;
	}

	private remotePath(parent: string, name: string): string {
		if (!name || name === '.' || name === '..' || /[\\/:\x00-\x1f]/.test(name)) {
			throw new Error('Drive contains an item with a name that cannot be used as a vault path.');
		}
		return parent ? `${parent}/${name}` : name;
	}

	encryption?: EncryptionConfig;

	private async ensureVaultRoot(name: string, selectedVault?: DriveFile) {
		const state = this.stateManager;
		const entry = state.get(ROOT);
		const encrypted = this.encryption;
		if (encrypted && (!this.client.vaultCipher || !sameEncryption(encrypted, this.client.vaultCipher.config))) throw new Error('Unlock your encrypted vault in Tether settings.');
		let root: DriveFile | undefined;
		let created = false;
		const parent = this.folderId === 'root' ? (this.actualDriveRoot ||= (await this.client.getFile('root')).id) : this.folderId;
		if (entry && !entry.pendingCreate) {
			if (this.selectedRootId && entry.driveId !== this.selectedRootId) {
				throw new Error('The selected Drive vault does not match this device’s index. Reconnect the correct vault.');
			}
			root = await this.client.getFile(entry.driveId);
		} else if (this.selectedRootId) {
			root = !encrypted && selectedVault?.id === this.selectedRootId ? selectedVault : await this.client.getFile(this.selectedRootId);
		} else {
			const folders = await this.client.listFolders(parent);
			const matches = folders.filter(folder => folder.name.toLowerCase() === name.toLowerCase());
			if (matches.length > 1) throw new Error('Several Drive folders match this vault. Choose an existing vault explicitly.');
			if (this.createNewVault && matches.some(folder => folder.id !== entry?.driveId)) {
				throw new Error('A vault with this name already exists in this folder. Choose Use existing vault instead.');
			}
			root = entry?.pendingCreate ? matches.find(folder => folder.id === entry.driveId) : matches[0];
			if (!root) {
				root = await this.createFolder(ROOT, name, parent, encrypted ? encryptionProperties(encrypted) : undefined);
				created = true;
			}
		}
		// The stable folder ID is the identity. Local vault names can differ
		// and are never used to rename an already linked Drive vault.
		if (root.trashed || root.mimeType !== GOOGLE_FOLDER_MIME_TYPE || !root.parents?.includes(parent)) {
			throw new Error('The linked vault folder changed. Check your Drive folder and account.');
		}
		const protocol = root.properties?.tetherSync;
		if (encrypted && (!isEncryptedVaultProtocol(protocol) || !sameEncryption(encrypted, encryptionConfig(root.properties)))) {
			throw new Error('This folder is not the expected encrypted vault. No sync changes were made.');
		}
		if (!encrypted && (protocol && !isPlainVaultProtocol(protocol) || !protocol && entry?.protocol)) {
			throw new Error('Incompatible Drive vault. Check the Tether version on all devices.');
		}
		if (!protocol) {
			if (!created && !entry?.pendingCreate && (this.silent || !await this.confirmAction(this.selectedRootId ? 'This folder is not marked as a Tether vault. Confirm that it contains your vault files and that every device is updated to v2. Link this exact folder?' : 'Update Tether on every device first. Switch this Drive vault to two-way sync?'))) {
				throw new Error('Update all devices, then run a manual sync to upgrade this vault.');
			}
			root = await this.client.patchFile(root.id, { properties: { tetherSync: '2' } });
		}
		if (!entry?.protocol || entry.pendingCreate) {
			state.set(ROOT, { driveId: root.id, lastSyncedMtime: 0, remoteMtime: root.modifiedTime, etag: '', folder: true, protocol: root.properties?.tetherSync, remoteName: root.name });
			await state.save();
		} else if (entry.remoteName !== root.name || entry.protocol !== root.properties?.tetherSync) {
			state.set(ROOT, { ...entry, remoteName: root.name, protocol: root.properties?.tetherSync });
			await state.save();
		}
		await this.applyPluginDataPolicy(root);
		return root.id;
	}

	private async createFolder(path: string, name: string, parent: string, properties?: Record<string, string>) {
		const state = this.stateManager;
		const previous = state.get(path);
		if (previous && !previous.pendingCreate && !previous.deletedAt) throw new Error(`Missing Drive folder: ${path}. Check access before retrying.`);
		let reserved = previous?.pendingCreate ? previous.driveId : undefined;
		if (!reserved && this.client.generateFileId) {
			reserved = await this.client.generateFileId();
			state.set(path, { driveId: reserved, folder: true, etag: '', lastSyncedMtime: 0, remoteMtime: '', pendingCreate: true });
			await state.save();
		}
		return this.client.createFolder(name, parent, reserved, properties);
	}

	private async download(path: string, remoteFile: DriveFile, expectedLocal: Stat | null = null) {
		const parts = path.split('/');
		if (parts.length > 1) {
			const folderPath = parts.slice(0, -1).join('/');
			await this.ensureLocalPath(folderPath);
		}

		const downloaded = await this.downloadAndWrite(path, remoteFile, expectedLocal);
		if (!downloaded) return;
		const stat = await this.safeStat(path);
		if (!stat) {
			this.addDeferredFile(path, 'The local file moved during download. Tether will recheck it.');
			return;
		}
		if ((this.markdown(path) && stat.size <= AUTO_MERGE_BYTES) || this.isConfigurationPath(path)) {
			const saved = await this.readStableLocalFile(path, stat, remoteFile.sha256Checksum);
			if (!saved || saved.checksum !== remoteFile.sha256Checksum) {
				this.addDeferredFile(path, 'The file changed just after download. Tether will compare both copies.');
				return;
			}
			await this.recordAgreement(path, remoteFile, stat, saved.content);
		} else await this.recordAgreement(path, remoteFile, stat);
		const remoteSize = this.getRemoteFileSize(remoteFile);
		const wasChunked = Platform.isMobileApp && remoteSize !== null && remoteSize > MOBILE_CHUNKED_DOWNLOAD_BYTES;
		await this.flushStateIfNeeded(wasChunked);
		this.stats.detail = '';
	}

	private async downloadAndWrite(path: string, remoteFile: DriveFile, expectedLocal: Stat | null = null): Promise<boolean> {
		const remoteSize = this.getRemoteFileSize(remoteFile);
		const adapter = this.app.vault.adapter;
		const backupPath = `${path}.tether-backup`;
		const tempPath = `${path}${PARTIAL_DOWNLOAD_SUFFIX}`;
		if (!remoteFile.sha256Checksum) {
			this.addDeferredFile(path, 'Drive did not provide a checksum for this file.');
			return false;
		}
		if (await adapter.exists(backupPath)) {
			throw new Error(`A previous download left a backup at "${backupPath}". Restore or move it before retrying.`);
		}
		const chunked = remoteSize !== null && remoteSize > MOBILE_CHUNKED_DOWNLOAD_BYTES && typeof adapter.appendBinary === 'function';
		if (remoteSize === null) {
			this.addDeferredFile(path, 'Drive did not provide a file size. Retry sync.');
			return false;
		}
		try { return await this.stage(path, remoteFile, expectedLocal, async () => {
			if (chunked) {
				return this.downloadLargeMobileFile(path, remoteFile, remoteSize);
			}
			this.updateStatus('Syncing', { currentFile: path, transfer: { direction: 'download', path, transferred: 0, total: remoteSize || 0 } });
			const content = await this.client.downloadFile(remoteFile.id);
			if (remoteSize !== null && remoteSize !== content.byteLength) {
				throw new DownloadIntegrityError('Drive returned a different file size than expected.');
			}
			if (digest(content) !== remoteFile.sha256Checksum) {
				throw new DownloadIntegrityError('The downloaded file failed checksum verification.');
			}
			await adapter.writeBinary(tempPath, content);
		}, chunked); } catch (error) {
			if (error instanceof DownloadIntegrityError && await this.deferChangedDrive(path, remoteFile)) return false;
			throw error;
		}
	}

	private async deferChangedDrive(path: string, expected: DriveFile) {
		const latest = await this.lookup(expected.id);
		if (!latest || latest.trashed || !this.sameDriveRevision(expected, latest)) {
			this.addDeferredFile(path, 'Drive changed while downloading. Tether will compare the latest copies automatically.');
			return true;
		}
		return false;
	}

	private async stage(path: string, remote: DriveFile, expected: Stat | null, write: () => Promise<void>, retainPartial = false) {
		const adapter = this.app.vault.adapter;
		const temp = path + PARTIAL_DOWNLOAD_SUFFIX;
		const marker = temp + '.json';
		let promoted = false;
		try {
			if (!retainPartial && await adapter.exists(marker)) await adapter.remove(marker);
			await write();
			promoted = await this.promote(path, remote, expected);
			return promoted;
		} finally {
			if (!promoted && !retainPartial && await adapter.exists(temp)) await adapter.remove(temp);
			if ((promoted || !retainPartial) && await adapter.exists(marker)) await adapter.remove(marker);
		}
	}

	private async promote(path: string, remoteFile: DriveFile, expectedLocal: Stat | null) {
		const tempPath = path + PARTIAL_DOWNLOAD_SUFFIX;
		const current = await this.client.getFile(remoteFile.id);
		this.throwIfStopped();
		const decision = this.decisions.get(path);
		const open = expectedLocal && this.isOpenFilePath(path);
		const explicitOpen = open && decision && this.stateManager.pending.get(path)?.review === decision &&
			this.canApplyOpenReview(path, decision.conflict.hash);
		if ((decision && this.stateManager.pending.get(path)?.review !== decision) ||
			current.trashed || !this.sameDriveRevision(remoteFile, current) || (open && !explicitOpen) ||
			!this.sameLocalFile(expectedLocal, await this.safeStat(path))) {
			this.addDeferredFile(path, 'File changed during download. Retry to compare both copies.');
			return false;
		}
		this.applyingRemotePaths.add(path);
		try {
			if (explicitOpen && decision) {
				const adapter = this.app.vault.adapter;
				const bytes = await adapter.readBinary(tempPath);
				const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
				if (digest(new TextEncoder().encode(text).buffer) !== digest(bytes)) throw new Error('Cannot safely apply this text encoding in an open editor.');
				const file = this.app.vault.getAbstractFileByPath(path);
				if (!(file instanceof TFile)) throw new Error('The note is no longer available.');
				await this.app.vault.process(file, original => {
					if (digest(new TextEncoder().encode(original).buffer) !== decision.conflict.hash ||
						!this.canApplyOpenReview(path, decision.conflict.hash)) throw new Error('The note changed during review.');
					return text;
				});
				if (digest(await adapter.readBinary(path)) !== digest(bytes)) throw new Error('The saved note did not match the selected copy.');
				await adapter.remove(tempPath);
			} else await this.replaceWithCompletedDownload(tempPath, path, expectedLocal !== null);
		} finally {
			this.applyingRemotePaths.delete(path);
		}
		return true;
	}

	private sameLocalFile(expected: Stat | null, current: Stat | null): boolean {
		if (!expected || !current) return expected === current;
		return expected.type === current.type && expected.mtime === current.mtime &&
			expected.ctime === current.ctime && expected.size === current.size;
	}

	private getRemoteFileSize(remoteFile: DriveFile): number | null {
		if (!remoteFile.size) return null;
		const size = Number(remoteFile.size);
		return Number.isFinite(size) && size >= 0 ? size : null;
	}

	private async downloadLargeMobileFile(path: string, remoteFile: DriveFile, totalBytes: number) {
		const tempPath = `${path}${PARTIAL_DOWNLOAD_SUFFIX}`;
		const adapter = this.app.vault.adapter;
		const marker = tempPath + '.json';
		const identity = JSON.stringify({ id: remoteFile.id, revision: this.revision(remoteFile), size: totalBytes, hash: remoteFile.sha256Checksum });
		let offset = 0;
		let checksum = sha256.create();
		// Re-hash saved bytes before resuming. If the adapter does not support
		// bounded reads of a partial file, restart the download rather than
		// allocating the whole partial in memory.
		if (await adapter.exists(tempPath) && await adapter.exists(marker)) {
			try {
				const partial = await adapter.stat(tempPath);
				if (partial?.type === 'file' && partial.size <= totalBytes &&
					(partial.size === totalBytes || partial.size % MOBILE_DOWNLOAD_CHUNK_BYTES === 0) &&
					await adapter.read(marker) === identity) {
					const source = await openRangeSource(adapter, tempPath, partial.size);
					if (source) for (let start = 0; start < partial.size; start += 1024 * 1024) {
						this.throwIfStopped();
						checksum.update(new Uint8Array(await source.read(start, Math.min(start + 1024 * 1024, partial.size))));
						await new Promise(resolve => window.setTimeout(resolve, 0));
					}
					if (source) offset = partial.size;
				}
			} catch (error) {
				if (error instanceof SyncStoppedError) throw error;
				checksum = sha256.create();
			}
		}
		if (!offset) {
			if (await adapter.exists(tempPath)) await adapter.remove(tempPath);
			await adapter.write(marker, identity);
		}
		syncDiagnostics.info(`Chunked download starting at ${this.formatBytes(offset)} of ${this.formatBytes(totalBytes)}`, path);
		let firstChunk = offset === 0;

		while (offset < totalBytes) {
			this.throwIfStopped();
			const end = Math.min(totalBytes - 1, offset + MOBILE_DOWNLOAD_CHUNK_BYTES - 1);
			const bytesWritten = await this.downloadAndWriteChunk(tempPath, remoteFile.id, offset, end, firstChunk, checksum);
			offset += bytesWritten;
			firstChunk = false;

			const fileName = path.split('/').pop() || path;
			const pct = Math.min(100, Math.round((offset / totalBytes) * 100));
			this.updateStatus(
				`Pulling ${this.stats.processed}/${this.stats.totalFiles} · ${fileName} ${pct}%`,
				{ currentFile: path, detail: `Downloading ${this.formatBytes(offset)} / ${this.formatBytes(totalBytes)} in low-memory chunks`, transfer: { direction: 'download', path, transferred: offset, total: totalBytes } }
			);

			// Give the WebView a frame to release the completed response before requesting
			// the next chunk and let Obsidian remain interactive during long videos.
			await new Promise<void>(resolve => window.setTimeout(resolve, MOBILE_WORK_YIELD_MS));
		}

		if (bytesToHex(checksum.digest()) !== remoteFile.sha256Checksum) {
			if (await adapter.exists(tempPath)) await adapter.remove(tempPath);
			if (await adapter.exists(marker)) await adapter.remove(marker);
			throw new DownloadIntegrityError('The downloaded file failed checksum verification.');
		}
		syncDiagnostics.info(`Chunked mobile download verified (${this.formatBytes(totalBytes)})`, path);
	}

	private async downloadAndWriteChunk(tempPath: string, driveId: string, start: number, end: number, firstChunk: boolean, checksum: ReturnType<typeof sha256.create>): Promise<number> {
		const expectedBytes = end - start + 1;
		const chunk = await this.client.downloadFileRange(driveId, start, end);

		if (chunk.status !== 206) {
			throw new DownloadIntegrityError(`Drive did not honor the low-memory byte range request (HTTP ${chunk.status}).`);
		}
		if (chunk.content.byteLength !== expectedBytes) {
			throw new DownloadIntegrityError(`Drive returned ${chunk.content.byteLength} bytes for a ${expectedBytes}-byte download range.`);
		}
		checksum.update(new Uint8Array(chunk.content));

		if (firstChunk) {
			await this.app.vault.adapter.writeBinary(tempPath, chunk.content);
		} else {
			await this.app.vault.adapter.appendBinary(tempPath, chunk.content);
		}
		return chunk.content.byteLength;
	}

	private async replaceWithCompletedDownload(tempPath: string, path: string, replacing: boolean) {
		const adapter = this.app.vault.adapter;
		const backupPath = `${path}.tether-backup`;
		if (replacing) await adapter.rename(path, backupPath);
		try {
			await adapter.rename(tempPath, path);
		} catch (error) {
			if (replacing && !(await adapter.exists(path))) await adapter.rename(backupPath, path);
			throw error;
		}
		if (replacing) await adapter.remove(backupPath);
	}

	private async ensureLocalPath(path: string) {
		if (!path || path === '.') return;
		if (await this.app.vault.adapter.exists(path)) return;

		const parts = path.split('/');
		const parent = parts.slice(0, -1).join('/');
		if (parent) await this.ensureLocalPath(parent);
		
		try {
			await this.app.vault.adapter.mkdir(path);
		} catch (e) {
			const msg = this.getErrorMessage(e).toLowerCase();
			if (!msg.includes('already exists') && !await this.app.vault.adapter.exists(path)) {
				throw e;
			}
		}
	}

	private async readStableLocalFile(path: string, stat: Stat, expectedChecksum?: string): Promise<LocalFile | null> {
		let local;
		try {
			local = await localContent(this.app.vault.adapter, path, stat, () => this.throwIfStopped(), expectedChecksum);
		} catch (error) {
			if (error instanceof LocalFileChangedError) {
				this.addDeferredFile(path, 'File changed while reading. Tether will retry automatically.');
				return null;
			}
			if (!(error instanceof RangeError)) throw error;
			this.addDeferredFile(path, 'This device could not allocate memory for the file. Free memory and retry sync.');
			return null;
		}
		if (!this.sameLocalFile(stat, await this.safeStat(path))) {
			this.addDeferredFile(path, 'File changed while reading. Tether will retry.');
			return null;
		}
		return { ...local, stat };
	}

	private async deferIfChangedAfterUpload(path: string, syncedStat: Stat) {
		const latestStat = await this.safeStat(path);
		if (!this.sameLocalFile(syncedStat, latestStat)) {
			this.addDeferredFile(path, 'changed while syncing');
		}
	}

	private addDeferredFile(path: string, reason: string, action?: 'close-note') {
		if (this.blocked.has(path)) return;
		this.blocked.add(path);
		if (isHiddenSyncPath(path)) {
			this.hiddenDeferred.add(path);
			syncDiagnostics.warn(reason, path);
		} else this.stats.deferred.push(action ? { path, reason, action } : { path, reason });
		if (this.stateManager.get(path)?.preserved?.length) this.refreshConflicts();
	}

	private getMimeType(extension: string): string {
		const mimes: Record<string, string> = {
			'md': 'text/markdown',
			'txt': 'text/plain',
			'png': 'image/png',
			'jpg': 'image/jpeg',
			'jpeg': 'image/jpeg',
			'gif': 'image/gif',
			'pdf': 'application/pdf',
			'mp4': 'video/mp4',
			'zip': 'application/zip'
		};
		return mimes[extension] || 'application/octet-stream';
	}
}
