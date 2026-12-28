import { App, Modal } from 'obsidian';
import type { HistorySnapshot } from '../sync/engine';
import { DriveRevision, HISTORY_DOWNLOAD_LIMIT } from '../sync/gdrive';

export interface VersionHistoryActions {
	snapshot(): Promise<HistorySnapshot>;
	page(snapshot: HistorySnapshot, token?: string): Promise<{ revisions: DriveRevision[]; nextPageToken?: string }>;
	open(snapshot: HistorySnapshot, revision: DriveRevision, keep: boolean): Promise<ArrayBuffer>;
	restore(snapshot: HistorySnapshot, revision: DriveRevision, asCopy: boolean): Promise<string>;
}

const formatDate = (value: string) => {
	const date = new Date(value);
	return Number.isFinite(date.getTime()) ? date.toLocaleString() : 'Unknown date';
};
const formatSize = (value?: string) => {
	const size = value === undefined ? NaN : Number(value);
	if (!Number.isSafeInteger(size) || size < 0) return 'Unknown size';
	return size < 1024 ? size + ' B' : size < 1024 * 1024 ? (size / 1024).toFixed(1) + ' KB' : (size / (1024 * 1024)).toFixed(1) + ' MB';
};

// The modal never renders historical Markdown as HTML or executes embeds;
// the bytes stay in memory only for preview and are fetched again on restore.
export class VersionHistoryModal extends Modal {
	private snapshot?: HistorySnapshot;
	private revisions: DriveRevision[] = [];
	private nextToken?: string;
	private selected?: DriveRevision;
	private preview?: string;
	private loaded = false;
	private confirmation?: 'keep' | 'restore' | 'copy';
	private busy = false;
	private closed = false;
	private message = '';
	private success = '';

	constructor(app: App, private path: string, private actions: VersionHistoryActions) { super(app); }

	onOpen() {
		this.closed = false;
		this.contentEl.addClass('tether-history');
		void this.refresh();
	}

	onClose() {
		this.closed = true;
		this.preview = undefined;
		this.revisions = [];
		this.snapshot = undefined;
		this.selected = undefined;
		this.contentEl.empty();
	}

	private async task(work: () => Promise<void>) {
		if (this.busy || this.closed) return;
		this.busy = true;
		this.message = '';
		this.render();
		try { await work(); }
		catch (error) { this.message = error instanceof Error ? error.message : String(error); }
		finally {
			this.busy = false;
			if (!this.closed) this.render();
			else { this.preview = undefined; this.snapshot = undefined; this.revisions = []; }
		}
	}

	private refresh() {
		return this.task(async () => {
			this.selected = undefined; this.preview = undefined; this.loaded = false;
			this.confirmation = undefined; this.success = ''; this.revisions = []; this.nextToken = undefined;
			this.snapshot = await this.actions.snapshot();
			if (!this.closed) await this.readPage(this.snapshot);
		});
	}

	private async readPage(snapshot: HistorySnapshot, token?: string) {
		const page = await this.actions.page(snapshot, token);
		if (this.closed) return;
		const revisions = new Map(this.revisions.map(item => [item.id, item]));
		for (const item of page.revisions) revisions.set(item.id, item);
		this.revisions = [...revisions.values()].sort((a, b) => Number(b.id === snapshot.file.headRevisionId) - Number(a.id === snapshot.file.headRevisionId) ||
			(Date.parse(b.modifiedTime) || 0) - (Date.parse(a.modifiedTime) || 0));
		if (token && page.nextPageToken === token) throw new Error('Drive returned an incomplete page. Refresh history.');
		this.nextToken = page.nextPageToken;
	}

	private choose(revision: DriveRevision) {
		this.selected = revision; this.preview = undefined; this.loaded = false;
		this.confirmation = undefined; this.message = ''; this.success = '';
		this.render();
	}

	private openVersion(keep: boolean) {
		return this.task(async () => {
			const snapshot = this.snapshot!, revision = this.selected!;
			const bytes = await this.actions.open(snapshot, revision, keep);
			if (this.closed) return;
			this.selected = { ...revision, keepForever: true };
			this.revisions = this.revisions.map(item => item.id === revision.id ? this.selected! : item);
			this.confirmation = undefined;
			this.loaded = true;
			if (/\.(md|txt|json|csv|css|xml|yaml|yml|canvas|base)$/i.test(this.path)) {
				try {
					const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
					const max = 128 * 1024;
					this.preview = text.length > max ? text.slice(0, max) + '\n\n[Preview shortened. Save a copy to read the entire version.]' : text;
				} catch { this.preview = undefined; }
			}
		});
	}

	private restore(asCopy: boolean) {
		return this.task(async () => {
			const path = await this.actions.restore(this.snapshot!, this.selected!, asCopy);
			if (this.closed) return;
			this.success = 'Saved ' + path + '. Tether will sync the change.';
			this.confirmation = undefined;
			this.loaded = false; this.selected = undefined; this.preview = undefined;
			this.snapshot = undefined;
			this.revisions = [];
		});
	}

	private button(parent: HTMLElement, text: string, action: () => unknown, primary = false) {
		const button = parent.createEl('button', { text, cls: primary ? 'mod-cta' : '' });
		button.disabled = this.busy;
		button.addEventListener('click', () => { if (!this.busy) void action(); });
		return button;
	}

	private render() {
		if (this.closed) return;
		const el = this.contentEl;
		el.empty();
		el.createEl('h2', { text: 'Version history' });
		el.createEl('p', { cls: 'tether-history-path', text: this.path });
		const tools = el.createDiv({ cls: 'tether-history-actions' });
		this.button(tools, 'Refresh', () => this.refresh());
		if (this.message) el.createEl('p', { cls: 'tether-history-error', text: this.message });
		if (this.success) el.createEl('p', { cls: 'tether-history-success', text: this.success });
		if (this.busy) el.createEl('p', { cls: 'tether-history-muted', text: 'Working…' });
		if (!this.snapshot) return;
		el.createEl('p', { cls: 'tether-history-muted', text: 'Versions are stored in your Google Drive. Unkept versions can expire after about 30 days or sooner. Keeping a version counts toward your Drive storage and its 200 kept versions per file.' });

		if (!this.selected) {
			const list = el.createDiv({ cls: 'tether-history-list' });
			for (const revision of this.revisions) {
				const current = revision.id === this.snapshot.file.headRevisionId;
				const row = list.createEl('button', { cls: 'tether-history-row' });
				row.disabled = this.busy || current;
				row.createEl('strong', { text: formatDate(revision.modifiedTime) });
				row.createEl('span', { text: [current ? 'Current version' : revision.keepForever ? 'Kept' : 'Available', formatSize(revision.size)].join(' · ') });
				row.addEventListener('click', () => { if (!this.busy && !current) this.choose(revision); });
			}
			if (!this.revisions.length && !this.busy) list.createEl('p', { text: 'No versions returned by Drive.' });
			if (this.nextToken) this.button(el, 'Load more versions', () => this.task(() => this.readPage(this.snapshot!, this.nextToken)));
			return;
		}
		const revision = this.selected;
		this.button(el, 'Back to versions', () => { this.selected = undefined; this.loaded = false; this.preview = undefined; this.confirmation = undefined; this.render(); });
		el.createEl('h3', { text: formatDate(revision.modifiedTime) });
		el.createEl('p', { cls: 'tether-history-muted', text: formatSize(revision.size) + ' on Drive · ' + (revision.keepForever ? 'Kept' : 'Not kept') });
		if (this.confirmation) {
			const asCopy = this.confirmation === 'copy';
			const keep = this.confirmation === 'keep';
			const description = keep ? 'Drive requires this revision to be kept permanently before it can be downloaded. It counts toward storage and cannot be unpinned; it can only be deleted manually.' :
				asCopy ? 'Create a separate file with the older content. The current file will not be replaced.' :
					'Replace this note with the older content? The current Drive revision will first be kept permanently. If either copy changed during review, Tether will stop instead of overwriting it.';
			el.createEl('p', { text: description });
			const confirm = el.createDiv({ cls: 'tether-history-actions' });
			this.button(confirm, 'Cancel', () => { this.confirmation = undefined; this.render(); });
			this.button(confirm, keep ? 'Keep and preview' : asCopy ? 'Save copy' : 'Restore version', () => keep ? this.openVersion(true) : this.restore(asCopy), true);
			return;
		}
		const size = revision.size === undefined ? NaN : Number(revision.size);
		if (!Number.isSafeInteger(size) || size < 0 || size > HISTORY_DOWNLOAD_LIMIT) {
			el.createEl('p', { text: 'In-app version downloads are limited to 8 MB to keep your device responsive. Use Manage versions in Google Drive to inspect retention. Older large encrypted versions cannot yet be opened in Tether.' });
			return;
		}
		if (!this.loaded) {
			this.button(el, revision.keepForever ? 'Preview' : 'Keep to preview', () => revision.keepForever ?
				this.openVersion(false) : (this.confirmation = 'keep', this.render()), true);
			return;
		}
		if (this.preview !== undefined) el.createEl('pre', { cls: 'tether-history-preview', text: this.preview || '(Empty file)' });
		else el.createEl('p', { text: 'Version verified. A text preview is not available for this file type; save a separate copy to open it.' });
		const actions = el.createDiv({ cls: 'tether-history-actions' });
		this.button(actions, 'Save a copy', () => { this.confirmation = 'copy'; this.render(); });
		if (this.snapshot.localHash && this.preview !== undefined && /\.md$/i.test(this.path)) {
			this.button(actions, 'Restore this version', () => { this.confirmation = 'restore'; this.render(); }, true);
		} else if (/\.md$/i.test(this.path)) {
			el.createEl('p', { cls: 'tether-history-muted', text: 'Sync the current note and refresh to enable safe replacement.' });
		}
	}
}
