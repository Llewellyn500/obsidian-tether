import { App, Plugin, PluginSettingTab, Setting, Notice, addIcon, WorkspaceLeaf, TAbstractFile, TFile, Modal, Platform } from 'obsidian';
import { StateManager, ROOT } from './sync/state';
import { GoogleDriveClient, DriveFile, isSessionExpiredError } from './sync/gdrive';
import { SyncEngine, SyncMode, SyncStoppedError } from './sync/engine';
import type { HistorySnapshot } from './sync/engine';
import type { DriveRevision } from './sync/gdrive';
import { VersionHistoryModal } from './ui/history-modal';
import { showSelectableText } from './ui/selectable-text';
import { FolderSuggestModal } from './ui/folder-modal';
import { SetupGuideModal } from './ui/setup-guide';
import { VaultCipher, encryptionConfig, ENCRYPTED_PROTOCOL, type EncryptionConfig } from './sync/encryption';
import { requestVaultPassphrase } from './ui/encryption-modal';
import { renderVaultSettings } from './ui/vault-settings';
import { OAuthManager, OAuthTokenResponse } from './auth/oauth';
import { SyncStatusView, ConflictView, VIEW_TYPE_SYNC_STATUS, VIEW_TYPE_CONFLICTS } from './ui/sync-view';
import type { Review, ReviewChoice } from './ui/conflict-view';
import { ConflictFileView, VIEW_TYPE_CONFLICT_FILE } from './ui/conflict-file-view';
import { HandwritingLayoutSupport } from './sync/handwriting-layout';

import { cloudCheckDelay, LOCAL_CHANGE_DEBOUNCE_MS, DEFAULT_CLOUD_CHECK_MINUTES, POLL_POLICY_VERSION, ACTIVE_WINDOW_MS } from './sync/scheduling';

type RunOptions = { silent?: boolean; revealStatus?: boolean; showStartNotice?: boolean; selectedVault?: DriveFile; prepare?: () => Promise<void> };

const STARTUP_PULL_DELAY_MS = 1800;
const BACKGROUND_SYNC_IDLE_DELAY_MS = LOCAL_CHANGE_DEBOUNCE_MS;
const ACCESS_TOKEN_REFRESH_BUFFER_MS = 5 * 60 * 1000;
const DEFAULT_ACCESS_TOKEN_TTL_MS = 55 * 60 * 1000;
 
interface GoogleDriveSyncSettings {
	accessToken: string;
	accessTokenExpiresAt: number;
	refreshToken: string;
	clientId: string;
	clientSecret: string;
	codeVerifier: string;
	authState: string;
	userEmail: string;
	folderId: string;
	folderName: string;
	vaultRootId: string;
	vaultMode: 'legacy' | 'new' | 'existing';
	encryption?: EncryptionConfig;
	syncInterval: number;
	pollPolicyVersion: number;
	syncOnStartup: boolean;
	syncPaused: boolean;
	initialPullComplete: boolean;
	lastPluginVersion: string;
}

const DEFAULT_SETTINGS: GoogleDriveSyncSettings = {
	accessToken: '',
	accessTokenExpiresAt: 0,
	refreshToken: '',
	clientId: '',
	clientSecret: '',
	codeVerifier: '',
	authState: '',
	userEmail: '',
	folderId: '',
	folderName: '',
	vaultRootId: '',
	vaultMode: 'legacy',
	syncInterval: DEFAULT_CLOUD_CHECK_MINUTES,
	pollPolicyVersion: POLL_POLICY_VERSION,
	syncOnStartup: true,
	syncPaused: false,
	initialPullComplete: false,
	lastPluginVersion: '',
}

export default class GoogleDriveSyncPlugin extends Plugin {
	settings!: GoogleDriveSyncSettings;
	stateManager!: StateManager;
	client!: GoogleDriveClient;
	syncEngine!: SyncEngine;
	statusBarItem!: HTMLElement;
	isSyncing: boolean = false;
	private activeSync?: Promise<boolean>;
	private reviewingConflict = false;
	private conflictDrain?: Promise<void>;
	private lastLocalChangeAt = 0;
	private startupPullTimeoutId: number | null = null;
	private backgroundSyncIntervalId: number | null = null;
	private localSyncTimeoutId: number | null = null;
	private idlePolls = 0;
	private lastActivityAt = Date.now();
	private disposed = false;
	private settingTab?: GoogleDriveSyncSettingTab;
	private vaultCipher?: VaultCipher;
	private folderIdReservations = new Map<string, Promise<string>>();

	async onload() {
		await this.loadSettings();

		this.registerView(
			VIEW_TYPE_SYNC_STATUS,
			(leaf) => new SyncStatusView(leaf)
		);

		this.registerView(VIEW_TYPE_CONFLICTS, leaf => new ConflictView(leaf));
		this.registerView(VIEW_TYPE_CONFLICT_FILE, leaf => new ConflictFileView(leaf));
		this.statusBarItem = this.addStatusBarItem();
		this.statusBarItem.setText('Tether: Ready');
		this.statusBarItem.onClickEvent(() => this.activateView());

		this.stateManager = new StateManager(this);
		await this.stateManager.load();

		const enqueue = (path: string, kind: 'write' | 'move' | 'delete', folder: boolean, from?: string) => {
			if (!this.settings.folderId || !this.syncEngine?.shouldScheduleLocalChange(path)) return;
			void this.syncEngine.queueChange(path, { kind, from, folder }).catch(error => {
				this.syncEngine.updateStatus('Failed', { failed: 1, errors: [{ path, message: String(error) }] }, true);
			});
			this.lastLocalChangeAt = Date.now();
			this.scheduleLocalSync();
		};
		new HandwritingLayoutSupport(this, (path, stat) => {
			if (this.syncEngine?.shouldScheduleLocalChange(path, stat)) enqueue(path, 'write', false);
		}).start();
		const markLocalChange = (file: TAbstractFile, kind: 'write' | 'move' | 'delete', from?: string) =>
			enqueue(file.path, kind, !(file instanceof TFile), from);
		this.app.workspace.onLayoutReady(() => {
			if (this.disposed) return;
			this.registerEvent(this.app.vault.on('create', file => markLocalChange(file, 'write')));
			this.registerEvent(this.app.vault.on('modify', file => markLocalChange(file, 'write')));
			this.registerEvent(this.app.vault.on('delete', file => markLocalChange(file, 'delete')));
			this.registerEvent(this.app.vault.on('rename', (file, old) => markLocalChange(file, 'move', old)));
		});
		this.registerDomEvent(window, 'offline', () => {
			this.clearBackgroundSyncInterval();
			this.syncEngine?.updateStatus('Offline', undefined, true);
		});
		this.registerDomEvent(window, 'online', () => this.wakeSync());
		const activity = () => {
			const wasIdle = Date.now() - this.lastActivityAt > ACTIVE_WINDOW_MS;
			this.lastActivityAt = Date.now();
			if (wasIdle) this.wakeSync();
		};
		this.registerDomEvent(window, 'focus', activity);
		this.registerDomEvent(document, 'pointerdown', activity);
		this.registerDomEvent(document, 'keydown', activity);
		this.registerDomEvent(document, 'visibilitychange', () => {
			if (document.visibilityState === 'visible') { this.lastActivityAt = Date.now(); this.wakeSync(); }
			else this.scheduleBackgroundSync();
		});

		const pluginVersionChanged = this.settings.lastPluginVersion !== this.manifest.version;
		let shouldScheduleStartupPull = false;
		if (this.settings.accessToken) {
			this.initializeClient();
			this.setupSyncEngine();
			
			shouldScheduleStartupPull = (this.settings.syncOnStartup || pluginVersionChanged) && !!this.settings.folderId;
			if (!shouldScheduleStartupPull && pluginVersionChanged) {
				this.settings.lastPluginVersion = this.manifest.version;
				await this.saveSettings();
			}
		} else if (pluginVersionChanged) {
			this.settings.lastPluginVersion = this.manifest.version;
			await this.saveSettings();
		}
		if (!this.syncEngine && this.settings.folderId) {
			this.initializeClient();
			this.setupSyncEngine();
		}

		this.addRibbonIcon('cloud', 'Tether sync status', () => this.activateView()).addClass('gdrive-sync-ribbon-icon');
		this.addCommand({ id: 'sync-google-drive', name: 'Sync now', callback: () => this.manualSync() });
		this.addCommand({ id: 'open-tether-conflicts', name: 'Review conflicts', callback: () => this.activateConflictView() });

		// File-specific history is reachable from the file menu (desktop and
		// mobile) or the command palette with the current note selected.
		this.registerEvent(this.app.workspace.on('file-menu', (menu, file) => {
			if (!(file instanceof TFile) || !this.settings.folderId) return;
			menu.addItem(item => item.setTitle('Tether: Version history').setIcon('history').onClick(() => this.openVersionHistory(file.path)));
		}));
		this.addCommand({
			id: 'tether-version-history', name: 'Version history',
			checkCallback: checking => {
				const file = this.app.workspace.getActiveFile();
				if (!file || !this.settings.folderId) return false;
				if (!checking) void this.openVersionHistory(file.path);
				return true;
			}
		});


		this.addCommand({
			id: 'open-gdrive-sync-status',
			name: 'Open Sync Status Sidebar',
			callback: () => this.activateView()
		});

		// Add settings tab
		this.settingTab = new GoogleDriveSyncSettingTab(this.app, this);
		this.addSettingTab(this.settingTab);

		if (shouldScheduleStartupPull) {
			this.scheduleStartupPullSync();
		} else {
			this.scheduleBackgroundSync();
		}

		console.log('Google Drive Sync plugin loaded');
	}

	async activateView() {
		const { workspace } = this.app;

		let leaf: WorkspaceLeaf | null = null;
		const leaves = workspace.getLeavesOfType(VIEW_TYPE_SYNC_STATUS);

		if (leaves.length > 0) {
			leaf = leaves[0];
		} else {
			leaf = workspace.getRightLeaf(false);
			if (!leaf) return;
			await leaf.setViewState({ type: VIEW_TYPE_SYNC_STATUS, active: true });
		}

		workspace.revealLeaf(leaf);
	}

	async activateConflictView() {
		const workspace = this.app.workspace;
		if (Platform.isMobileApp) workspace.rightSplit.collapse();
		let leaf = workspace.getLeavesOfType(VIEW_TYPE_CONFLICTS)[0];
		if (!leaf) {
			leaf = workspace.getLeaf(true);
			await leaf.setViewState({ type: VIEW_TYPE_CONFLICTS, active: true });
		}
		await workspace.revealLeaf(leaf);
		(leaf.view as ConflictView).updateStats?.(this.syncEngine?.stats || {});
	}

	async onunload() {
		this.disposed = true;
		this.clearAutomaticSyncTimers();
		if (this.isSyncing) this.syncEngine?.requestStop();
		await this.stateManager.save();
		console.log('Google Drive Sync plugin unloaded');
	}

	async loadSettings() {
		const saved = await this.loadData();
		this.settings = Object.assign({}, DEFAULT_SETTINGS, saved);
		if (saved && saved.pollPolicyVersion !== POLL_POLICY_VERSION) {
			if (this.settings.syncInterval > 0) this.settings.syncInterval = DEFAULT_CLOUD_CHECK_MINUTES;
			this.settings.pollPolicyVersion = POLL_POLICY_VERSION;
			await this.saveData(this.settings);
		}
	}

	initializeClient() {
		this.client = new GoogleDriveClient(
			this.settings.accessToken,
			async (tokens: OAuthTokenResponse) => {
				this.applyTokenResponse(tokens);
				// Keep this client instance so in-flight retry reservations survive token refresh.
				await this.saveData(this.settings);
			},
			{
				refreshToken: this.settings.refreshToken,
				clientId: this.settings.clientId,
				clientSecret: this.settings.clientSecret
			},
			this.folderIdReservations
		);
		this.client.vaultCipher = this.vaultCipher;
	}

	setupSyncEngine() {
		if (!this.settings.folderId) return;
		
		if (!this.syncEngine) {
			this.syncEngine = new SyncEngine(this.app, this.client, this.stateManager, this.settings.folderId, this.statusBarItem,
				message => new Promise<boolean>(resolve => {
					const modal = new Modal(this.app);
					modal.contentEl.createEl('h3', { text: 'Review sync' });
					modal.contentEl.createEl('p', { text: message });
					new Setting(modal.contentEl)
						.addButton(b => b.setButtonText('Cancel').onClick(() => modal.close()))
						.addButton(b => b.setButtonText('Continue').setWarning().onClick(() => {
							resolve(true);
							modal.close();
						}));
					modal.onClose = () => resolve(false);
					modal.open();
				}));
		} else {
			this.syncEngine.client = this.client;
			this.syncEngine.folderId = this.settings.folderId;
		}
		this.syncEngine.selectedRootId = this.settings.vaultRootId;
		this.syncEngine.createNewVault = this.settings.vaultMode === 'new';
		this.syncEngine.encryption = this.settings.encryption;
		if (this.encryptionLocked()) this.syncEngine.updateStatus('Vault locked', undefined, true);
	}

	encryptionLocked() {
		return (!!this.settings.encryption || this.stateManager?.get(ROOT)?.protocol === ENCRYPTED_PROTOCOL) && !this.vaultCipher;
	}

	async unlockVault() {
		if (this.isSyncing || this.activeSync) throw new Error('Wait for the current sync to finish.');
		const config = this.settings.encryption;
		if (!config) throw new Error('Encryption settings are missing. Reconnect this encrypted vault on a fresh local vault.');
		const key = await VaultCipher.unlock(config, await requestVaultPassphrase(this.app, false));
		if (this.isSyncing || this.activeSync || this.settings.encryption !== config) throw new Error('Vault settings changed. Try again.');
		this.vaultCipher = key;
		this.initializeClient(); this.setupSyncEngine();
		this.syncEngine.updateStatus('Idle', undefined, true);
		this.refreshStatusViews(); this.wakeSync();
	}

	lockVault() {
		if (this.isSyncing || this.activeSync) throw new Error('Wait for the current sync to finish.');
		this.clearAutomaticSyncTimers();
		this.vaultCipher = undefined;
		if (this.client) this.client.vaultCipher = undefined;
		this.initializeClient();
		this.setupSyncEngine();
		this.refreshStatusViews();

	}

	async saveSettings() {
		const hadStartupPullPending = this.startupPullTimeoutId !== null;
		const old = await this.loadData();
		const folderChanged = !!this.settings.folderId && (this.settings.folderId !== old?.folderId ||
			this.settings.vaultRootId !== (old?.vaultRootId || '') || this.settings.vaultMode !== (old?.vaultMode || 'legacy') ||
			JSON.stringify(this.settings.encryption) !== JSON.stringify(old?.encryption));
		if (folderChanged) {
			this.settings.initialPullComplete = false;
		}
		if (folderChanged) {
			new Notice('Sync folder changed. Resetting local sync state...');
			const statePath = this.stateManager?.getStatePath?.() ?? `${this.app.vault.configDir || '.obsidian'}/gdrive-sync.json`;
			if (this.stateManager) {
				await this.stateManager.archiveConnection();
				this.stateManager.clear();
				await this.stateManager.save();
				const backup = `${statePath}.tether-backup`;
				if (await this.app.vault.adapter.exists(backup)) await this.app.vault.adapter.remove(backup);
			}
			this.syncEngine = undefined as any;
		}
		await this.saveData(this.settings);

		if (this.settings.accessToken) {
			this.initializeClient();
			this.setupSyncEngine();
		}

		const shouldKeepStartupPullPending = hadStartupPullPending &&
			(this.settings.syncOnStartup || this.settings.lastPluginVersion !== this.manifest.version);
		this.refreshAutomaticSyncTimers(shouldKeepStartupPullPending);
	}

	async selectVault(folder: DriveFile, mode: 'new' | 'existing', encryptedNew = false) {
		if (this.isSyncing) throw new Error('Wait for the current sync to finish.');
		if (this.settings.folderId && this.stateManager.pending.size) throw new Error('Resolve or sync all pending changes before changing vaults.');
		const selected = await this.client.getFile(folder.id);
		if (selected.trashed || selected.mimeType !== 'application/vnd.google-apps.folder') throw new Error('Choose an available Drive folder.');
		if (mode === 'existing' && !selected.parents?.length) throw new Error('Choose the folder containing the vault, not My Drive itself.');
		if (mode === 'existing' && selected.properties?.tetherSync && selected.properties.tetherSync !== '2' && selected.properties.tetherSync !== ENCRYPTED_PROTOCOL) {
			throw new Error('This vault uses an incompatible Tether version.');
		}
		if (mode === 'new') {
			if (selected.properties?.tetherSync) throw new Error('Choose a parent folder, not a linked vault.');
			const children = await this.client.listFolders(selected.id);
			if (children.some(item => item.name.toLowerCase() === this.app.vault.getName().toLowerCase())) {
				throw new Error('A vault with this name already exists here. Choose Use existing vault instead.');
			}
		}
		if (this.isSyncing || (this.settings.folderId && this.stateManager.pending.size)) throw new Error('Sync or edits started during selection. Try again after saving.');
		const entry = this.stateManager.get(ROOT);
		const currentRoot = this.settings.folderId && !entry?.pendingCreate ? entry?.driveId : undefined;
		if (currentRoot && (mode !== 'existing' || currentRoot !== selected.id)) {
			throw new Error('This local vault is already linked. Create an empty Obsidian vault to connect to a different Drive vault.');
		}
		if (currentRoot && mode === 'existing' && currentRoot === selected.id) return;
		const config = mode === 'existing' ? encryptionConfig(selected.properties) : undefined;
		const cipher = config ? await VaultCipher.unlock(config, await requestVaultPassphrase(this.app, false))
			: mode === 'new' && encryptedNew ? await VaultCipher.create(await requestVaultPassphrase(this.app, true)) : undefined;
		if (this.isSyncing || this.activeSync || (this.settings.folderId && this.stateManager.pending.size)) throw new Error('Sync or edits started during selection. Try again after saving.');
		this.clearAutomaticSyncTimers();
		const previousSettings = { ...this.settings };
		const previousCipher = this.vaultCipher;
		this.vaultCipher = cipher;
		this.settings.encryption = cipher?.config;
		this.settings.folderId = mode === 'existing' ? selected.parents![0] : selected.id;
		this.settings.folderName = selected.name;
		this.settings.vaultRootId = mode === 'existing' ? selected.id : '';
		this.settings.vaultMode = mode;
		this.settings.syncPaused = false;
		this.settings.syncOnStartup = true;
		if (this.settings.syncInterval <= 0) this.settings.syncInterval = DEFAULT_CLOUD_CHECK_MINUTES;
		try { await this.saveSettings(); } catch (error) { this.settings = previousSettings; this.vaultCipher = previousCipher; this.initializeClient(); this.setupSyncEngine(); throw error; }
		void this.initialSync(mode === 'existing' ? selected : undefined);
	}

	private applyTokenResponse(tokens: OAuthTokenResponse) {
		this.settings.accessToken = tokens.access_token;
		if (tokens.refresh_token) {
			this.settings.refreshToken = tokens.refresh_token;
		}
		this.settings.accessTokenExpiresAt = this.getAccessTokenExpiresAt(tokens);
	}

	private getAccessTokenExpiresAt(tokens: OAuthTokenResponse): number {
		const expiresIn = Number(tokens.expires_in);
		const ttlMs = Number.isFinite(expiresIn) && expiresIn > 0
			? expiresIn * 1000
			: DEFAULT_ACCESS_TOKEN_TTL_MS;
		return Date.now() + ttlMs;
	}

	private shouldRefreshAccessToken(): boolean {
		return !this.settings.accessTokenExpiresAt ||
			this.settings.accessTokenExpiresAt - Date.now() <= ACCESS_TOKEN_REFRESH_BUFFER_MS;
	}

	async ensureValidSession(showNotice = true): Promise<boolean> {
		if (!this.settings.accessToken) {
			if (showNotice) {
				new Notice('Please log in to Google Drive first in settings.');
			}
			return false;
		}

		if (!this.shouldRefreshAccessToken()) {
			return true;
		}

		if (!this.settings.refreshToken) {
			await this.handleExpiredSession(showNotice);
			return false;
		}

		if (!this.client) {
			this.initializeClient();
		}

		try {
			await this.client.refreshAccessToken();
			return true;
		} catch (error) {
			if (isSessionExpiredError(error)) {
				await this.handleExpiredSession(true);
			} else {
				console.error('Session refresh failed', error);
				if (showNotice) {
					new Notice('Could not refresh Google session: ' + (error instanceof Error ? error.message : String(error)));
				}
			}
			return false;
		}
	}

	private async handleExpiredSession(showNotice = true) {
		this.settings.accessToken = '';
		this.settings.accessTokenExpiresAt = 0;
		this.settings.refreshToken = '';
		this.settings.codeVerifier = '';
		this.settings.authState = '';
		this.settings.userEmail = '';
		await this.saveSettings();

		if (this.syncEngine) {
			this.syncEngine.updateStatus('Session expired', {
				currentFile: '',
				failed: 1,
				errors: [{ path: 'Google Drive', message: 'Session expired. Please log in again in Tether settings.' }]
			}, true);
		}

		if (showNotice) {
			new Notice('Google session expired. Please log in again in Tether settings.');
		}
	}

	async manualSync(options: { revealStatus?: boolean } = {}) {
		await this.runSync('sync', { revealStatus: options.revealStatus });
	}

	async pullSync() {
		await this.runSync('pull');
	}

	async pushSync() {
		await this.runSync('push');
	}

	async initialSync(selectedVault?: DriveFile) {
		await this.runSync('sync', { selectedVault });
	}

	async stopAutomaticSync() {
		const wasSyncing = this.isSyncing;
		this.settings.syncPaused = true;
		this.clearAutomaticSyncTimers();

		if (this.syncEngine && wasSyncing) {
			this.syncEngine.requestStop();
		}

		await this.saveSettings();
		if (this.syncEngine && !wasSyncing) {
			this.syncEngine.updateStatus('Auto sync stopped', { currentFile: '' }, true);
		}
		this.refreshStatusViews();

		new Notice(wasSyncing ? 'Tether auto sync stopped. Current sync is stopping...' : 'Tether auto sync stopped.');
	}

	async resumeAutomaticSync() {
		this.settings.syncPaused = false;
		await this.saveSettings();

		if (this.syncEngine && !this.isSyncing) {
			this.syncEngine.updateStatus('Idle', { currentFile: '' }, true);
		}
		await this.backgroundSync();
		this.refreshStatusViews();

		new Notice('Tether auto sync resumed.');
	}

	// Take a single sync slot, including the session check and preparation.
	private runSync(mode: SyncMode, options: RunOptions = {}): Promise<boolean> {
		if (this.activeSync || this.isSyncing) {
			if (!options.silent) new Notice('Tether is already checking or syncing your changes.');
			return Promise.resolve(false);
		}
		const pass = this.runSyncPass(mode, options).finally(() => {
			if (this.activeSync === pass) this.activeSync = undefined;
		});
		this.activeSync = pass;
		return pass;
	}

	async openVersionHistory(path: string) {
		if (this.encryptionLocked()) { new Notice('Unlock your encrypted vault in Tether settings first.'); return; }
		if (this.disposed || !this.syncEngine || !await this.ensureValidSession(true)) {
			new Notice('Connect Tether and sync this vault first.');
			return;
		}
		const engine = this.syncEngine;
		const folder = this.settings.folderId, root = this.settings.vaultRootId, account = this.settings.userEmail;
		const check = () => {
			if (this.disposed || this.syncEngine !== engine || this.settings.folderId !== folder ||
				this.settings.vaultRootId !== root || this.settings.userEmail !== account || !this.settings.accessToken) {
				throw new Error('The connected vault changed. Close history and reopen it.');
			}
		};
		new VersionHistoryModal(this.app, path, {
			snapshot: async () => { check(); return engine.historySnapshot(path); },
			page: async (snapshot, token) => { check(); return engine.historyPage(snapshot, token); },
			open: async (snapshot, revision, keep) => { check(); return engine.openHistoryVersion(snapshot, revision, keep); },
			restore: async (snapshot, revision, asCopy) => { check(); return this.applyHistoryVersion(snapshot, revision, asCopy, check); }
		}).open();
	}

	private async applyHistoryVersion(snapshot: HistorySnapshot, revision: DriveRevision, asCopy: boolean, check: () => void) {
		while (this.activeSync) await this.activeSync;
		check();
		let restored: string | undefined, failure: unknown;
		await this.runSync('sync', {
			revealStatus: false, showStartNotice: false,
			prepare: async () => {
				check();
				try { restored = await this.syncEngine.restoreHistoryVersion(snapshot, revision, asCopy); }
				catch (error) { failure = error; throw error; }
			}
		});
		if (failure) throw failure;
		if (!restored) throw new Error('Could not restore the version. Reconnect and try again.');
		return restored;
	}

	async applyConflictReview(review: Review, choice?: ReviewChoice, draft?: string, applying?: () => void) {
		if (this.reviewingConflict) throw new Error('Another choice is being saved.');
		this.reviewingConflict = true;
		try {
			const engine = this.syncEngine;
			if (this.disposed || !this.settings.folderId || !engine) throw new Error('Reconnect to the same vault and try again.');
			if ('conflict' in review) {
				const current = engine.stats.conflicts.find(item => item.originalPath === review.path);
				if (current && (current.hash !== review.conflict.hash || current.revision !== review.conflict.revision)) {
					throw new Error('This file changed during review. Compare the latest copies.');
				}
				if (!choice || (choice === 'merged' && draft === undefined)) throw new Error('Choose a copy to keep.');
				applying?.();
				await engine.resolveConflict(review.conflict, choice, draft);
			} else {
				while (this.activeSync) await this.activeSync;
				const latest = this.stateManager.get(review.path);
				if (this.disposed || this.syncEngine !== engine || !latest?.preserved || latest.driveId !== review.driveId ||
					JSON.stringify(latest.preserved) !== JSON.stringify(review.revisions)) throw new Error('The Drive versions changed. Review the latest versions.');
				await engine.reviewedVersions(review.path);
			}
			this.refreshStatusViews();
			this.drainConflictChoices();
			return 'Choice saved. Applying in the background.';
		} finally { this.reviewingConflict = false; }
	}

	private drainConflictChoices() {
		if (this.conflictDrain) return;
		const engine = this.syncEngine, root = this.settings.vaultRootId, folder = this.settings.folderId;
		this.conflictDrain = (async () => {
			// Let any current pass finish, then drain the next snapshot. Choices
			// made during that pass get one further pass, not a busy retry loop.
			while (this.activeSync) await this.activeSync;
			while (!this.disposed && this.syncEngine === engine && this.settings.vaultRootId === root && this.settings.folderId === folder) {
				const before = new Set([...this.stateManager.pending.values()].map(op => op.review).filter(Boolean));
				await this.runSync('sync', { silent: true, revealStatus: false, showStartNotice: false });
				if (![...this.stateManager.pending.values()].some(op => op.review && !before.has(op.review))) break;
			}
		})().catch(error => console.error('Tether conflict sync failed', error)).finally(() => {
			this.conflictDrain = undefined;
			this.refreshStatusViews();
		});
	}

	private async runSyncPass(mode: SyncMode, options: RunOptions): Promise<boolean> {
		if (this.encryptionLocked()) {
			this.syncEngine?.updateStatus('Vault locked', undefined, true);
			if (!options.silent) new Notice('Unlock your encrypted vault in Tether settings.');
			return false;
		}
		if (this.isSyncing) {
			if (!options.silent) new Notice('Tether is already checking or syncing your changes.');
			return false;
		}
		if (!this.settings.accessToken) {
			new Notice('Please log in to Google Drive first in settings.');
			return false;
		}
		if (!this.settings.folderId) {
			new Notice('Please select a Google Drive folder in settings.');
			return false;
		}
		this.isSyncing = true;
		this.settingTab?.refreshVaultSection();
		const started = Date.now();
		try {
			if (!(await this.ensureValidSession(!options.silent))) {
				if (this.settings.accessToken) this.syncEngine?.updateStatus('Failed', { failed: 1, errors: [{ path: 'Google Drive', message: 'Check your connection and retry sign-in.' }] }, true);
				return false;
			}
			if (options.revealStatus ?? true) await this.activateView();
			this.setupSyncEngine();
			await options.prepare?.();
			if (!options.silent && (options.showStartNotice ?? true)) {
				new Notice('Syncing vault…');
			}
			await this.syncEngine.sync({ mode, silent: options.silent, selectedVault: options.selectedVault });
			const syncCompleted = this.syncEngine.stats.status === 'Synced';
			let settingsChanged = false;
			if (!this.settings.initialPullComplete && syncCompleted) {
				this.settings.initialPullComplete = true;
				settingsChanged = true;
			}
			if (syncCompleted && this.settings.lastPluginVersion !== this.manifest.version) {
				this.settings.lastPluginVersion = this.manifest.version;
				settingsChanged = true;
			}
			if (settingsChanged) {
				await this.saveSettings();
			}
			return true;
		} catch (error) {
			if (error instanceof SyncStoppedError) {
				this.syncEngine.updateStatus('Stopped', { currentFile: '' }, true);
				if (!options.silent) {
					new Notice('Sync stopped.');
				}
			} else if (isSessionExpiredError(error)) {
				await this.handleExpiredSession(true);
			} else if (!options.silent) {
				console.error(`${mode} failed`, error);
				new Notice(`Sync failed: ${error instanceof Error ? error.message : String(error)}`);
			} else {
				console.error(`${mode} failed`, error);
			}
			return false;
		} finally {
			this.isSyncing = false;
			this.refreshStatusViews();
			if (this.lastLocalChangeAt > started && this.stateManager.pending.size) this.scheduleLocalSync();
		}
	}

	async startupPullSync() {
		if (this.settings.syncPaused || this.isSyncing || !this.settings.accessToken || !this.settings.folderId) return;
		await this.runSync('sync', { silent: true, revealStatus: false, showStartNotice: false });
	}

	async backgroundSync() {
		if (!this.backgroundSyncEnabled() || this.isSyncing || this.startupPullTimeoutId !== null ||
			(Platform.isMobileApp && document.visibilityState === 'hidden')) return;
		if (!navigator.onLine) {
			this.syncEngine?.updateStatus('Offline', undefined, true);
			return;
		}
		if (Date.now() - this.lastLocalChangeAt < BACKGROUND_SYNC_IDLE_DELAY_MS) return;

		await this.runSync('sync', { silent: true, revealStatus: false });
		const stats = this.syncEngine?.stats;
		this.idlePolls = stats?.processed && stats.status === 'Synced' ? 0 : Math.min(6, this.idlePolls + 1);
		this.scheduleBackgroundSync();
	}

	private wakeSync() {
		this.idlePolls = 0;
		this.scheduleBackgroundSync();
		void this.backgroundSync();
	}

	private backgroundSyncEnabled(): boolean {
		return !this.disposed && !this.encryptionLocked() && !this.settings.syncPaused && !!this.settings.accessToken && !!this.settings.folderId &&
			this.settings.syncInterval > 0;
	}

	private scheduleLocalSync() {
		if (this.localSyncTimeoutId !== null) window.clearTimeout(this.localSyncTimeoutId);
		this.localSyncTimeoutId = null;
		if (!this.backgroundSyncEnabled()) return;
		this.localSyncTimeoutId = window.setTimeout(() => {
			this.localSyncTimeoutId = null;
			void this.backgroundSync();
		}, BACKGROUND_SYNC_IDLE_DELAY_MS);
	}

	private scheduleStartupPullSync() {
		this.clearStartupPullTimeout();
		this.clearBackgroundSyncInterval();

		if (this.encryptionLocked() || this.settings.syncPaused || !this.settings.accessToken || !this.settings.folderId) return;

		this.startupPullTimeoutId = window.setTimeout(async () => {
			this.startupPullTimeoutId = null;
			if (this.settings.syncPaused) return;

			try {
				await this.startupPullSync();
			} finally {
				this.scheduleBackgroundSync();
			}
		}, STARTUP_PULL_DELAY_MS);
	}

	private scheduleBackgroundSync() {
		this.clearBackgroundSyncInterval();

		if (!this.backgroundSyncEnabled() || !navigator.onLine || (Platform.isMobileApp && document.visibilityState === 'hidden')) return;
		const constrained = (navigator as Navigator & { connection?: { saveData?: boolean } }).connection?.saveData;
		const failed = this.syncEngine?.stats.status === 'Failed';
		const delay = cloudCheckDelay(this.settings.syncInterval, this.idlePolls, !!constrained, document.visibilityState === 'hidden', failed, Date.now() - this.lastActivityAt <= ACTIVE_WINDOW_MS);
		this.backgroundSyncIntervalId = window.setTimeout(async () => {
			this.backgroundSyncIntervalId = null;
			await this.backgroundSync();
			if (!this.backgroundSyncIntervalId) this.scheduleBackgroundSync();
		}, delay);
	}

	private refreshAutomaticSyncTimers(runStartupPull = false) {
		if (!this.statusBarItem) return;

		this.clearAutomaticSyncTimers();
		if (runStartupPull) {
			this.scheduleStartupPullSync();
		} else {
			this.scheduleBackgroundSync();
		}
	}

	private clearAutomaticSyncTimers() {
		this.clearStartupPullTimeout();
		this.clearBackgroundSyncInterval();
		if (this.localSyncTimeoutId !== null) window.clearTimeout(this.localSyncTimeoutId);
		this.localSyncTimeoutId = null;
	}

	private clearStartupPullTimeout() {
		if (this.startupPullTimeoutId !== null) {
			window.clearTimeout(this.startupPullTimeoutId);
			this.startupPullTimeoutId = null;
		}
	}

	private clearBackgroundSyncInterval() {
		if (this.backgroundSyncIntervalId !== null) {
			window.clearTimeout(this.backgroundSyncIntervalId);
			this.backgroundSyncIntervalId = null;
		}
	}

	private refreshStatusViews() {
		this.settingTab?.refreshVaultSection();
		const leaves = this.app.workspace.getLeavesOfType(VIEW_TYPE_SYNC_STATUS);
		for (const leaf of leaves) {
			const view = leaf.view as SyncStatusView;
			if (typeof view.render === 'function') view.render();
		}
		for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE_CONFLICTS)) {
			(leaf.view as ConflictView).updateStats?.(this.syncEngine?.stats || {});
		}
	}

	async startLogin() {
		if (!this.settings.clientId || !this.settings.clientSecret) {
			new Notice('Add your Google client ID and secret before opening the login page.');
			return;
		}

		const verifier = await OAuthManager.generateCodeVerifier();
		const authState = await OAuthManager.generateCodeVerifier();
		this.settings.codeVerifier = verifier;
		this.settings.authState = authState;
		await this.saveSettings();

		const challenge = await OAuthManager.generateCodeChallenge(verifier);
		const url = await OAuthManager.getAuthUrl(this.settings.clientId, challenge, authState);
		
		const opened = window.open(url, '_blank');
		if (!opened) {
			showSelectableText(this.app, 'Google sign-in', 'If the login page did not open, copy this link into your browser.', url, 5);
		}
	}

	async finalizeLogin(input: string) {
		try {
			const params = this.extractOAuthParams(input);
			const oauthError = params.get('error');
			if (oauthError) {
				throw new Error(params.get('error_description') || oauthError);
			}

			let code = params.get('code') || input.trim();
			const returnedState = params.get('state');
			if (returnedState && this.settings.authState && returnedState !== this.settings.authState) {
				throw new Error('Authorization response did not match this login attempt. Please start login again.');
			}
			code = decodeURIComponent(code);
			
			const tokens = await OAuthManager.exchangeCodeForToken(
				code, 
				this.settings.codeVerifier, 
				this.settings.clientId, 
				this.settings.clientSecret
			);
			
			this.applyTokenResponse(tokens);
			this.settings.codeVerifier = '';
			this.settings.authState = '';
			
			const client = new GoogleDriveClient(tokens.access_token);
			const userInfo = await client.getUserInfo();
			this.settings.userEmail = userInfo.email;

			await this.saveSettings();
			new Notice(`Successfully logged in as ${userInfo.email}!`);
		} catch (error) {
			console.error('Login failed', error);
			new Notice('Login failed: ' + (error instanceof Error ? error.message : String(error)));
		}
	}

	private extractOAuthParams(input: string): URLSearchParams {
		const trimmed = input.trim();

		try {
			const url = new URL(trimmed);
			const params = new URLSearchParams(url.search);

			if (url.hash) {
				const hashParams = new URLSearchParams(url.hash.slice(1));
				hashParams.forEach((value, key) => params.set(key, value));
			}

			return params;
		} catch (e) {
			const normalized = trimmed.startsWith('?') || trimmed.startsWith('#')
				? trimmed.slice(1)
				: trimmed;

			if (normalized.includes('=')) {
				return new URLSearchParams(normalized);
			}

			return new URLSearchParams({ code: normalized });
		}
	}
}

class GoogleDriveSyncSettingTab extends PluginSettingTab {
	plugin: GoogleDriveSyncPlugin;
	authCode: string = '';
	private showCredentials = false;
	private vaultSection?: HTMLElement;
	private vaultSignature = '';

	constructor(app: App, plugin: GoogleDriveSyncPlugin) {
		super(app, plugin);
		this.plugin = plugin;
	}

	hide(): void {
		this.vaultSection = undefined;
		this.vaultSignature = '';
	}

	refreshVaultSection(): void {
		const section = this.vaultSection;
		if (!section) return;
		const settings = this.plugin.settings;
		const root = this.plugin.stateManager.get(ROOT);
		const linked = !!settings.folderId && !!root?.driveId && !root.pendingCreate;
		const name = linked ? root?.remoteName || settings.folderName
			: settings.vaultMode === 'new' ? this.app.vault.getName() : settings.folderName;
		const state = { selected: !!settings.folderId, linked, name, syncing: this.plugin.isSyncing && (!linked || !settings.initialPullComplete),
			failed: !this.plugin.isSyncing && this.plugin.syncEngine?.stats.status === 'Failed',
			driveId: linked ? root?.driveId : undefined, encrypted: !!settings.encryption, locked: this.plugin.encryptionLocked() };
		const signature = JSON.stringify(state);
		if (signature === this.vaultSignature) return;
		this.vaultSignature = signature;
		const choose = async (mode: 'new' | 'existing', encrypted = false) => {
			if (!(await this.plugin.ensureValidSession(true))) { this.display(); return; }
			new FolderSuggestModal(this.app, this.plugin.client, async folder => {
				await this.plugin.selectVault(folder, mode, encrypted);
				this.display();
			}, mode).open();
		};
		renderVaultSettings(section, state, choose, id => window.open('https://drive.google.com/open?id=' + encodeURIComponent(id)));
		if (state.encrypted || state.locked) {
			new Setting(section).setName(state.locked ? 'Encrypted vault locked' : 'Content encryption enabled')
				.setDesc(state.locked ? 'Unlock once per Obsidian session to sync. Local notes remain readable.' : 'Drive only receives encrypted contents. File and folder names remain visible.')
				.addButton(button => button.setButtonText(state.locked ? 'Unlock' : 'Lock sync').onClick(async () => {
					try { if (state.locked) await this.plugin.unlockVault(); else this.plugin.lockVault(); this.display(); }
					catch (error) { new Notice(error instanceof Error ? error.message : String(error)); }
				}));
		} else if (!state.selected) {
			new Setting(section).setName('Start a new encrypted vault')
				.setDesc('Optional. Encrypt file contents before uploading to a separate new Drive folder. Existing vaults will not be converted in place.')
				.addButton(button => button.setButtonText('Create encrypted vault').onClick(() => { void choose('new', true); }));
		}
	}

	display(): void {
		this.vaultSection = undefined;
		this.vaultSignature = '';
		const {containerEl} = this;
		containerEl.empty();
		const header = containerEl.createDiv({ cls: 'tether-settings-header' });
		header.createEl('h2', {text: 'Tether', cls: 'tether-settings-title'});
		header.createEl('p', {text: 'Created by Llewellyn Paintsil', cls: 'tether-author-credit'});

		// STEP 1: CREDENTIALS
		const step1 = containerEl.createEl('div', { cls: 'gdrive-setup-step' });
		step1.createEl('h3', { text: 'Google Cloud credentials' });
		
		const hasKeys = this.plugin.settings.clientId && this.plugin.settings.clientSecret;
		
		if (hasKeys) {
			new Setting(step1)
				.setName('Credentials configured')
				.setDesc('Your Client ID and Secret are configured.')
				.addButton(btn => btn
					.setButtonText('Edit Keys')
					.onClick(() => {
						this.plugin.settings.clientId = '';
						this.plugin.settings.clientSecret = '';
						this.showCredentials = false;
						this.display();
					}));
			new Setting(step1)
				.setName('Another vault setup')
				.setDesc('Show your saved Client ID and Secret to paste into Tether on another vault or device.')
				.addButton(btn => btn
					.setButtonText(this.showCredentials ? 'Hide credentials' : 'Show credentials')
					.onClick(() => {
						this.showCredentials = !this.showCredentials;
						this.display();
					}));
			if (this.showCredentials) {
				new Setting(step1)
					.setName('Client ID')
					.addText(text => text
						.setValue(this.plugin.settings.clientId)
						.setDisabled(true));
				new Setting(step1)
					.setName('Client Secret')
					.addText(text => text
						.setValue(this.plugin.settings.clientSecret)
						.setDisabled(true));
				new Setting(step1)
					.setName('Use credentials on another device')
					.addButton(btn => btn
						.setButtonText('Select credentials')
						.onClick(() => showSelectableText(this.app, 'Google credentials',
							'Copy these values only to your own devices.',
							`Client ID: ${this.plugin.settings.clientId}\nClient Secret: ${this.plugin.settings.clientSecret}`, 4)));
			}
		} else {
			new Setting(step1)
				.setName('Setup Guide')
				.setDesc('First, follow this guide to get your keys.')
				.addButton(button => button
					.setButtonText('Open Guide')
					.onClick(() => new SetupGuideModal(this.app).open()));

			new Setting(step1)
				.setName('Client ID')
				.addText(text => text
					.setPlaceholder('Enter Client ID')
					.setValue(this.plugin.settings.clientId)
					.onChange(async (value) => {
						this.plugin.settings.clientId = value;
						await this.plugin.saveSettings();
					}));

			new Setting(step1)
				.setName('Client Secret')
				.addText(text => text
					.setPlaceholder('Enter Client Secret')
					.setValue(this.plugin.settings.clientSecret)
					.onChange(async (value) => {
						this.plugin.settings.clientSecret = value;
						await this.plugin.saveSettings();
					}));
			
			new Setting(step1)
				.addButton(btn => btn
					.setButtonText('Continue')
					.setCta()
					.onClick(() => this.display()));
			return; // Stop here until keys are set
		}

		// STEP 2: AUTHENTICATION
		const step2 = containerEl.createEl('div', { cls: 'gdrive-setup-step' });
		step2.createEl('h3', { text: 'Google account' });

		const isLoggedIn = !!this.plugin.settings.accessToken;

		if (isLoggedIn) {
			new Setting(step2)
				.setName('Signed in')
				.setDesc(`Account: ${this.plugin.settings.userEmail}`)
				.addButton(btn => btn
					.setButtonText('Log Out')
					.onClick(async () => {
						this.plugin.settings.accessToken = '';
						this.plugin.settings.accessTokenExpiresAt = 0;
						this.plugin.settings.refreshToken = '';
						this.plugin.settings.codeVerifier = '';
						this.plugin.settings.authState = '';
						this.plugin.settings.userEmail = '';
						await this.plugin.saveSettings();
						this.display();
					}));
		} else {
			new Setting(step2)
				.setName('Authorize Plugin')
				.setDesc('Click to open Google login in your browser.')
				.addButton(btn => btn
					.setButtonText('Open Login Page')
					.setCta()
					.onClick(() => this.plugin.startLogin()));

			new Setting(step2)
				.setName('Authorization URL')
				.setDesc('After logging in, copy the full redirected URL from your browser and paste it here.')
				.addText(text => text
					.setPlaceholder('Paste full URL here...')
					.onChange(value => this.authCode = value))
				.addButton(btn => btn
					.setButtonText('Verify Login')
					.onClick(async () => {
						if (!this.authCode) {
							new Notice('Please paste the redirected URL first.');
							return;
						}
						await this.plugin.finalizeLogin(this.authCode);
						this.display();
					}));
			return; // Stop here until logged in
		}

		this.vaultSection = containerEl.createDiv({ cls: 'gdrive-setup-step' });
		const hasFolder = !!this.plugin.settings.folderId;
		this.refreshVaultSection();
		if (!hasFolder) return;
		const step4 = containerEl.createDiv({ cls: 'gdrive-setup-step' });
		step4.createEl('h3', { text: 'Synchronisation' });
		new Setting(step4).setName('Automatic sync')
			.setDesc('Sync changes as you work and check Drive when Obsidian opens.')
			.addToggle(toggle => toggle.setValue(!this.plugin.settings.syncPaused && this.plugin.settings.syncInterval > 0)
				.onChange(async on => {
					if (on) {
						if (this.plugin.settings.syncInterval <= 0) this.plugin.settings.syncInterval = DEFAULT_CLOUD_CHECK_MINUTES;
						this.plugin.settings.syncOnStartup = true;
						await this.plugin.resumeAutomaticSync();
					} else await this.plugin.stopAutomaticSync();
					this.display();
				}));
		new Setting(step4).setName('Maximum time between cloud checks')
			.setDesc('Tether checks sooner when you make changes. Shorter waits can use more battery and data. Tether slows checks on constrained networks or repeated errors.')
			.addDropdown(dropdown => {
				const choices = { [String(5 / 60)]: '5 seconds', '0.25': '15 seconds (recommended)', '0.5': '30 seconds', '1': '1 minute', '5': '5 minutes', '15': '15 minutes' };
				const value = String(this.plugin.settings.syncInterval > 0 ? this.plugin.settings.syncInterval : DEFAULT_CLOUD_CHECK_MINUTES);
				dropdown.addOptions(choices);
				if (!(value in choices)) dropdown.addOption(value, value + ' minutes');
				dropdown.setValue(value).onChange(async value => { this.plugin.settings.syncInterval = Number(value); await this.plugin.saveSettings(); });
			});
		new Setting(step4).setName('Sync now').setDesc('Check both this device and Google Drive.')
			.addButton(b => b.setButtonText('Sync now').setCta().onClick(() => this.plugin.manualSync()));
		new Setting(step4).setName('Conflicts').setDesc('Compare different versions and choose what to keep.')
			.addButton(b => b.setButtonText('Review conflicts').onClick(() => this.plugin.activateConflictView()));
		if (hasFolder) {
			const account = containerEl.createEl('details', { cls: 'tether-account-details' });
			account.createEl('summary', { text: 'Google account and connection settings' });
			account.appendChild(step1);
			account.appendChild(step2);
		}
	}
}
