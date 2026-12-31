import { App, Plugin, PluginSettingTab, Setting, Notice, addIcon, WorkspaceLeaf, TAbstractFile, TFile, Modal, Platform } from 'obsidian';
import { StateManager, ROOT } from './sync/state';
import { GoogleDriveClient, DriveFile, GoogleDriveApiError, isSessionExpiredError, type HistoryReadOptions } from './sync/gdrive';
import { SyncEngine, SyncMode, SyncStoppedError } from './sync/engine';
import type { HistorySnapshot } from './sync/engine';
import type { DriveRevision } from './sync/gdrive';
import { VersionHistoryModal } from './ui/history-modal';
import { showSelectableText } from './ui/selectable-text';
import { FolderSuggestModal } from './ui/folder-modal';
import { requestOtherPluginDataConsent } from './ui/plugin-data-consent';
import { SetupGuideModal } from './ui/setup-guide';
import { VaultCipher, encryptionConfig, ENCRYPTED_PROTOCOL, sameEncryption, type EncryptionConfig } from './sync/encryption';
import { requestVaultPassphrase } from './ui/encryption-modal';
import { rememberDeviceKey, restoreDeviceKey, forgetDeviceKey } from './sync/device-key';
import { conversionPlan, convertDriveVault, retainedEncryptionConfig, type ConversionDirection, type ConversionProgress } from './sync/conversion';
import { renderVaultSettings } from './ui/vault-settings';
import { renderConversionProgress } from './ui/conversion-progress';
import { OAuthManager, OAuthTokenResponse } from './auth/oauth';
import { checkLoginTokens, importCredentials, parseLoginResponse, validateCredentials } from './auth/setup';
import { SyncStatusView, ConflictView, VIEW_TYPE_SYNC_STATUS, VIEW_TYPE_CONFLICTS } from './ui/sync-view';
import type { Review, ReviewChoice } from './ui/conflict-view';
import { ConflictFileView, VIEW_TYPE_CONFLICT_FILE } from './ui/conflict-file-view';
import { HandwritingLayoutSupport } from './sync/handwriting-layout';

import { fileWorkerPolicy, cloudCheckDelay, LOCAL_CHANGE_DEBOUNCE_MS, DEFAULT_CLOUD_CHECK_MINUTES, POLL_POLICY_VERSION, ACTIVE_WINDOW_MS } from './sync/scheduling';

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
	authStartedAt: number;
	userEmail: string;
	folderId: string;
	folderName: string;
	vaultRootId: string;
	vaultMode: 'legacy' | 'new' | 'existing';
	encryption?: EncryptionConfig;
	conversionPending?: boolean;
	conversionAutoResume?: boolean;
	conversionResume?: { rootId: string; direction: ConversionDirection; config: EncryptionConfig };
	historyManualPreview?: boolean;
	syncInterval: number;
	pollPolicyVersion: number;
	syncOnStartup: boolean;
	syncPaused: boolean;
	initialPullComplete: boolean;
	configurationRestorePending?: boolean;
	/** Device-local opt-in for third-party plugins with potentially sensitive settings. */
	syncOtherPluginData?: boolean;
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
	authStartedAt: 0,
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

function configurationRestoreSessions(): Set<string> {
	const key = Symbol.for('tether.configurationRestoreSessions');
	const registry = globalThis as unknown as Record<symbol, Set<string> | undefined>;
	return registry[key] ?? (registry[key] = new Set<string>());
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
	privacyBusy = false;
	privacyChecking = false;
	privacyProgress = '';
	privacyConversion?: ConversionProgress;
	privacyDirection?: ConversionDirection;
	privacyStatus = '';
	privacyPauseRequested = false;
	private loginBusy = false;
	private folderIdReservations = new Map<string, Promise<string>>();
	private verifyConfigurationAfterRestart = false;
	private restoreRestartNoticeShown = false;
	private otherPluginDataPrompted = false;

	async onload() {
		await this.loadSettings();
		// A plugin reload is not necessarily an Obsidian reload: its live
		// settings may still be the old defaults held in memory.
		const session = configurationRestoreSessions();
		const key = this.settings.vaultRootId || this.settings.folderId;
		this.verifyConfigurationAfterRestart = !!this.settings.configurationRestorePending &&
			this.settings.initialPullComplete && !session.has(key);
		if (this.settings.configurationRestorePending) session.add(key);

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
		await this.restoreTrustedDevice();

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
		this.registerDomEvent(window, 'online', () => {
			if (this.settings.conversionPending && this.settings.conversionAutoResume && !this.privacyBusy && !this.disposed) {
				void this.changeDriveEncryption(this.settings.encryption ? 'decrypt' : 'encrypt', true).catch(error => {
					new Notice('Drive conversion paused: ' + (error instanceof Error ? error.message : String(error)));
				});
			} else this.wakeSync();
		});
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
		this.addCommand({
			id: 'restore-drive-configuration', name: 'Restore vault settings from Drive',
			checkCallback: checking => {
				if (!this.settings.folderId || this.privacyBusy || this.isSyncing || this.settings.conversionPending) return false;
				if (!checking) void this.restoreDriveConfiguration();
				return true;
			}
		});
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
		this.registerObsidianProtocolHandler('tether-oauth', async params => {
			// The callback contains no vault name. Only the vault with the matching
			// pending state and PKCE verifier can complete it.
			const response = new URLSearchParams();
			for (const key of ['code', 'state', 'error']) {
				if (typeof params[key] === 'string') response.set(key, params[key]);
			}
			await this.finalizeLogin(response);
		});

		if (this.settings.conversionPending && this.settings.conversionAutoResume && this.settings.accessToken) {
			// Only a previously confirmed conversion on this device is resumed.
			this.registerInterval(window.setTimeout(() => {
				if (!this.disposed && !this.privacyBusy && this.settings.conversionPending && this.settings.conversionAutoResume)
					void this.changeDriveEncryption(this.settings.encryption ? 'decrypt' : 'encrypt', true).catch(error => {
						new Notice('Drive conversion paused: ' + (error instanceof Error ? error.message : String(error)));
					});
			}, STARTUP_PULL_DELAY_MS));
		} else if (shouldScheduleStartupPull) {
			this.scheduleStartupPullSync();
		} else {
			this.scheduleBackgroundSync();
		}

		// One choice for previously-linked devices that never decided. Do not
		// hold up ordinary note sync while a person reviews or dismisses it.
		this.app.workspace.onLayoutReady(() => { void this.offerOtherPluginDataDefault(); });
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
		this.syncEngine.protectConfiguration = !!this.settings.configurationRestorePending ||
			(this.settings.vaultMode === 'existing' && !this.settings.initialPullComplete);
		this.syncEngine.syncOtherPluginData = this.settings.syncOtherPluginData === true;
		this.syncEngine.encryption = this.settings.encryption;
		if (this.settings.conversionPending) this.syncEngine.updateStatus('Drive conversion paused', { detail: 'Resume conversion in Tether settings.' }, true);
		else if (this.encryptionLocked()) this.syncEngine.updateStatus('Encrypted sync needs password', undefined, true);
	}

	encryptionLocked() {
		return (!!this.settings.encryption || this.stateManager?.get(ROOT)?.protocol === ENCRYPTED_PROTOCOL) && !this.vaultCipher;
	}

	private async restoreTrustedDevice() {
		const config = this.settings.encryption, folder = this.settings.folderId;
		if (!config || !folder || this.vaultCipher || this.disposed) return;
		try {
			const cipher = await restoreDeviceKey(folder, config);
			if (cipher && !this.disposed && this.settings.folderId === folder && sameEncryption(config, this.settings.encryption)) this.vaultCipher = cipher;
		} catch {
			// Missing or invalid key only pauses cloud sync; local notes are usable.
		}
	}

	private async rememberTrustedDevice(cipher: VaultCipher) {
		try { await rememberDeviceKey(this.settings.folderId, cipher); }
		catch { new Notice('This device could not remember the encryption key. Sync works now, but you may need to enter the password again after reopening.', 10000); }
	}

	async unlockVault() {
		if (this.privacyBusy || this.settings.conversionPending || this.isSyncing || this.activeSync) throw new Error('Wait for the current sync or conversion to finish.');
		const config = this.settings.encryption;
		if (!config) throw new Error('Encryption settings are missing. Reconnect this encrypted vault on a fresh local vault.');
		const key = await VaultCipher.unlock(config, await requestVaultPassphrase(this.app, false));
		if (this.isSyncing || this.activeSync || this.settings.encryption !== config) throw new Error('Vault settings changed. Try again.');
		this.vaultCipher = key;
		await this.rememberTrustedDevice(key);
		this.initializeClient(); this.setupSyncEngine();
		this.syncEngine.updateStatus('Idle', undefined, true);
		this.refreshStatusViews(); this.wakeSync();
	}

	// Read Drive's actual privacy mode without trusting local settings from
	// another device. Never reset the index: conversion keeps stable file IDs.
	private async adoptPrivacyMode(root: DriveFile, cipher?: VaultCipher) {
		const pending = conversionPlan(root);
		const previousConfig = this.settings.encryption;
		const config = pending ? previousConfig : encryptionConfig(root.properties);
		if (!pending && root.properties?.tetherSync !== '2' && root.properties?.tetherSync !== ENCRYPTED_PROTOCOL) {
			throw new Error('Incompatible Drive vault encryption mode.');
		}
		this.settings.conversionPending = !!pending;
		this.privacyDirection = pending?.direction;
		const resume = this.settings.conversionResume;
		if (!pending || !resume || resume.rootId !== root.id || resume.direction !== pending.direction || !sameEncryption(resume.config, pending.config)) {
			this.settings.conversionAutoResume = false;
			this.settings.conversionResume = undefined;
		}
		if (!pending) {
			this.settings.encryption = config;
			this.vaultCipher = config && sameEncryption(config, cipher?.config) ? cipher
				: config && sameEncryption(config, this.vaultCipher?.config) ? this.vaultCipher : undefined;
			if (previousConfig && !sameEncryption(previousConfig, config)) {
				try { await forgetDeviceKey(this.settings.folderId, previousConfig); } catch {}
			}
			if (config && !this.vaultCipher) await this.restoreTrustedDevice();
			if (this.vaultCipher) await this.rememberTrustedDevice(this.vaultCipher);
			const entry = this.stateManager.get(ROOT);
			if (entry) {
				this.stateManager.set(ROOT, { ...entry, protocol: root.properties!.tetherSync });
				await this.stateManager.save();
			}
		}
		await this.saveData(this.settings);
		this.initializeClient();
		this.setupSyncEngine();
		if (pending) this.syncEngine?.updateStatus('Drive conversion paused', { detail: 'Resume conversion in Tether settings.' }, true);
		this.refreshStatusViews();
	}

	async checkDriveEncryption() {
		if (this.privacyBusy) throw new Error('Wait for the current encryption operation to finish.');
		const rootId = this.stateManager.get(ROOT)?.driveId;
		this.privacyBusy = true;
		this.privacyChecking = true;
		this.privacyStatus = 'Checking Google Drive…';
		this.clearAutomaticSyncTimers();
		this.refreshStatusViews();
		try {
			while (this.activeSync) await this.activeSync;
			if (this.disposed || !rootId || !await this.ensureValidSession(true)) throw new Error('Connect to your Drive vault first.');
			const root = await this.client.getRawFile(rootId);
			if (root.trashed || root.mimeType !== 'application/vnd.google-apps.folder' || rootId !== this.stateManager.get(ROOT)?.driveId) throw new Error('Drive vault is unavailable.');
			await this.adoptPrivacyMode(root);
			const pending = conversionPlan(root);
			this.privacyStatus = pending ? 'Verified: conversion is unfinished in Drive.' : root.properties?.tetherSync === ENCRYPTED_PROTOCOL
				? 'Drive reports encrypted mode.' : 'Drive reports readable mode.';
			new Notice(this.privacyStatus);
		} catch (error) {
			this.privacyStatus = 'Could not check Drive. ' + (error instanceof Error ? error.message : String(error));
			throw error;
		} finally {
			this.privacyChecking = false;
			this.privacyBusy = false;
			this.refreshStatusViews();
			this.wakeSync();
		}
	}

	async pauseDriveConversion() {
		if (!this.privacyBusy || this.privacyChecking || !this.privacyConversion) return;
		this.privacyPauseRequested = true;
		this.settings.conversionAutoResume = false;
		this.refreshStatusViews();
		try { await this.saveData(this.settings); }
		catch { new Notice('Could not save the pause yet. Leave Obsidian open until conversion stops.'); }
	}

	async changeDriveEncryption(direction: ConversionDirection, automatic = false) {
		if (this.privacyBusy) throw new Error('Drive conversion is already running.');
		const entry = this.stateManager.get(ROOT), rootId = entry?.driveId;
		if (!rootId || entry?.pendingCreate || !this.settings.initialPullComplete) throw new Error('Finish connecting and syncing your vault first.');
		this.privacyBusy = true;
		this.privacyPauseRequested = false;
		this.privacyDirection = direction;
		this.privacyStatus = '';
		this.clearAutomaticSyncTimers();
		this.refreshStatusViews();
		const check = () => {
			if (this.privacyPauseRequested || this.disposed || this.stateManager.get(ROOT)?.driveId !== rootId || !this.settings.accessToken) throw new Error('Conversion paused. Resume to finish the remaining files.');
		};
		let marked = false;
		try {
			while (this.activeSync) await this.activeSync;
			check();
			if (!await this.ensureValidSession(true)) throw new Error('Sign in to Google Drive first.');
			const root = await this.client.getRawFile(rootId);
			if (root.trashed || root.mimeType !== 'application/vnd.google-apps.folder' || !root.parents?.includes(this.settings.folderId === 'root' ? (await this.client.getRawFile('root')).id : this.settings.folderId)) throw new Error('The linked Drive folder changed.');
			const pending = conversionPlan(root);
			marked = !!pending;
			if (automatic) {
				const resume = this.settings.conversionResume;
				if (!pending || !resume || resume.rootId !== rootId || resume.direction !== pending.direction || !sameEncryption(resume.config, pending.config)) {
					// A completed, not-yet-started or different operation must never be started automatically.
					await this.adoptPrivacyMode(root);
					if (pending) new Notice('Drive conversion changed. Review it in Tether settings and choose Resume.');
					return;
				}
			}
			if (!pending && root.properties?.tetherSync !== (direction === 'encrypt' ? '2' : ENCRYPTED_PROTOCOL)) {
				await this.adoptPrivacyMode(root);
				new Notice('Drive encryption mode changed on another device. Review the updated settings.');
				return;
			}
			const actual = pending?.direction ?? direction;
			this.privacyDirection = actual;
			if (!pending && (this.stateManager.pending.size || this.syncEngine.stats.conflicts.length || this.syncEngine.stats.failed)) throw new Error('Sync all pending changes and resolve conflicts before converting.');
			const explanation = actual === 'encrypt'
				? 'Lock will encrypt every current file in this Drive vault. Earlier unencrypted Drive versions and backups are NOT encrypted. Your local notes stay readable.'
				: 'Unlock will decrypt every current file in this Drive vault and upload readable copies to Google. Google will be able to read them, even if you lock again later.';
			const confirmed = automatic || await new Promise<boolean>(resolve => {
				const modal = new Modal(this.app);
				modal.contentEl.createEl('h3', { text: pending ? 'Resume Drive conversion' : actual === 'encrypt' ? 'Lock Drive vault' : 'Unlock Drive vault' });
				modal.contentEl.createEl('p', { text: explanation });
				modal.contentEl.createEl('p', { text: 'Back up your vault and close Obsidian on every other connected device before continuing. This can take a long time. Do not edit the Drive folder during conversion. Previous file versions are preserved.' });
				new Setting(modal.contentEl)
					.addButton(b => b.setButtonText('Cancel').onClick(() => modal.close()))
					.addButton(b => b.setButtonText(pending ? 'Resume' : actual === 'encrypt' ? 'Encrypt Drive files' : 'Decrypt Drive files').setWarning().onClick(() => { resolve(true); modal.close(); }));
				modal.onClose = () => resolve(false);
				modal.open();
			});
			if (!confirmed) return;
			const config = pending?.config ?? retainedEncryptionConfig(root);
			let cipher: VaultCipher | undefined;
			if (pending && config) {
				if (sameEncryption(config, this.vaultCipher?.config)) cipher = this.vaultCipher;
				else try { cipher = await restoreDeviceKey(this.settings.folderId, config); } catch {}
			}
			if (!cipher) {
				if (automatic) {
					this.settings.conversionAutoResume = false;
					await this.saveData(this.settings);
					new Notice('Resume conversion in Tether settings and enter the original password.');
					return;
				}
				const passphrase = await requestVaultPassphrase(this.app, !config, actual);
				cipher = config ? await VaultCipher.unlock(config, passphrase) : await VaultCipher.create(passphrase);
			}
			check();
			await this.rememberTrustedDevice(cipher);
			check();
			// Persist a local pause before modifying Drive. The remote marker is
			// authoritative when the app is reopened or the request times out.
			this.settings.conversionPending = true;
			this.settings.conversionAutoResume = true;
			this.settings.conversionResume = { rootId, direction: actual, config: cipher.config };
			await this.saveData(this.settings);
			marked = true;
			let lastRender = 0;
			const workers = () => fileWorkerPolicy(Platform.isMobileApp,
				(navigator as Navigator & { connection?: { saveData?: boolean } }).connection, this.client.recentRateLimit).limit;
			const result = await convertDriveVault(this.client, rootId, actual, cipher, (done, total, file, progress) => {
				this.privacyConversion = progress;
				this.privacyProgress = progress.phase === 'inventory' ? 'Checking Drive files…'
					: progress.phase === 'verify' ? 'Verifying converted files…' : `${done} of ${total} files converted`;
				if (Date.now() - lastRender < 250 && done !== total) return;
				lastRender = Date.now();
				this.syncEngine.updateStatus(actual === 'encrypt' ? 'Encrypting Drive vault' : 'Decrypting Drive vault',
					{ processed: done, totalFiles: total, detail: this.privacyProgress, currentFile: file || '', workerLimit: progress.workers,
						activeFiles: progress.active.map(item => ({ path: item.name, transfer: item.total === undefined ? undefined : {
							direction: 'upload', path: item.name, transferred: item.transferred || 0, total: item.total } })) }, true);
				this.refreshStatusViews();
			}, check, workers);

			check();
			await this.adoptPrivacyMode(result, actual === 'encrypt' ? cipher : undefined);
			this.privacyStatus = actual === 'encrypt' ? 'Verified: current Drive files are encrypted.' : 'Verified: current Drive files are readable.';
			this.syncEngine.updateStatus('Idle', { currentFile: '', detail: '', processed: 0, totalFiles: 0, activeFiles: [], failed: 0, errors: [] }, true);
			marked = false;
			new Notice(actual === 'encrypt' ? 'Drive vault locked. Current Drive files are encrypted.' : 'Drive vault unlocked. Current Drive files are readable in Google Drive.', 10000);
		} catch (error) {
			if (marked) {
				this.settings.conversionPending = true;
				const temporary = !navigator.onLine || error instanceof GoogleDriveApiError && (error.status === 429 || error.status >= 500)
					|| error instanceof Error && error.name === 'RequestTimeoutError';
				if (this.privacyPauseRequested || (!this.disposed && !temporary)) this.settings.conversionAutoResume = false;
				await this.saveData(this.settings);
				this.privacyStatus = this.privacyPauseRequested ? 'Paused. Completed files are saved in Drive.' : 'Conversion paused. Resume from the remaining files.';
				this.syncEngine?.updateStatus('Drive conversion paused', { detail: 'Resume conversion or check Drive encryption in settings.', activeFiles: [], currentFile: '' }, true);
			}
			if (!this.privacyPauseRequested) throw error;
		} finally {
			this.privacyBusy = false;
			this.privacyProgress = '';
			this.privacyConversion = undefined;
			this.privacyPauseRequested = false;
			this.refreshStatusViews();
			this.wakeSync();
		}
	}

	async saveSettings(confirmedPluginData?: boolean) {
		const hadStartupPullPending = this.startupPullTimeoutId !== null;
		const old = await this.loadData();
		const folderChanged = !!this.settings.folderId && (this.settings.folderId !== old?.folderId ||
			this.settings.vaultRootId !== (old?.vaultRootId || '') || this.settings.vaultMode !== (old?.vaultMode || 'legacy') ||
			JSON.stringify(this.settings.encryption) !== JSON.stringify(old?.encryption));
		if (folderChanged) {
			if (this.settings.folderId !== old?.folderId || this.settings.vaultRootId !== (old?.vaultRootId || '')) {
				this.settings.historyManualPreview = false;
				this.settings.syncOtherPluginData = confirmedPluginData === true;
			}
			this.settings.initialPullComplete = false;
			this.settings.configurationRestorePending = this.settings.vaultMode === 'existing';
			this.verifyConfigurationAfterRestart = false;
			this.restoreRestartNoticeShown = false;
			if (this.settings.configurationRestorePending)
				configurationRestoreSessions().add(this.settings.vaultRootId || this.settings.folderId);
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
		// Only the explicit folder-confirmation path supplies this value. An upgrade,
		// unrelated save, or background sync must not opt an existing vault in.
		if (confirmedPluginData !== undefined) this.settings.syncOtherPluginData = confirmedPluginData;
		await this.saveData(this.settings);

		if (this.settings.accessToken) {
			this.initializeClient();
			this.setupSyncEngine();
		}

		const shouldKeepStartupPullPending = hadStartupPullPending &&
			(this.settings.syncOnStartup || this.settings.lastPluginVersion !== this.manifest.version);
		this.refreshAutomaticSyncTimers(shouldKeepStartupPullPending);
	}

	async selectVault(folder: DriveFile, mode: 'new' | 'existing', encryptedNew = false, confirmedPluginData = false) {
		if (this.privacyBusy || this.settings.conversionPending || this.isSyncing) throw new Error('Wait for the current sync or conversion to finish.');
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
		try { await this.saveSettings(confirmedPluginData); } catch (error) { this.settings = previousSettings; this.vaultCipher = previousCipher; this.initializeClient(); this.setupSyncEngine(); throw error; }
		if (cipher) await this.rememberTrustedDevice(cipher);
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
		this.settings.authStartedAt = 0;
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

	// Existing connections with no saved choice can review the new default.
	// A dismissed prompt does not change the setting and does not block sync.
	private async offerOtherPluginDataDefault(request = () => requestOtherPluginDataConsent(this.app)) {
		if (this.otherPluginDataPrompted || this.disposed || !this.settings.folderId ||
			!this.settings.accessToken || this.settings.syncOtherPluginData !== undefined ||
			this.settings.conversionPending || this.privacyBusy) return;
		this.otherPluginDataPrompted = true;
		const folder = this.settings.folderId, root = this.settings.vaultRootId, account = this.settings.userEmail;
		const stillApplicable = () => !this.disposed && this.settings.folderId === folder &&
			this.settings.vaultRootId === root && this.settings.userEmail === account &&
			!!this.settings.accessToken && this.settings.syncOtherPluginData === undefined;
		try {
			const choice = await request();
			if (choice === undefined || !stillApplicable()) return;
			// Normal sync continues while this prompt is being read. Apply a
			// choice between passes, not by changing an active engine.
			if (this.activeSync) await this.activeSync;
			if (!stillApplicable()) return;
			await this.setOtherPluginDataSync(choice);
		} catch (error) {
			new Notice('Plugin settings choice not saved. You can change it in Tether settings: ' +
				(error instanceof Error ? error.message : String(error)));
		}
	}

	// Keep this preference on the specific linked vault/device, never Drive.
	// On activation, persist a restore guard before exposing additional files
	// to the engine, so a previously skipped cloud copy wins over local defaults.
	async setOtherPluginDataSync(enabled: boolean) {
		if (this.isSyncing || this.activeSync || this.privacyBusy || this.settings.conversionPending)
			throw new Error('Wait for sync or conversion to finish.');
		if (enabled === this.settings.syncOtherPluginData) return;
		const previous = { ...this.settings };
		this.clearAutomaticSyncTimers();
		this.isSyncing = true;
		try {
			this.settings.syncOtherPluginData = enabled;
			if (enabled) {
				this.settings.configurationRestorePending = true;
				this.verifyConfigurationAfterRestart = false;
				this.restoreRestartNoticeShown = false;
			}
			await this.saveData(this.settings);
			if (enabled) configurationRestoreSessions().add(this.settings.vaultRootId || this.settings.folderId);
			this.setupSyncEngine();
			if (enabled) this.syncEngine?.resetConfigurationInventory();
		} catch (error) {
			this.settings = previous;
			this.setupSyncEngine();
			throw error;
		} finally {
			this.isSyncing = false;
			this.scheduleBackgroundSync();
		}
		if (enabled) await this.runSync('sync', { silent: false });
		else new Notice('Other plugin settings are no longer synced on this device. Existing Drive copies remain.');
	}

	private async restoreDriveConfiguration() {
		if (this.isSyncing || this.activeSync || this.privacyBusy) return;
		// Do not reset the sync index or touch note history. This explicit
		// action also repairs devices that finished an older, unsafe restore.
		this.clearAutomaticSyncTimers();
		this.settings.configurationRestorePending = true;
		this.verifyConfigurationAfterRestart = false;
		this.restoreRestartNoticeShown = false;
		configurationRestoreSessions().add(this.settings.vaultRootId || this.settings.folderId);
		try {
			await this.saveData(this.settings);
			this.setupSyncEngine();
			this.syncEngine.resetConfigurationInventory();
			await this.runSync('sync', { silent: false });
		} catch (error) {
			new Notice('Could not restore vault settings: ' + (error instanceof Error ? error.message : String(error)));
		} finally {
			this.scheduleBackgroundSync();
		}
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
		if (this.privacyBusy || this.settings.conversionPending) {
			if (!options.silent) new Notice('Resume Drive conversion or check encryption in Tether settings.');
			return Promise.resolve(false);
		}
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
		if (this.privacyBusy || this.settings.conversionPending) { new Notice('Finish Drive conversion before opening history.'); return; }
		if (this.encryptionLocked()) { new Notice('Enter your encrypted vault password in Tether settings first.'); return; }
		if (this.disposed || !this.syncEngine || !await this.ensureValidSession(true)) {
			new Notice('Connect Tether and sync this vault first.');
			return;
		}
		const engine = this.syncEngine;
		const folder = this.settings.folderId, root = this.settings.vaultRootId, account = this.settings.userEmail;
		const check = () => {
			if (this.disposed || this.privacyBusy || this.settings.conversionPending || this.syncEngine !== engine || this.settings.folderId !== folder ||
				this.settings.vaultRootId !== root || this.settings.userEmail !== account || !this.settings.accessToken) {
				throw new Error('The connected vault changed. Close history and reopen it.');
			}
		};
		// A Drive vault may now be readable even though older revisions remain
		// encrypted. Resolve a historical key without changing the cloud mode
		// or attaching that key to the active plaintext sync client.
		let historicalKey: VaultCipher | undefined;
		const resolveHistoryCipher = async (snapshot: HistorySnapshot) => {
			check();
			const liveRoot = await engine.client.getRawFile(snapshot.rootId);
			check();
			if (liveRoot.trashed || liveRoot.id !== this.stateManager.get(ROOT)?.driveId || liveRoot.properties?.tetherSync !== '2')
				throw new Error('Drive vault changed. Refresh history and try again.');
			const config = retainedEncryptionConfig(liveRoot);
			if (!config) throw new Error('The original encryption key is unavailable for this historical version.');
			if (historicalKey && sameEncryption(config, historicalKey.config)) return historicalKey;
			historicalKey = undefined;
			try { historicalKey = await restoreDeviceKey(folder, config); } catch {}
			if (!historicalKey) {
				historicalKey = await VaultCipher.unlock(config, await requestVaultPassphrase(this.app, false, 'history'));
				check();
				await this.rememberTrustedDevice(historicalKey);
			}
			check();
			return historicalKey;
		};
		const historyOptions = (snapshot: HistorySnapshot, onProtection?: HistoryReadOptions['onProtection']): HistoryReadOptions => ({
			resolveCipher: () => resolveHistoryCipher(snapshot), onProtection
		});
		new VersionHistoryModal(this.app, path, {
			snapshot: async () => { check(); return engine.historySnapshot(path); },
			page: async (snapshot, token) => { check(); return engine.historyPage(snapshot, token); },
			current: async snapshot => { check(); return engine.historyCurrent(snapshot); },
			setAutoKeep: async enabled => {
				check();
				const previous = this.settings.historyManualPreview;
				this.settings.historyManualPreview = !enabled;
				try { await this.saveData(this.settings); } catch (error) { this.settings.historyManualPreview = previous; throw error; }
			},
			open: async (snapshot, revision, keep, onProtection) => { check(); return engine.openHistoryVersion(snapshot, revision, keep, historyOptions(snapshot, onProtection)); },
			restore: async (snapshot, revision, asCopy) => { check(); return this.applyHistoryVersion(snapshot, revision, asCopy, check, historyOptions(snapshot)); }
		}, this.settings.historyManualPreview !== true).open();
	}

	private async applyHistoryVersion(snapshot: HistorySnapshot, revision: DriveRevision, asCopy: boolean, check: () => void, history: HistoryReadOptions) {
		while (this.activeSync) await this.activeSync;
		check();
		let restored: string | undefined, failure: unknown;
		await this.runSync('sync', {
			revealStatus: false, showStartNotice: false,
			prepare: async () => {
				check();
				try { restored = await this.syncEngine.restoreHistoryVersion(snapshot, revision, asCopy, history); }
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
			this.syncEngine?.updateStatus('Encrypted sync needs password', undefined, true);
			if (!options.silent) new Notice('Enter your encrypted vault password in Tether settings.');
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
			if (this.settings.vaultMode === 'existing' && !this.settings.initialPullComplete &&
				!this.settings.configurationRestorePending) {
				this.settings.configurationRestorePending = true;
				this.verifyConfigurationAfterRestart = false;
				configurationRestoreSessions().add(this.settings.vaultRootId || this.settings.folderId);
				// Persist the guard before the first network reconciliation.
				await this.saveData(this.settings);
			}
			this.setupSyncEngine();
			const loadedConfiguration = this.verifyConfigurationAfterRestart &&
				await this.syncEngine.configurationMatchesState() ? this.syncEngine.configurationFingerprint() : undefined;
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
			if (syncCompleted && this.settings.configurationRestorePending) {
				if (loadedConfiguration === this.syncEngine.configurationFingerprint() && await this.syncEngine.configurationMatchesState()) {
					this.settings.configurationRestorePending = false;
					this.verifyConfigurationAfterRestart = false;
					configurationRestoreSessions().delete(this.settings.vaultRootId || this.settings.folderId);
					settingsChanged = true;
					this.syncEngine.requestLocalInventory();
				} else {
					this.verifyConfigurationAfterRestart = false;
					if (!this.restoreRestartNoticeShown) {
						this.restoreRestartNoticeShown = true;
						new Notice('Close and reopen Obsidian to use the restored vault settings. Tether is protecting Drive settings until then.', 10000);
					}
				}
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
		return !this.disposed && !this.privacyBusy && !this.settings.conversionPending && !this.encryptionLocked() && !this.settings.syncPaused && !!this.settings.accessToken && !!this.settings.folderId &&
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

		if (this.privacyBusy || this.settings.conversionPending || this.encryptionLocked() || this.settings.syncPaused || !this.settings.accessToken || !this.settings.folderId) return;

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

	async setGoogleCredentials(clientId: string, clientSecret: string) {
		if (this.settings.accessToken || this.isSyncing || this.loginBusy) {
			throw new Error('Log out and let any active sync finish before changing credentials.');
		}
		const credentials = validateCredentials(clientId, clientSecret);
		const previous = { ...this.settings };
		this.loginBusy = true;
		Object.assign(this.settings, credentials, {
			codeVerifier: '', authState: '', authStartedAt: 0, refreshToken: ''
		});
		try { await this.saveSettings(); }
		catch (error) { this.settings = previous; throw error; }
		finally { this.loginBusy = false; }
	}

	async startLogin() {
		if (this.loginBusy || this.settings.accessToken) return;
		this.loginBusy = true;
		try {
			validateCredentials(this.settings.clientId, this.settings.clientSecret);
			const verifier = await OAuthManager.generateCodeVerifier();
			const authState = await OAuthManager.generateCodeVerifier();
			const challenge = await OAuthManager.generateCodeChallenge(verifier);
			const url = await OAuthManager.getAuthUrl(this.settings.clientId, challenge, authState);
			this.settings.codeVerifier = verifier;
			this.settings.authState = authState;
			this.settings.authStartedAt = Date.now();
			await this.saveSettings();
			const opened = window.open(url, '_blank');
			if (!opened) {
				showSelectableText(this.app, 'Google sign-in', 'If the login page did not open, copy this link into your browser.', url, 5);
			}
		} catch (error) {
			new Notice(error instanceof Error ? error.message : 'Could not start Google sign-in.');
		} finally { this.loginBusy = false; }
	}

	async finalizeLogin(input: string | URLSearchParams): Promise<boolean> {
		if (this.loginBusy || this.settings.accessToken) return false;
		this.loginBusy = true;
		try {
			const code = parseLoginResponse(input, this.settings);
			const attempt = { ...this.settings };
			const tokens = await OAuthManager.exchangeCodeForToken(code, attempt.codeVerifier,
				attempt.clientId, attempt.clientSecret);
			// Do not persist a partial authorization or start sync until Drive works.
			checkLoginTokens(tokens);
			const candidate = new GoogleDriveClient(tokens.access_token);
			const [userInfo] = await Promise.all([candidate.getUserInfo(), candidate.getStartPageToken()]);
			if (!userInfo?.email) throw new Error('Google did not return an account email.');
			const linkedEntry = this.stateManager.get(ROOT);
			const linkedRoot = attempt.folderId && (attempt.vaultRootId || (!linkedEntry?.pendingCreate && linkedEntry?.driveId) || attempt.folderId);
			if (linkedRoot) {
				try {
					const folder = await candidate.getFile(linkedRoot);
					if (folder.trashed || folder.mimeType !== 'application/vnd.google-apps.folder') throw new Error();
				} catch {
					throw new Error('This account cannot access the linked Drive vault. Sign in with the account that owns it.');
				}
			}
			if (this.disposed || this.settings.authState !== attempt.authState ||
				this.settings.clientId !== attempt.clientId || this.settings.clientSecret !== attempt.clientSecret) {
				throw new Error('Google sign-in changed before it finished. Please try again.');
			}
			const previous = { ...this.settings };
			this.settings.refreshToken = '';
			this.applyTokenResponse(tokens);
			this.settings.codeVerifier = '';
			this.settings.authState = '';
			this.settings.authStartedAt = 0;
			this.settings.userEmail = userInfo.email;
			try { await this.saveSettings(); } catch (error) { this.settings = previous; throw error; }
			new Notice('Successfully logged in as ' + userInfo.email + '!');
			if (this.settingTab) {
				this.settingTab.authCode = '';
				this.settingTab.display();
			}
			return true;
		} catch (error) {
			// Never log OAuth codes, tokens or credentials in diagnostics.
			const message = error instanceof GoogleDriveApiError && error.hint
				? error.hint
				: error instanceof Error ? error.message : 'Please start sign-in again.';
			new Notice('Login failed: ' + message, 10000);
			return false;
		} finally { this.loginBusy = false; }
	}

}

class GoogleDriveSyncSettingTab extends PluginSettingTab {
	plugin: GoogleDriveSyncPlugin;
	authCode: string = '';
	private editingCredentials = false;
	private vaultSection?: HTMLElement;
	private vaultSignature = '';
	private conversionPanel?: HTMLElement;

	constructor(app: App, plugin: GoogleDriveSyncPlugin) {
		super(app, plugin);
		this.plugin = plugin;
	}

	hide(): void {
		this.vaultSection = undefined;
		this.conversionPanel = undefined;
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
			driveId: linked ? root?.driveId : undefined, encrypted: !!settings.encryption, locked: this.plugin.encryptionLocked(),
			converting: this.plugin.privacyBusy && !this.plugin.privacyChecking, checking: this.plugin.privacyChecking,
			conversionPending: !!settings.conversionPending, pausing: this.plugin.privacyPauseRequested,
			direction: this.plugin.privacyDirection, status: this.plugin.privacyStatus,
			hasProgress: !!this.plugin.privacyConversion };
		const signature = JSON.stringify(state);
		if (signature === this.vaultSignature) {
			if (this.conversionPanel) renderConversionProgress(this.conversionPanel, this.plugin.privacyConversion, state.pausing);
			return;
		}
		this.vaultSignature = signature;
		this.conversionPanel = undefined;
		const choose = async (mode: 'new' | 'existing', encrypted = false) => {
			if (!(await this.plugin.ensureValidSession(true))) { this.display(); return; }
			new FolderSuggestModal(this.app, this.plugin.client, async (folder, otherPluginData) => {
				await this.plugin.selectVault(folder, mode, encrypted, otherPluginData);
				this.display();
			}, mode, settings.folderId ? !!settings.syncOtherPluginData : true).open();
		};
		renderVaultSettings(section, state, choose, id => window.open('https://drive.google.com/open?id=' + encodeURIComponent(id)));
		if (state.linked) {
			const privacy = section.createDiv({ cls: 'tether-privacy-settings' });
			privacy.createEl('h3', { text: 'Drive encryption' });
			const statusText = state.checking ? 'Checking Google Drive…'
				: state.converting ? 'Converting' : state.conversionPending ? 'Conversion paused'
				: state.encrypted ? 'Encrypted' : 'Readable (not encrypted by Tether)';
			const row = new Setting(privacy).setName('Encryption status: ' + statusText)
				.setDesc(state.status || (state.converting || state.conversionPending ? 'Normal sync is paused.' : state.encrypted ? 'The linked Drive vault uses encryption. Check Drive to refresh its status.' : 'Check Drive to refresh the current encryption mode.'));
			if (!state.converting && !state.checking) row.addButton(button => button.setButtonText('Check Drive').onClick(async () => {
				try { await this.plugin.checkDriveEncryption(); }
				catch (error) { new Notice(error instanceof Error ? error.message : String(error)); }
				this.refreshVaultSection();
			}));
			if (state.converting || state.conversionPending) {
				const title = state.converting ? (state.direction === 'decrypt' ? 'Decrypting Drive vault' : 'Encrypting Drive vault') : 'Drive conversion paused';
				const conversion = new Setting(privacy).setName(title)
					.setDesc(state.pausing ? 'Finishing active work safely.' : 'Normal sync waits until conversion is complete.');
				if (state.converting && state.hasProgress && !state.pausing) conversion.addButton(button => button.setButtonText('Pause').onClick(() => this.plugin.pauseDriveConversion()));
				if (!state.converting && !state.checking) conversion.addButton(button => button.setButtonText('Resume').onClick(async () => {
					try { await this.plugin.changeDriveEncryption(state.direction || (state.encrypted ? 'decrypt' : 'encrypt')); }
					catch (error) { new Notice(error instanceof Error ? error.message : String(error), 10000); }
					this.display();
				}));
				if (state.converting && state.hasProgress) {
					this.conversionPanel = privacy.createDiv({ cls: 'tether-conversion-panel' });
					renderConversionProgress(this.conversionPanel, this.plugin.privacyConversion, state.pausing);
				}
			} else {
				const mode = new Setting(privacy).setName(state.encrypted ? 'Drive vault locked' : 'Drive vault unlocked')
					.setDesc(state.encrypted ? 'Current Drive files are encrypted. Unlocking rewrites them as readable files in Drive.' : 'Locking encrypts all current Drive file contents.');
				if (!state.checking) mode.addButton(button => button.setButtonText(state.encrypted ? 'Unlock vault' : 'Lock vault').onClick(async () => {
					try { await this.plugin.changeDriveEncryption(state.encrypted ? 'decrypt' : 'encrypt'); }
					catch (error) { new Notice(error instanceof Error ? error.message : String(error), 10000); }
					this.display();
				}));
				if (state.locked && !state.checking) new Setting(privacy).setName('Encrypted sync')
					.setDesc('Enter the password once to connect this device. Drive remains encrypted and Tether remembers the device key.')
					.addButton(button => button.setButtonText('Enter password').onClick(async () => {
						try { await this.plugin.unlockVault(); this.display(); }
						catch (error) { new Notice(error instanceof Error ? error.message : String(error)); }
					}));
			}
		} else if (state.encrypted || state.locked) {
			new Setting(section).setName('Encrypted sync needs password').setDesc('Enter the password to finish connecting your vault.').addButton(button => button.setButtonText('Enter password').onClick(async () => {
				try { await this.plugin.unlockVault(); this.display(); } catch (error) { new Notice(error instanceof Error ? error.message : String(error)); }
			}));
		} else if (!state.selected) {
			new Setting(section).setName('Start a new encrypted vault')
				.setDesc('Optional. Start with encryption enabled. To encrypt an existing linked vault, choose Lock vault.')
				.addButton(button => button.setButtonText('Create encrypted vault').onClick(() => { void choose('new', true); }));
		}
	}

	display(): void {
		this.vaultSection = undefined;
		this.conversionPanel = undefined;
		this.vaultSignature = '';
		const {containerEl} = this;
		containerEl.empty();
		const header = containerEl.createDiv({ cls: 'tether-settings-header' });
		header.createEl('h2', {text: 'Tether', cls: 'tether-settings-title'});
		header.createEl('p', {text: 'Created by Llewellyn Paintsil', cls: 'tether-author-credit'});

		// STEP 1: CREDENTIALS
		const step1 = containerEl.createEl('div', { cls: 'gdrive-setup-step' });
		step1.createEl('h3', { text: 'Google Cloud credentials' });
		
		const hasKeys = !!(this.plugin.settings.clientId && this.plugin.settings.clientSecret);
		if (hasKeys && !this.editingCredentials) {
			new Setting(step1)
				.setName('Credentials configured')
				.setDesc('Reuse the same Google Cloud credentials for your other vaults and devices.')
				.addButton(btn => btn
					.setButtonText('Edit Keys')
					.setDisabled(!!this.plugin.settings.accessToken)
					.onClick(() => { this.editingCredentials = true; this.display(); }));
			new Setting(step1)
				.setName('Another vault or device')
				.setDesc('Transfer your OAuth client credentials privately. Each device signs in separately.')
				.addButton(btn => btn.setButtonText('Copy credentials').onClick(() =>
					showSelectableText(this.app, 'Google credentials',
						'These credentials are private. Copy only to your own device, then use Paste credentials in Tether. No sign-in tokens are included.',
						'Client ID: ' + this.plugin.settings.clientId + '\nClient Secret: ' + this.plugin.settings.clientSecret, 3)));
		} else {
			let clientId = this.plugin.settings.clientId;
			let clientSecret = this.plugin.settings.clientSecret;
			const save = async () => {
				try {
					await this.plugin.setGoogleCredentials(clientId, clientSecret);
					this.editingCredentials = false;
					this.display();
				} catch (error) { new Notice(error instanceof Error ? error.message : 'Could not save credentials.'); }
			};
			const importText = async (value: string) => {
				try {
					const credentials = importCredentials(value);
					clientId = credentials.clientId;
					clientSecret = credentials.clientSecret;
					await this.plugin.setGoogleCredentials(clientId, clientSecret);
					this.editingCredentials = false;
					this.display();
					return true;
				} catch (error) {
					new Notice(error instanceof Error ? error.message : 'Could not import credentials.');
					return false;
				}
			};
			new Setting(step1).setName('First time setup')
				.setDesc('Create your private Google Cloud OAuth client once.')
				.addButton(button => button.setButtonText('Open Guide').onClick(() => new SetupGuideModal(this.app).open()));
			const upload = step1.createEl('input', { attr: { type: 'file', accept: '.json,application/json', 'aria-label': 'Google OAuth credentials JSON' } });
			upload.hidden = true;
			upload.addEventListener('change', async () => {
				const file = upload.files?.[0];
				upload.value = '';
				if (!file) return;
				if (file.size > 64 * 1024) { new Notice('Choose a Google OAuth credentials JSON file.'); return; }
				try { await importText(await file.text()); } catch { new Notice('Unable to read the credentials file.'); }
			});
			new Setting(step1).setName('Import Google credentials')
				.setDesc('Use the JSON downloaded from Google Cloud. Read only on this device.')
				.addButton(btn => btn.setButtonText('Import JSON').setCta().onClick(() => upload.click()));
			new Setting(step1).setName('Already set up on another device?')
				.setDesc('Copy the credentials from Tether on that device. No need to create a new Google Cloud project.')
				.addButton(btn => btn.setButtonText('Paste credentials').onClick(() => {
					const modal = new Modal(this.app);
					modal.titleEl.setText('Import your private credentials');
					modal.contentEl.createEl('p', { text: 'Paste the two lines copied from Tether, or the contents of your Google credentials JSON. No sign-in token is transferred.' });
					const field = modal.contentEl.createEl('textarea', { cls: 'tether-selectable-text', attr: { 'aria-label': 'Private credentials' } });
					field.rows = 4;
					new Setting(modal.contentEl).addButton(button => button.setButtonText('Import').setCta()
						.onClick(async () => { if (await importText(field.value)) modal.close(); }));
					modal.onClose = () => { field.value = ''; };
					modal.open();
				}));
			new Setting(step1)
				.setName('Client ID')
				.addText(text => text.setPlaceholder('Google OAuth Client ID').setValue(clientId)
					.onChange(value => { clientId = value; }));
			new Setting(step1)
				.setName('Client Secret')
				.addText(text => {
					text.inputEl.type = 'password';
					text.setPlaceholder('Google OAuth Client Secret').setValue(clientSecret)
						.onChange(value => { clientSecret = value; });
				});
			new Setting(step1)
				.addButton(btn => btn.setButtonText('Continue').setCta().onClick(save))
				.addButton(btn => btn.setButtonText('Cancel').setDisabled(!hasKeys).onClick(() => {
					this.editingCredentials = false; this.display();
				}));
			return;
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
						if (this.plugin.isSyncing) { new Notice('Wait for the current sync to finish before logging out.'); return; }
						this.plugin.settings.accessToken = '';
						this.plugin.settings.accessTokenExpiresAt = 0;
						this.plugin.settings.refreshToken = '';
						this.plugin.settings.codeVerifier = '';
						this.plugin.settings.authState = '';
						this.plugin.settings.authStartedAt = 0;
						this.plugin.settings.userEmail = '';
						await this.plugin.saveSettings();
						this.display();
					}));
		} else {
			new Setting(step2)
				.setName('Sign in with Google')
				.setDesc('Approve Drive access in your browser, then choose Open in Obsidian on the callback page.')
				.addButton(btn => btn
					.setButtonText('Sign in with Google')
					.setCta()
					.onClick(() => this.plugin.startLogin()));

			new Setting(step2)
				.setName('Authorization URL')
				.setDesc('If the browser cannot return to Obsidian, paste the full callback URL here.')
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
						if (await this.plugin.finalizeLogin(this.authCode)) this.authCode = '';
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
		new Setting(step4).setName('Sync other plugin settings')
			.setDesc('Optional on each device. Other plugins may store account tokens or device-specific settings in their data.json files. Only enable if you trust their contents. Tether credentials, workspace layouts and backup files remain excluded. Turning this off does not remove existing Drive copies.')
			.addToggle(toggle => toggle.setValue(!!this.plugin.settings.syncOtherPluginData).onChange(async on => {
				if (on) {
					// Require the user to explicitly acknowledge that unknown plugin settings
					// may contain sensitive data; do not change anything on cancellation.
					const modal = new Modal(this.app);
					modal.titleEl.setText('Sync other plugin settings?');
					modal.contentEl.createEl('p', { text: 'Other plugins may store login tokens, API keys, personal information and device-specific settings in their data.json files. These will be copied to your selected Google Drive vault and any other opted-in device. Enable only if you have reviewed the plugins and trust their contents. Existing cloud copies are restored before uploads resume.' });
					let accepted = false;
					new Setting(modal.contentEl)
						.addButton(b => b.setButtonText('Cancel').onClick(() => modal.close()))
						.addButton(b => b.setButtonText('Enable').setWarning().onClick(() => { accepted = true; modal.close(); }));
					modal.onClose = () => {
						if (accepted) void this.plugin.setOtherPluginDataSync(true).catch(error => new Notice(error.message)).finally(() => this.display());
						else this.display();
					};
					modal.open();
					return;
				}
				try { await this.plugin.setOtherPluginDataSync(false); } catch (error) { new Notice(error instanceof Error ? error.message : String(error)); }
				this.display();
			}));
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
