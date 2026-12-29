import { App, Modal } from 'obsidian';
import type { HistorySnapshot } from '../sync/engine';
import { DriveRevision, HISTORY_DOWNLOAD_LIMIT, type HistoryProtection } from '../sync/gdrive';
import { changedSections } from './conflict-view';
import { ENCRYPTED_HEADER_PROPERTY } from '../sync/encryption';

export interface VersionHistoryActions {
	snapshot(): Promise<HistorySnapshot>;
	page(snapshot: HistorySnapshot, token?: string): Promise<{ revisions: DriveRevision[]; nextPageToken?: string }>;
	current(snapshot: HistorySnapshot): Promise<ArrayBuffer>;
	setAutoKeep?(enabled: boolean): Promise<void>;
	open(snapshot: HistorySnapshot, revision: DriveRevision, keep: boolean, onProtection?: (protection: HistoryProtection) => void): Promise<ArrayBuffer>;
	restore(snapshot: HistorySnapshot, revision: DriveRevision, asCopy: boolean): Promise<string>;
}

const TEXT_LIMIT = 128 * 1024;
const MAX_DIFF_LINES = 4000;
const isText = (path: string) => /\.(md|txt|json|csv|css|xml|yaml|yml|canvas|base)$/i.test(path);
const imageMime = (path: string) => ({ png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' } as Record<string, string>)[path.split('.').pop()!.toLowerCase()];
const formatDate = (value: string) => {
	const date = new Date(value);
	return Number.isFinite(date.getTime()) ? date.toLocaleString() : 'Unknown date';
};
const formatSize = (value?: string) => {
	const size = value === undefined ? NaN : Number(value);
	if (!Number.isSafeInteger(size) || size < 0) return 'Unknown size';
	return size < 1024 ? size + ' B' : size < 1024 * 1024 ? (size / 1024).toFixed(1) + ' KB' : (size / (1024 * 1024)).toFixed(1) + ' MB';
};
const canDownload = (version: DriveRevision) => {
	const size = version.size === undefined ? NaN : Number(version.size);
	return Number.isSafeInteger(size) && size >= 0 && size <= HISTORY_DOWNLOAD_LIMIT;
};
const textOf = (bytes: ArrayBuffer): string | undefined => {
	try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); }
	catch { return undefined; }
};

type DiffGroup = { kind: 'same' | 'removed' | 'added'; lines: string[] };
// Bounded, display-only line comparison. The selected older snapshot is the
// baseline; additions are in the current synced Drive version.
export function historyDiff(previous: string, current: string): DiffGroup[] | undefined {
	const a = previous ? previous.split(/\r?\n/) : [];
	const b = current ? current.split(/\r?\n/) : [];
	if (previous.length > TEXT_LIMIT || current.length > TEXT_LIMIT || a.length + b.length > MAX_DIFF_LINES) return;
	if (!a.length) return b.length ? [{ kind: 'added', lines: b }] : [];
	if (!b.length) return [{ kind: 'removed', lines: a }];
	const groups: DiffGroup[] = [];
	let cursor = 0;
	const emit = (kind: DiffGroup['kind'], lines: string[]) => { if (lines.length) groups.push({ kind, lines }); };
	for (const section of changedSections(previous, current, Infinity)) {
		const index = section.from[0] - 1;
		emit('same', a.slice(cursor, index));
		emit('removed', section.lines[0]);
		emit('added', section.lines[1]);
		cursor = index + section.lines[0].length;
	}
	emit('same', a.slice(cursor));
	return groups;
}

export class VersionHistoryModal extends Modal {
	private snapshot?: HistorySnapshot;
	private revisions: DriveRevision[] = [];
	private nextToken?: string;
	private selected?: DriveRevision;
	private preview?: string;
	private previewProtection?: HistoryProtection;
	private currentText?: string;
	private currentError = '';
	private picture?: string;
	private loaded = false;
	private showChanges = false;
	private confirmation?: 'restore' | 'copy';
	private busy = false;
	private closed = false;
	private message = '';
	private success = '';

	constructor(app: App, private path: string, private actions: VersionHistoryActions, private autoKeep = true) { super(app); }

	onOpen() {
		this.closed = false;
		this.modalEl?.addClass('tether-history-dialog');
		this.contentEl.addClass('tether-history');
		void this.refresh();
	}
	private clearPreview() {
		this.preview = undefined;
		this.previewProtection = undefined;
		this.loaded = false;
		if (this.picture) URL.revokeObjectURL(this.picture);
		this.picture = undefined;
	}

	onClose() {
		this.closed = true;
		this.clearPreview();
		this.currentText = undefined;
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
		catch (error) { if (!this.closed) this.message = error instanceof Error ? error.message : String(error); }
		finally {
			this.busy = false;
			if (!this.closed) this.render();
			else { this.clearPreview(); this.currentText = undefined; this.snapshot = undefined; this.revisions = []; }
		}
	}

	private isCurrent(revision?: DriveRevision) { return !!revision && revision.id === this.snapshot?.file.headRevisionId; }
	private refresh() {
		return this.task(async () => {
			this.selected = undefined; this.clearPreview(); this.currentText = undefined; this.currentError = '';
			this.confirmation = undefined; this.success = ''; this.revisions = []; this.nextToken = undefined;
			this.snapshot = await this.actions.snapshot();
			if (this.closed) return;
			await this.readPage(this.snapshot);
			if (this.closed) return;
			this.selected = this.revisions.find(r => this.isCurrent(r)) ?? this.revisions[0];
			if (this.isCurrent(this.selected)) await this.loadCurrent();
			// Opening/listing history must never retain an older version by itself.
			else if (this.selected?.keepForever && canDownload(this.selected)) await this.loadOlder(false);
		});
	}

	private async readPage(snapshot: HistorySnapshot, token?: string) {
		const page = await this.actions.page(snapshot, token);
		if (this.closed) return;
		const revisions = new Map(this.revisions.map(item => [item.id, item]));
		for (const item of page.revisions) revisions.set(item.id, item);
		// The Drive list may be paginated and omit its current head. The
		// separately verified snapshot still supplies it without pinning.
		const head = snapshot.file.headRevisionId;
		if (head && !revisions.has(head)) revisions.set(head, { id: head, modifiedTime: snapshot.file.modifiedTime, size: snapshot.file.size });
		this.revisions = [...revisions.values()].sort((a, b) => Number(b.id === head) - Number(a.id === head) ||
			(Date.parse(b.modifiedTime) || 0) - (Date.parse(a.modifiedTime) || 0));
		if (token && page.nextPageToken === token) throw new Error('Drive returned an incomplete page. Refresh history.');
		this.nextToken = page.nextPageToken;
	}

	private choose(revision: DriveRevision) {
		if (this.busy) return;
		this.selected = revision; this.clearPreview();
		this.confirmation = undefined; this.message = ''; this.success = '';
		if (this.isCurrent(revision)) {
			this.showChanges = false;
			if (this.currentText !== undefined) { this.preview = this.currentText; this.loaded = true; this.render(); return; }
			void this.task(() => this.loadCurrent());
		} else if ((revision.keepForever || this.autoKeep) && canDownload(revision)) void this.task(() => this.loadOlder(!revision.keepForever));
		else this.render();
	}
	private displayBytes(bytes: ArrayBuffer) {
		this.loaded = true;
		if (isText(this.path)) this.preview = textOf(bytes);
		else {
			const mime = imageMime(this.path);
			if (mime) this.picture = URL.createObjectURL(new Blob([bytes], { type: mime }));
		}
	}
	private async loadCurrent() {
		if (!this.snapshot || !canDownload(this.selected!)) return;
		if (!isText(this.path) && !imageMime(this.path)) { this.loaded = true; return; }
		try {
			const bytes = await this.actions.current(this.snapshot);
			if (this.closed) return;
			this.currentError = '';
			this.displayBytes(bytes);
			if (isText(this.path)) this.currentText = this.preview;
		} catch (error) { this.currentError = error instanceof Error ? error.message : String(error); }
	}
	private async loadOlder(keep: boolean) {
		const snapshot = this.snapshot!, revision = this.selected!;
		let protection: HistoryProtection | undefined;
		const bytes = await this.actions.open(snapshot, revision, keep, value => { protection = value; });
		if (this.closed) return;
		this.previewProtection = protection;
		this.selected = { ...revision, keepForever: true };
		this.revisions = this.revisions.map(item => item.id === revision.id ? this.selected! : item);
		this.confirmation = undefined;
		this.displayBytes(bytes);
	}
	private openVersion(keep: boolean) { return this.task(() => this.loadOlder(keep)); }

	private changeAutoKeep(enabled: boolean, preview = false) {
		return this.task(async () => {
			if (!this.actions.setAutoKeep) throw new Error('Automatic previews are unavailable.');
			await this.actions.setAutoKeep(enabled);
			this.autoKeep = enabled;
			if (!this.closed && preview) await this.loadOlder(true);
		});
	}

	private restore(asCopy: boolean) {
		return this.task(async () => {
			const path = await this.actions.restore(this.snapshot!, this.selected!, asCopy);
			if (this.closed) return;
			this.success = 'Saved ' + path + '. Tether will sync the change.';
			this.confirmation = undefined; this.clearPreview(); this.selected = undefined; this.currentText = undefined;
			this.snapshot = undefined; this.revisions = [];
		});
	}
	private copyText() {
		if (this.preview === undefined) return;
		return this.task(async () => {
			if (!navigator.clipboard?.writeText) throw new Error('Clipboard access is unavailable. Select the text to copy it.');
			await navigator.clipboard.writeText(this.preview!);
			this.success = 'Copied text.';
		});
	}

	private button(parent: HTMLElement, text: string, action: () => unknown, primary = false, disabled = false) {
		const button = parent.createEl('button', { text, cls: primary ? 'mod-cta' : '' });
		button.disabled = this.busy || disabled;
		button.addEventListener('click', () => { if (!this.busy && !disabled) void action(); });
		return button;
	}

	private renderComparison(panel: HTMLElement) {
		const previous = this.preview!, current = this.currentText!;
		const groups = historyDiff(previous, current);
		if (!groups) {
			panel.createEl('p', { cls: 'tether-history-muted', text: 'The note is too large to compare safely here. View the original text or save a copy.' });
			this.renderText(panel, previous);
			return;
		}
		const added = groups.filter(g => g.kind === 'added').reduce((n, g) => n + g.lines.length, 0);
		const removed = groups.filter(g => g.kind === 'removed').reduce((n, g) => n + g.lines.length, 0);
		if (added || removed) {
			const summary = panel.createDiv({ cls: 'tether-history-legend', attr: { 'aria-label': 'Changes from selected version to current Drive version' } });
			if (added) summary.createEl('span', { cls: 'tether-history-added-count', text: '+' + added + ' added' });
			if (removed) summary.createEl('span', { cls: 'tether-history-removed-count', text: '-' + removed + ' removed' });
		} else panel.createEl('p', { cls: 'tether-history-muted', text: previous === current ? 'No changes.' : 'Only line endings differ.' });
		const diff = panel.createDiv({ cls: 'tether-history-diff' });
		for (const group of groups) {
			const prefix = group.kind === 'added' ? '+ ' : group.kind === 'removed' ? '- ' : '  ';
			diff.createEl('pre', { cls: 'tether-history-diff-' + group.kind, text: group.lines.map(line => prefix + line).join('\n') });
		}
	}
	private renderText(panel: HTMLElement, value: string) {
		panel.createEl('pre', { cls: 'tether-history-preview', text: value.length > TEXT_LIMIT ? value.slice(0, TEXT_LIMIT) : value || '(Empty file)' });
		if (value.length > TEXT_LIMIT) panel.createEl('p', { cls: 'tether-history-muted', text: 'Preview shortened. Copy the text or save a copy to see the complete version.' });
	}

	private render() {
		if (this.closed) return;
		const el = this.contentEl;
		const previousScroll = el.querySelector('.tether-history-list')?.scrollTop ?? 0;
		el.empty();
		const layout = el.createDiv({ cls: 'tether-history-layout' });
		const sidebar = layout.createDiv({ cls: 'tether-history-sidebar' });
		const sideHeader = sidebar.createDiv({ cls: 'tether-history-side-header' });
		sideHeader.createEl('strong', { text: 'Drive history' });
		this.button(sideHeader, 'Refresh', () => this.refresh());
		const list = sidebar.createDiv({ cls: 'tether-history-list' });
		if (!this.revisions.length) list.createEl('p', { cls: 'tether-history-muted', text: this.busy ? 'Loading versions...' : 'No versions available.' });
		for (const revision of this.revisions) {
			const current = this.isCurrent(revision), selected = this.selected?.id === revision.id;
			const row = list.createEl('button', { cls: 'tether-history-row' + (selected ? ' is-selected' : ''), attr: { 'aria-pressed': String(selected) } });
			row.disabled = this.busy;
			row.createEl('strong', { text: formatDate(revision.modifiedTime) });
			row.createEl('span', { text: [current ? 'Current version' : revision.keepForever ? 'Kept' : 'Available', formatSize(revision.size)].join(' / ') });
			row.addEventListener('click', () => { if (!this.busy) this.choose(revision); });
		}
		list.scrollTop = previousScroll;
		if (this.nextToken && this.snapshot) this.button(sidebar, 'Load more versions', () => this.task(() => this.readPage(this.snapshot!, this.nextToken)));
		sidebar.createEl('p', { cls: 'tether-history-retention', text: this.autoKeep ? 'Opening older versions keeps them permanently in Drive (storage, max 200 per file). Previews stay in memory.' : 'Auto previews off. Keeping older versions counts toward Drive storage.' });
		if (this.actions.setAutoKeep) this.button(sidebar, this.autoKeep ? 'Turn off auto previews' : 'Turn on auto previews', () => this.changeAutoKeep(!this.autoKeep, !this.autoKeep && !!this.selected && !this.isCurrent(this.selected) && !this.loaded && canDownload(this.selected)));

		const main = layout.createDiv({ cls: 'tether-history-main' });
		const toolbar = main.createDiv({ cls: 'tether-history-toolbar' });
		const name = toolbar.createDiv({ cls: 'tether-history-name' });
		name.createEl('strong', { text: this.path.split('/').pop() || this.path });
		name.createEl('span', { text: this.selected ? (this.isCurrent(this.selected) ? 'Current version' : formatDate(this.selected.modifiedTime)) : 'Version history', cls: 'tether-history-muted' });
		const revision = this.selected, current = this.isCurrent(revision);
		const tools = toolbar.createDiv({ cls: 'tether-history-actions' });
		const showChanges = this.showChanges && !current;
		const toggle = tools.createEl('button', { cls: 'tether-history-toggle' + (showChanges ? ' is-on' : ''),
			attr: { type: 'button', role: 'switch', 'aria-checked': String(showChanges), 'aria-label': 'Show changes compared with current Drive version' } });
		toggle.createEl('span', { text: 'Show changes' });
		toggle.createEl('span', { cls: 'tether-history-switch-track', attr: { 'aria-hidden': 'true' } });
		toggle.disabled = this.busy || current || this.preview === undefined || this.currentText === undefined;
		toggle.addEventListener('click', () => {
			if (toggle.disabled) return;
			this.showChanges = !showChanges;
			this.render();
			this.contentEl.querySelector<HTMLButtonElement>('.tether-history-toggle')?.focus();
		});
		this.button(tools, 'Copy text', () => this.copyText(), false, this.preview === undefined);
		if (revision && !current) {
			this.button(tools, 'Save a copy', () => { this.confirmation = 'copy'; this.render(); }, false, !this.loaded || !!this.confirmation);
			this.button(tools, 'Restore', () => { this.confirmation = 'restore'; this.render(); }, true, !this.loaded || !this.snapshot?.localHash || this.preview === undefined || !/\.md$/i.test(this.path) || !!this.confirmation);
		}
		const panel = main.createDiv({ cls: 'tether-history-panel' });
		if (this.message) panel.createEl('p', { cls: 'tether-history-error', text: this.message });
		if (this.success) panel.createEl('p', { cls: 'tether-history-success', text: this.success });
		if (this.busy) panel.createEl('p', { cls: 'tether-history-muted', text: 'Loading version...' });
		if (!this.snapshot || !revision) return;
		if (this.confirmation) {
			const asCopy = this.confirmation === 'copy';
			const box = panel.createDiv({ cls: 'tether-history-confirm' });
			box.createEl('p', { text: asCopy ? 'Create a separate file with the older content. The current file will not be replaced.' :
					'Replace this note with the older content? The current Drive revision will first be kept permanently. If either copy changed during review, Tether will stop instead of overwriting it.' });
			const confirm = box.createDiv({ cls: 'tether-history-actions' });
			this.button(confirm, 'Cancel', () => { this.confirmation = undefined; this.render(); });
			this.button(confirm, asCopy ? 'Save copy' : 'Restore version', () => this.restore(asCopy), true);
		}
		if (!canDownload(revision)) {
			panel.createEl('p', { text: 'In-app version downloads are limited to 8 MiB to keep your device responsive. Use Manage versions in Google Drive to inspect retention.' });
			return;
		}
		if (!this.loaded) {
			if (this.busy || this.confirmation) return;
			if (current) {
				panel.createEl('p', { text: this.currentError || 'Current version preview is unavailable.' });
				this.button(panel, 'Retry preview', () => this.task(() => this.loadCurrent()));
			} else {
				if (revision.keepForever || this.autoKeep) {
					panel.createEl('p', { text: 'Open this Drive version to view its content.' });
					this.button(panel, 'Retry preview', () => this.openVersion(!revision.keepForever), true);
				} else {
					const offer = panel.createDiv({ cls: 'tether-history-confirm' });
					offer.createEl('strong', { text: 'Preview older version' });
					offer.createEl('p', { text: 'Drive requires an older version to be kept permanently before it can be opened. Kept versions use Drive storage, are limited to 200 per file and cannot be unpinned. Tether never creates a local preview file. Close or change the selected version to discard the preview.' });
					const choices = offer.createDiv({ cls: 'tether-history-actions' });
					if (this.actions.setAutoKeep) this.button(choices, 'Always open on selection', () => this.changeAutoKeep(true, true), true);
					this.button(choices, 'Preview once', () => this.openVersion(true));
				}
			}
			return;
		}
		// Successful authentication needs no banner. Only surface the meaningful
		// exception: a readable older revision of a currently encrypted file.
		if (!current && this.previewProtection === 'readable' && this.snapshot.file.properties?.[ENCRYPTED_HEADER_PROPERTY])
			panel.createEl('p', { cls: 'tether-history-muted', text: 'Historical version stored without Tether encryption.' });
		if (this.showChanges && !current && this.preview !== undefined && this.currentText !== undefined) this.renderComparison(panel);
		else if (this.preview !== undefined) this.renderText(panel, this.preview);
		else if (this.picture) panel.createEl('img', { cls: 'tether-history-image', attr: { src: this.picture, alt: 'Selected version of ' + this.path } });
		else panel.createEl('p', { text: current ? 'A preview is not available for this file type.' : 'Version verified. Save a separate copy to open this file type.' });
		if (!current && this.preview !== undefined && this.currentText === undefined) panel.createEl('p', { cls: 'tether-history-muted', text: 'Comparison unavailable: ' + (this.currentError || 'The current Drive version could not be previewed.') });
		if (!current && /\.md$/i.test(this.path) && !this.snapshot.localHash) panel.createEl('p', { cls: 'tether-history-muted', text: 'Sync the current note and refresh to enable safe replacement.' });
	}
}
