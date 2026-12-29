import { ItemView, Notice, WorkspaceLeaf, normalizePath } from 'obsidian';
import { syncDiagnostics } from '../sync/diagnostics';
import { isHiddenSyncPath } from '../sync/state';
import { showSelectableText } from './selectable-text';
import { renderConversionProgress } from './conversion-progress';

export const VIEW_TYPE_SYNC_STATUS = 'gdrive-sync-status-view';
export { ConflictView, VIEW_TYPE_CONFLICTS } from './conflict-view';

export type DeferredFile = {path:string;reason:string;action?:'close-note'};

export interface SyncStats {
 totalFiles: number;
 processed: number;
 failed: number;
 currentFile: string;
 detail: string;
 discovery?: { folders: number; items: number; phase?: 'local' };
 transfer?: { direction: 'upload' | 'download'; path: string; transferred: number; total: number };
 activeFiles?: { path: string; transfer?: SyncStats['transfer'] }[];
 workerLimit?: number;
 backgroundCheck?: boolean;
 automatic?: boolean;
 workerLimitReason?: string;
 status: string;
 lastSync: string;
 errors: { path: string, message: string }[];
 conflicts: { path: string, originalPath: string, timestamp: string, revision: string, hash: string, baseHash?: string }[];
 deferred: DeferredFile[];
 previousWaiting?: DeferredFile[];
}

const emptyStats = (): SyncStats => ({ totalFiles: 0, processed: 0, failed: 0, currentFile: '', detail: '', status: 'Idle', lastSync: '', errors: [], conflicts: [], deferred: [] });
const fileName = (path: string) => path.split('/').pop() || path;

export function visibleDeferred(stats: SyncStats): DeferredFile[] {
 if (!stats.previousWaiting?.length) return stats.deferred;
 const byPath=new Map(stats.previousWaiting.map(item=>[item.path,item]));
 for(const item of stats.deferred) byPath.set(item.path,item);
 return [...byPath.values()];
}
export const isWaitingForClose = (item: DeferredFile) => item.action === 'close-note';


// A routine check with no queued edits or actual transfer should not flash the dashboard.
// Substantial inventories and actual file transfers remain visible.
export function isQuietCloudCheck(stats: SyncStats, pendingCount: number): boolean {
 return !!stats.backgroundCheck && stats.status === 'Syncing' && !pendingCount && !stats.discovery &&
  !stats.failed && !stats.conflicts.length && !stats.deferred.length && stats.totalFiles < 20 &&
  !stats.transfer && !stats.activeFiles?.some(file => !!file.transfer);
}

// Continuous editing normally sends one tiny Markdown file at a time. The
// compact status and pending count are enough; keep detailed cards for manual
// syncs, initial restores, multiple files, attachments and substantial notes.
export function showSyncProgress(stats: SyncStats, pendingCount: number): boolean {
 if (!stats.automatic || !stats.lastSync || stats.discovery || stats.totalFiles > 3 || pendingCount > 1 || (stats.activeFiles?.length ?? 0) > 1) return true;
 const transfers = [stats.transfer, ...(stats.activeFiles ?? []).map(file => file.transfer)];
 return transfers.some(transfer => transfer && (!/\.md$/i.test(transfer.path) || transfer.total >= 128 * 1024));
}

export function statusBarLabel(stats: SyncStats, pendingCount: number): string {
 if (['Syncing','Pending'].includes(stats.status) && visibleDeferred(stats).some(isWaitingForClose)) return 'Waiting for note to close';
 if (isQuietCloudCheck(stats, pendingCount)) return 'Synced';
 if (stats.status === 'Pending' && !stats.deferred.length && !stats.failed && !stats.conflicts.length) return 'Changes to sync';
 if (stats.status === 'Syncing' && pendingCount) return 'Changes to sync';
 return stats.status;
}

export class SyncStatusView extends ItemView {
 stats = emptyStats();
 private idleSignature = '';
 constructor(leaf: WorkspaceLeaf) { super(leaf); }
 getViewType() { return VIEW_TYPE_SYNC_STATUS; }
 getDisplayText() { return 'Tether'; }
 getIcon() { return 'cloud'; }
 private get plugin() { return (this.app as any).plugins.getPlugin('tether'); }
 async onOpen() { this.idleSignature = ''; this.updateStats(this.plugin?.syncEngine?.stats || {}); }
 updateStats(newStats: Partial<SyncStats>) {
  this.stats = { ...this.stats, ...newStats };
  this.render();
 }
 render() {
  const container = this.containerEl.children[1] as HTMLElement;
  const wasExpanded = (container.querySelector('.tether-details') as HTMLDetailsElement | null)?.open || false;
  const plugin = this.plugin;
  const settings = plugin?.settings;
  const busy = !!plugin?.isSyncing && !['Synced','Failed','Conflict','Pending','Offline','Session expired','Stopped','Auto sync stopped'].includes(this.stats.status);
  const linked = !!settings?.folderId && !!settings?.accessToken;
  const locked = !!plugin?.encryptionLocked?.();
  const converting = !!plugin?.privacyBusy, conversionPending = !!settings?.conversionPending;
  const auto = linked && !converting && !conversionPending && !locked && !settings?.syncPaused && settings?.syncInterval > 0;
  const pending = new Set<string>([...(plugin?.stateManager?.pending.keys() ?? [])].filter(path => !isHiddenSyncPath(path)));
  const deferred = visibleDeferred(this.stats).filter(item => !isHiddenSyncPath(item.path));
  const waiting = deferred.filter(isWaitingForClose);
  for (const item of deferred) pending.add(item.path);
  const reviewed = deferred.filter(item => plugin?.stateManager?.get(item.path)?.preserved?.length);
  const choices = new Set<string>();
  for (const [path, op] of plugin?.stateManager?.pending ?? []) if (op.review) choices.add(path);
  const conflicts = this.stats.conflicts.filter(item => !isHiddenSyncPath(item.originalPath) && !choices.has(item.originalPath)).length + reviewed.length;
  const quietCheck = linked && isQuietCloudCheck(this.stats, pending.size);
  const syncing = busy && !quietCheck;
  const hasTransfer = !!this.stats.transfer || !!this.stats.activeFiles?.some(file=>!!file.transfer);
  const waitingPaths = new Set(waiting.map(item=>item.path));
  const pendingNotWaiting = [...pending].filter(path=>!waitingPaths.has(path)).length;
  const detailedProgress = !converting && syncing && showSyncProgress(this.stats, pendingNotWaiting) &&
   (!waiting.length || !this.stats.automatic || this.stats.discovery || hasTransfer || pendingNotWaiting > 0);
  const routinePending = auto && pending.size > 0 && !deferred.length && !this.stats.failed && !conflicts && this.stats.status === 'Pending';
  let title = 'Ready to sync', description = 'Changes made here and in Drive stay in sync.';
  if (!linked) { title = 'Connect Google Drive'; description = 'Finish setup in Tether settings to begin.'; }
  else if (converting) { title = plugin.privacyChecking ? 'Checking Drive encryption' : plugin.privacyDirection === 'decrypt' ? 'Decrypting Drive vault' : 'Encrypting Drive vault'; description = 'Normal sync is paused while this operation runs.'; }
  else if (conversionPending) { title = 'Drive conversion paused'; description = 'Resume conversion in Tether settings. Normal sync is paused.'; }
  else if (locked) { title = 'Encrypted sync needs password'; description = 'Enter your password once to connect this device. You can keep editing while sync waits.'; }
  else if (waiting.length && !['Offline','Failed','Session expired'].includes(this.stats.status)) {
   title = waiting.length === 1 ? 'Close a note to finish syncing' : `Close ${waiting.length} notes to finish syncing`;
   description = waiting.length === 1 ? `Close ${fileName(waiting[0].path)}'s tab, not Obsidian. ` : 'Close the note tabs listed below, not Obsidian. ';
   description += auto ? 'Tether will retry automatically.' : 'Select Sync now after closing.';
  }
  else if (syncing || routinePending) {
   title = this.stats.lastSync ? 'Syncing changes' : 'Syncing your vault';
   description = this.stats.discovery?.phase === 'local' ? 'Checking the files already on this device.' : this.stats.discovery ? 'Keep Obsidian open while Tether checks your Drive vault.' : 'Your changes are saved here and will sync while Obsidian is open.';
  }
  else if (conflicts) { title = 'Needs your review'; description = 'Some files have different versions. Your copies are kept safe.'; }
  else if (this.stats.status === 'Offline') { title = 'Offline'; description = 'Your changes stay on this device until you reconnect.'; }
  else if (this.stats.failed || this.stats.status === 'Failed') { title = 'Sync needs attention'; description = 'Open the details for the reason and try again.'; }
  else if (pending.size) { title = 'Changes pending'; description = 'Some files are waiting to sync. See details below.'; }
  else if (this.stats.status === 'Synced' || quietCheck) { title = 'Up to date'; description = 'No known changes are waiting to sync.'; }
  else if (!auto) { title = 'Automatic sync is off'; description = 'Turn it on in settings, or sync manually.'; }
  const statusClass = converting ? 'is-syncing' : conversionPending || locked || waiting.length ? 'is-attention' : syncing || routinePending ? 'is-syncing' : this.stats.failed ? 'is-error' : conflicts || pending.size ? 'is-attention' : (this.stats.status === 'Synced' || quietCheck) && linked ? 'is-synced' : 'is-idle';
  // Preserve the compact layout, focus, scroll position and button identity
  // through both idle polls and single-note live edits. Only the text changes.
  const idleSignature = !detailedProgress && !converting ? JSON.stringify([linked, auto, locked, converting, conversionPending, settings?.folderName,
   plugin?.stateManager?.get('__VAULT_ROOT__')?.remoteName, this.stats.failed,
   conflicts, [...choices], deferred.slice(0,20), this.stats.errors.slice(-10)]) : '';
  if (idleSignature && idleSignature === this.idleSignature) {
   const setText = (selector: string, value: string) => {
    const element = container.querySelector(selector) as HTMLElement | null;
    if (element && element.textContent !== value) element.setText(value);
   };
   setText('.tether-status-title', title);
   setText('.tether-status-description', description);
   setText('.tether-last-sync', this.stats.lastSync || 'Not yet');
   setText('.tether-pending-value', String(pending.size));
   const status = container.querySelector('.tether-status-overview') as HTMLElement | null;
   if (status) status.className = 'tether-status-overview ' + statusClass;
   const metric = container.querySelector('.tether-pending-metric') as HTMLElement | null;
   if (metric) metric.className = 'tether-dashboard-metric tether-pending-metric' + (pending.size > 0 ? ' has-items' : '');
   return;
  }
  this.idleSignature = idleSignature;
  container.empty();
  container.addClass('gdrive-sync-view');
  const header = container.createDiv({ cls: 'tether-dashboard-heading' });
  header.createEl('h3', { text: 'Tether' });
  if (linked) header.createEl('span', { text: converting || conversionPending ? 'Conversion' : locked ? 'Password needed' : auto ? 'Auto sync on' : 'Auto sync off', cls: 'tether-auto-pill' + (!auto ? ' is-paused' : '') });
  const status = container.createDiv({ cls: 'tether-status-overview ' + statusClass });
  const titleRow = status.createDiv({ cls: 'tether-status-heading' });
  titleRow.createEl('h4', { text: title, cls: 'tether-status-title' });
  status.createEl('p', { text: description, cls: 'tether-muted tether-status-description' });
  if (linked) {
   const connection = container.createDiv({ cls: 'tether-dashboard-card tether-connection-card' });
   for (const [label, value] of [['Drive vault', plugin?.stateManager?.get('__VAULT_ROOT__')?.remoteName || settings.folderName || 'Not selected'], ['Last synced', this.stats.lastSync || 'Not yet']]) {
    const row = connection.createDiv({ cls: 'tether-info-row' });
    row.createEl('span', { text: label, cls: 'tether-info-label' });
    row.createEl('strong', { text: value, cls: label === 'Last synced' ? 'tether-last-sync' : '' });
   }
  }
  if (converting && plugin?.privacyConversion) {
   const card = container.createDiv({ cls: 'tether-dashboard-card tether-conversion-panel' });
   renderConversionProgress(card, plugin.privacyConversion, plugin.privacyPauseRequested);
  }
  if (detailedProgress) {
   const discovery = this.stats.discovery;
   const progress = this.stats.totalFiles > 0 ? Math.min(100, Math.round(this.stats.processed / this.stats.totalFiles * 100)) : 0;
   const card = container.createDiv({ cls: 'tether-dashboard-card tether-progress-card' });
   const row = card.createDiv({ cls: 'tether-progress-heading' });
   row.createEl('span', { text: 'Vault progress', cls: 'tether-card-label' });
   if (discovery) {
    row.createEl('span', { text: discovery.phase === 'local' ? 'Checking device files' : 'Finding Drive files', cls: 'tether-card-label' });
    const count = discovery.items;
    card.createEl('p', { text: discovery.folders ? `${count} ${count === 1 ? 'item' : 'items'} found` : (discovery.phase === 'local' ? 'Opening local folders...' : 'Opening Drive vault...'), cls: 'tether-progress-count' });
    if (discovery.folders) card.createEl('p', { text: `${discovery.folders} ${discovery.folders === 1 ? 'folder' : 'folders'} scanned · ${this.stats.processed} checked`, cls: 'tether-muted tether-progress-caption' });
   } else {
    row.createEl('strong', { text: this.stats.totalFiles ? progress + '%' : 'Checking', cls: 'tether-percent' });
    card.createEl('p', { text: this.stats.totalFiles ? `${this.stats.processed} / ${this.stats.totalFiles}` : 'Looking for changes', cls: 'tether-progress-count' });
    if (this.stats.totalFiles) card.createEl('p', { text: 'Items checked', cls: 'tether-muted tether-progress-caption' });
   }
   const bar = card.createEl('progress', { cls: 'tether-progress', attr: { max: '100', 'aria-label': 'Vault progress' } });
   if (!discovery && this.stats.totalFiles) bar.value = progress;
   const active = this.stats.activeFiles?.length ? this.stats.activeFiles :
    this.stats.currentFile ? [{ path: this.stats.currentFile, transfer: this.stats.transfer?.path === this.stats.currentFile ? this.stats.transfer : undefined }] : [];
   if (active.length) {
    const label = active.length + (active.length === 1 ? ' file syncing' : ' files syncing');
    const limit = this.stats.workerLimit;
    const row = container.createDiv({cls:'tether-active-files-header'});
    row.createEl('span',{text:label,cls:'tether-card-label'});
    if (limit) row.createEl('span',{text:'Up to ' + limit + ' at once',cls:'tether-card-label'});
    if (this.stats.workerLimitReason) container.createEl('p',{text:this.stats.workerLimitReason,cls:'tether-worker-reason tether-muted'});
   }
   for (const item of active) {
    const fileCard = container.createDiv({ cls: 'tether-dashboard-card tether-current-card' });
    const transfer = item.transfer;
    const label = transfer ? transfer.direction === 'upload' ? 'Uploading' : 'Downloading' : 'Checking file';
    fileCard.createEl('span', { text: label, cls: 'tether-card-label' });
    fileCard.createEl('strong', { text: fileName(item.path), cls: 'tether-current-name', attr: { title: item.path } });
    if (transfer && transfer.total) {
     const format = (n: number) => n < 1024 ? n + ' B' : n < 1048576 ? (n / 1024).toFixed(1) + ' KB' : n < 1073741824 ? (n / 1048576).toFixed(1) + ' MB' : (n / 1073741824).toFixed(2) + ' GB';
     const transferPct = Math.min(100, Math.round(transfer.transferred / transfer.total * 100));
     const size = fileCard.createDiv({ cls: 'tether-transfer-size' });
     size.createEl('span', { text: format(transfer.transferred) + ' / ' + format(transfer.total) });
     size.createEl('span', { text: transferPct + '%' });
     const fileBar = fileCard.createEl('progress', { cls: 'tether-progress tether-file-progress', attr: { max: '100', 'aria-label': 'Current file transfer' } });
     fileBar.value = transferPct;
    }
   }
  }
  if (linked) {
   const metrics = container.createDiv({ cls: 'tether-dashboard-metrics' });
   for (const [label, value] of [['Pending',pending.size],['Failed',this.stats.failed]]) {
    const metric = metrics.createDiv({ cls: 'tether-dashboard-metric' + (label === 'Pending' ? ' tether-pending-metric' : '') + (Number(value) > 0 ? ' has-items' : '') });
    metric.createEl('span', { text: String(label), cls: 'tether-card-label' });
    metric.createEl('strong', { text: String(value), cls: label === 'Pending' ? 'tether-pending-value' : '' });
   }
  }
  const actions = container.createDiv({ cls: 'sync-action-row' });
  const manual = actions.createEl('button', { text: converting ? 'Converting…' : conversionPending ? 'Resume in settings' : locked ? 'Enter password' : 'Sync now', cls: 'mod-cta tether-manual-sync' });
  manual.disabled = !linked || converting || conversionPending;
  manual.onClickEvent(async () => {
   if (converting || conversionPending) return;
   if (!locked) return plugin?.manualSync();
   try { await plugin?.unlockVault(); } catch (error) { new Notice(error instanceof Error ? error.message : String(error)); }
  });
  const review = actions.createEl('button', { text: conflicts ? `Review conflicts (${conflicts})` : 'Conflicts' });
  review.onClickEvent(() => plugin?.activateConflictView());
  const details = container.createEl('details', { cls: 'tether-details' });
  details.open = wasExpanded || !!this.stats.failed || !!deferred.length;
  details.createEl('summary', { text: 'Details and diagnostics' });
  details.createEl('p', { text: 'Automatic sync: ' + (auto ? 'On' : 'Off'), cls: 'tether-muted' });
  if (choices.size) {
   details.createEl('p', { text: choices.size + (choices.size === 1 ? ' saved conflict choice is waiting to apply.' : ' saved conflict choices are waiting to apply.') });
   for (const path of [...choices].slice(0,20)) {
    if (deferred.some(item => item.path === path)) continue;
    const row = details.createDiv({ cls: 'deferred-item' });
    row.createEl('b', { text: fileName(path), attr: { title: path } });
    row.createEl('p', { text: this.stats.currentFile === path && busy ? 'Applying saved choice.' : 'Choice saved on this device.' });
   }
  }
  for (const item of deferred.slice(0, 20)) {
   if (plugin?.stateManager?.get(item.path)?.preserved?.length) continue;
   const row = details.createDiv({ cls: 'deferred-item' });
   row.createEl('b', { text: fileName(item.path), attr: { title: item.path } });
   row.createEl('p', { text: item.reason });
  }
  for (const item of this.stats.errors.slice(-10).reverse()) {
   const row = details.createDiv({ cls: 'error-item' });
   row.createEl('b', { text: fileName(item.path) });
   row.createEl('p', { text: item.message });
  }
  const diag = details.createDiv({ cls: 'sync-diag-row' });
  for (const method of ['View', 'Save']) {
   const button = diag.createEl('button', { text: method + ' diagnostics' });
   button.onClickEvent(async () => {
    try {
     const report = syncDiagnostics.formatReport(plugin?.manifest?.version || 'unknown', plugin?.syncEngine?.stats || this.stats);
     if (method === 'View') return showSelectableText(this.app, 'Sync diagnostics', 'Check for private file names before copying this report.', report, 14);
     await this.app.vault.adapter.write(normalizePath((this.app.vault.configDir || '.obsidian') + '/tether-diagnostics.txt'), report);
     new Notice('Diagnostics saved to the vault configuration folder.');
    } catch { new Notice('Could not export diagnostics.'); }
   });
  }
 }
}
