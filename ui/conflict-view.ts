import { ItemView, Notice, WorkspaceLeaf } from 'obsidian';
import type { SyncStats } from './sync-view';
import { isHiddenSyncPath } from '../sync/state';
import { openConflictFile } from './conflict-file-view';

export const VIEW_TYPE_CONFLICTS = 'tether-conflicts-view';
type Conflict = SyncStats['conflicts'][number];
export type ReviewChoice = 'local' | 'remote' | 'merged';
export type Review = { path: string; conflict: Conflict } | { path: string; driveId: string; revisions: string[] };

// Keep separate changed sections instead of colouring unchanged text between two edits.
// Comparison is display-only: neither note is modified.
interface ChangeSection { from: number[]; lines: string[][] }
const noteLines = (text: string) => text.split(/\r?\n/);
export function changedSections(local: string, remote: string, limit = 60): ChangeSection[] {
 const a = noteLines(local), b = noteLines(remote);
 let first = 0, endA = a.length, endB = b.length;
 while (first < endA && first < endB && a[first] === b[first]) first++;
 while (endA > first && endB > first && a[endA - 1] === b[endB - 1]) { endA--; endB--; }
 if (first === endA && first === endB) return [];
 const result: ChangeSection[] = [];
 let left = first, right = first;
 const gap = (i: number, j: number) => {
  if (left < i || right < j) result.push({from:[left + 1,right + 1],lines:[a.slice(left,i),b.slice(right,j)]});
  left = i + 1; right = j + 1;
 };
 const rows = endA - first, cols = endB - first;
 // Exact alignment for ordinary notes. Bound the work and allocations on mobile;
 // very large comparisons safely show the entire differing span instead.
 if (rows && cols && (rows + 1) * (cols + 1) <= 250_000) {
  const stride = cols + 1;
  const dp = new Uint32Array((rows + 1) * stride);
  for (let i = rows - 1; i >= 0; i--) for (let j = cols - 1; j >= 0; j--) {
   const k = i * stride + j;
   dp[k] = a[first+i] === b[first+j] ? 1 + dp[k + stride + 1] : Math.max(dp[k + stride],dp[k+1]);
  }
  let i = 0, j = 0;
  while (i < rows && j < cols && result.length < limit) {
   if (a[first+i] === b[first+j]) { gap(first+i,first+j); i++; j++; }
   else if (dp[(i+1)*stride+j] >= dp[i*stride+j+1]) i++;
   else j++;
  }
 } else if (rows && cols) {
  // Linear-memory anchors keep common sections in large notes without a
  // quadratic table. Ambiguous stretches remain together, never discarded.
  const unique = (lines: string[], end: number) => {
   const seen = new Map<string, number>();
   for (let i = first; i < end; i++) seen.set(lines[i], seen.has(lines[i]) ? -1 : i);
   return seen;
  };
  const localPositions = unique(a,endA), remotePositions = unique(b,endB);
  for (let i = first; i < endA && result.length < limit; i++) {
   const j = remotePositions.get(a[i]);
   if (localPositions.get(a[i]) === i && j !== undefined && j >= right) gap(i,j);
  }
 }
 gap(endA,endB);
 return result;
}

// A review draft, not an automatic conflict resolution. Retain both versions
// of each differing section in device-then-Drive order and common text once.
// The user can edit the result before explicitly saving it.
function twoWayDraft(local: string, remote: string): string {
 if (!local || local === remote) return remote;
 if (!remote) return local;
 const lines = noteLines(local);
 const changes = changedSections(local,remote,Infinity);
 if (!changes.length) return local;
 const merged: string[] = [];
 let cursor = 0;
 for (const section of changes) {
  const start = section.from[0] - 1;
  for (let i = cursor; i < start; i++) merged.push(lines[i]);
  for (const line of section.lines[0]) merged.push(line);
  for (const line of section.lines[1]) merged.push(line);
  cursor = start + section.lines[0].length;
 }
 for (let i = cursor; i < lines.length; i++) merged.push(lines[i]);
 return merged.join(local.includes('\r\n') ? '\r\n' : '\n');
}

type ReviewEdit = { start: number; end: number; lines: string[]; side: 0 | 1 };

function reviewEdits(base: string, version: string, side: 0 | 1): ReviewEdit[] {
 const result: ReviewEdit[] = [];
 for (const section of changedSections(base,version,Infinity)) {
  const start = section.from[0]-1;
  const before=section.lines[0], after=section.lines[1];
  // Equal-length changes have a direct line correspondence. Split them so
  // independent edits on consecutive lines don't become false conflicts.
  if (before.length === after.length) {
   for (let i=0;i<before.length;i++) if (before[i]!==after[i]) result.push({start:start+i,end:start+i+1,lines:[after[i]],side});
  } else result.push({start,end:start+before.length,lines:after,side});
 }
 return result;
}

export function reviewMerge(base: string, local: string, remote: string): {draft:string; conflicts:ChangeSection[]} {
 const original=noteLines(base);
 const edits=[...reviewEdits(base,local,0),...reviewEdits(base,remote,1)];
 edits.sort((a,b)=>a.start-b.start || a.end-b.end || a.side-b.side);
 const output:string[]=[];
 const conflicts:ChangeSection[]=[];
 let cursor=0;
 const offsets=[0,0];
 let at=0;
 const append=(target:string[],source:string[],start=0,end=source.length)=>{for(let i=start;i<end;i++) target.push(source[i]);};
 while(at<edits.length) {
  const first=edits[at++];
  const group=[first];
  const start=first.start;
  let end=first.end;
  // Half-open ranges: an insertion next to an edited line is independent;
  // two insertions at the same location or overlapping replacements conflict.
  while(at<edits.length) {
   const next=edits[at];
   if (!(next.start<end || (start===end && next.start===start && next.end===start))) break;
   group.push(next); end=Math.max(end,next.end); at++;
  }
  append(output,original,cursor,start);
  const variants=[0,1].map(side=>{
   const text:string[]=[]; let pos=start;
   for(const edit of group) if(edit.side===side) {
    append(text,original,pos,edit.start); append(text,edit.lines); pos=edit.end;
   }
   append(text,original,pos,end);
   return text;
  });
  const has=[0,1].map(side=>group.some(edit=>edit.side===side));
  const equal=variants[0].length===variants[1].length && variants[0].every((line,i)=>line===variants[1][i]);
  if (has[0] && has[1] && !equal) {
   conflicts.push({from:[start+offsets[0]+1,start+offsets[1]+1],lines:variants});
   // Keep both differing versions, device first. Identical lines within a
   // complex overlapping block appear once wherever alignment is known.
   if (!variants[0].length) append(output,variants[1]);
   else if (!variants[1].length) append(output,variants[0]);
   else append(output,noteLines(twoWayDraft(variants[0].join('\n'),variants[1].join('\n'))));
  } else append(output,has[0]?variants[0]:variants[1]);
  for(let side=0;side<2;side++) offsets[side]+=variants[side].length-(end-start);
  cursor=end;
 }
 append(output,original,cursor);
 return {draft:output.join(local.includes('\r\n')?'\r\n':'\n'),conflicts};
}

export function proposedMerge(local: string, remote: string, base?: string): string {
 return base === undefined ? twoWayDraft(local,remote) : reviewMerge(base,local,remote).draft;
}

function renderChanges(target: HTMLElement, sections: ChangeSection[], side: number, verifiedBase = false) {
 target.empty();
 if (!sections.length) {
  target.createEl('p',{text:verifiedBase ? 'No overlapping edits.' : 'No textual differences found.',cls:'tether-review-empty'});
  return;
 }
 for (const [index, section] of sections.entries()) {
  const lines = section.lines[side];
  const block = target.createDiv({cls:'tether-review-change' + (!lines.length ? ' is-absent' : '')});
  const from = section.from[side];
  const range = lines.length === 1 ? 'Line ' + from : lines.length > 1 ? 'Lines ' + from + '–' + (from + lines.length - 1) : 'No corresponding text';
  const title = block.createDiv({cls:'tether-review-change-label'});
  title.createEl('strong',{text:'Difference ' + (index+1)});
  title.createEl('span',{text:range});
  block.createDiv({cls:'tether-review-change-content',text:lines.length ? (lines.every(line=>line.length === 0) ? (lines.length === 1 ? '(Blank line)' : '('+lines.length+' blank lines)') : lines.join('\n')) : 'This section is not present in this version.'});
 }
}

export class ConflictView extends ItemView {
	private reviews = new Map<string, Review>();
	private drafts = new Map<string, string>();
	private selected = '';
	private currentKey = '';
	private generation = 0;
	private fileHeading?: HTMLElement;
	private message?: HTMLElement;
	private panel?: HTMLElement;
	private actions: HTMLButtonElement[] = [];
	private busy = false;
	private saving = false;
	private feedback = '';
	private waiting = new Map<string, string>();

	constructor(leaf: WorkspaceLeaf) { super(leaf); }
	getViewType() { return VIEW_TYPE_CONFLICTS; }
	getDisplayText() { return 'Tether conflicts'; }
	getIcon() { return 'git-merge'; }
	private get plugin() { return (this.app as any).plugins.getPlugin('tether'); }

	async onOpen() {
		const container = this.containerEl.children[1] as HTMLElement;
		container.empty();
		container.addClass('tether-conflict-workspace');
		const body = container.createDiv({ cls: 'tether-review' });
		this.fileHeading = body.createDiv({ cls: 'tether-review-header' });
		this.message = body.createEl('p', { cls: 'tether-review-status', attr: { role: 'status' } });
		this.panel = body.createDiv({ cls: 'tether-review-panel' });
		this.currentKey = '';
		this.updateStats(this.plugin?.syncEngine?.stats || {});
	}

	async onClose() {
		this.generation++;
		this.panel = undefined;
		this.fileHeading = undefined;
		this.message = undefined;
		this.actions = [];
		this.drafts.clear();
		this.reviews.clear();
		this.waiting.clear();
	}

	updateStats(stats: Partial<SyncStats>) {
		if (!this.panel) return;
		const plugin = this.plugin;
		this.busy = !!plugin?.isSyncing || stats.status === 'Syncing';
		// A new pass starts with empty engine arrays. Keep the last review
		// available until the pass confirms which files are still unresolved.
		const incomplete = this.busy || stats.failed || stats.status === 'Offline' || stats.status === 'Stopped' || stats.status === 'Session expired';
		const incoming = incomplete ? new Map(this.reviews) : new Map<string, Review>();
		if (!incomplete) this.waiting.clear();
		for (const conflict of stats.conflicts ?? []) {
			if (isHiddenSyncPath(conflict.originalPath)) continue;
			incoming.set(conflict.originalPath, { path: conflict.originalPath, conflict });
			this.waiting.delete(conflict.originalPath);
		}
		for (const item of stats.deferred ?? []) {
			if (isHiddenSyncPath(item.path)) continue;
			const entry = plugin?.stateManager?.get(item.path);
			if (entry?.preserved?.length) {
				incoming.set(item.path, { path: item.path, driveId: entry.driveId, revisions: entry.preserved });
			} else {
				const review = this.reviews.get(item.path);
				if (review && 'conflict' in review) {
					incoming.set(item.path, review);
					this.waiting.set(item.path, item.reason);
				}
			}
		}
		for (const [path, op] of plugin?.stateManager?.pending ?? []) {
			if (!op.review) continue;
			incoming.delete(path);
			this.waiting.delete(path);
		}
		const changed = incoming.size !== this.reviews.size || [...incoming.keys()].some(path => !this.reviews.has(path));
		const previousIndex = [...this.reviews.keys()].indexOf(this.selected);
		this.reviews = incoming;
		if (changed && !this.saving && incoming.size && !this.selected) this.feedback = '';
		if (!incoming.has(this.selected)) {
			const remaining = [...incoming.keys()];
			this.selected = remaining[Math.min(Math.max(0, previousIndex), remaining.length - 1)] || '';
			(this.containerEl.children[1] as HTMLElement).scrollTop = 0;
		}
		if (changed || !this.currentKey) this.renderNavigation();
		this.showSelected();
	}

	private renderNavigation() {
		const nav = this.fileHeading!;
		nav.empty();
		if (!this.selected) return;
		const slash = this.selected.lastIndexOf('/');
		const title = nav.createDiv({ cls: 'tether-review-filename' });
		title.createEl('h2', { text: this.selected.slice(slash + 1) });
		if (slash >= 0) title.createEl('p', { text: this.selected.slice(0, slash), cls: 'tether-muted' });
		if (this.reviews.size < 2) return;
		const paths = [...this.reviews.keys()];
		const label = nav.createEl('label', { cls: 'tether-review-picker' });
		label.createEl('span', { text: (paths.indexOf(this.selected) + 1) + ' of ' + paths.length, attr: { 'aria-live': 'polite' } });
		const select = label.createEl('select', { attr: { 'aria-label': 'Choose a conflict' } });
		for (const path of paths) select.createEl('option', { text: path, value: path });
		select.value = this.selected;
		select.disabled = this.saving;
		select.addEventListener('change', () => {
			if (this.saving || !this.reviews.has(select.value)) return;
			this.feedback = '';
			this.selected = select.value;
			this.renderNavigation();
			this.showSelected();
			(this.containerEl.children[1] as HTMLElement).scrollTop = 0;
		});
	}

	private showSelected() {
		const panel = this.panel!;
		const review = this.reviews.get(this.selected);
		const checking = this.busy && this.currentKey !== 'empty' && !this.feedback;
		const key = review ? JSON.stringify(review) : checking ? 'checking' : 'empty';
		const message = this.message!;
		const queued = [...(this.plugin?.stateManager?.pending?.values() ?? [])].filter(op => op.review).length;
		const queueHint = queued ? queued + (queued === 1 ? ' choice saved; waiting to apply.' : ' choices saved; waiting to apply.') + ' Check the Tether sidebar for progress.' : '';
		const hint = [this.feedback, queueHint].filter(Boolean).join(' ') || (review && (this.waiting.get(this.selected) || 'Choose a copy to keep. Your choice is saved before moving to the next file.'));
		message.hidden = !hint;
		if (hint && message.textContent !== hint) message.setText(hint);
		for (const button of this.actions) button.disabled = this.saving;
		// A transfer update or a newly discovered conflict must never replace
		// the editor the user is typing in, or restart a pending preview read.
		if (key === this.currentKey) return;
		this.currentKey = key;
		const generation = ++this.generation;
		panel.empty();
		this.actions = [];
		if (!review) {
			panel.createEl('h3', { text: checking ? 'Checking for conflicts…' : 'No conflicts to review' });
			panel.createEl('p', { cls: 'tether-muted', text: checking
				? 'Files will appear here as Tether finds them.' : 'New conflicts will appear here automatically.' });
			if (!checking) panel.createEl('button', { text: 'Sync now' }).onClickEvent(() => this.plugin?.manualSync());
		} else if ('driveId' in review) {
			panel.createEl('p', { text: 'Two uploads overlapped. In Drive, open Manage versions and save any copies you need.' });
			panel.createEl('a', { text: 'Open in Drive', href: 'https://drive.google.com/open?id=' + encodeURIComponent(review.driveId), cls: 'external-link' });
			this.action(panel, 'I reviewed the versions', () => this.save(review, key));
		} else {
			void this.compare(panel, review, generation, key);
		}
	}

	private action(parent: HTMLElement, label: string, run: () => Promise<void>) {
		const button = parent.createEl('button', { text: label, cls: 'tether-review-action' });
		button.disabled = this.saving;
		button.onClickEvent(async () => {
			if (this.saving || button.disabled) return;
			button.setText('Saving…');
			try { await run(); }
			finally { button.setText(label); }
		});
		this.actions.push(button);
	}

	private async save(review: Review, key: string, choice?: ReviewChoice, draft?: string) {
		const plugin = this.plugin;
		if (!plugin || this.saving || this.currentKey !== key) return;
		if ('driveId' in review && !window.confirm('Have you saved the versions you want to keep from Google Drive?')) return;
		this.saving = true;
		const name = review.path.split('/').pop() || review.path;
		this.feedback = 'Saving your choice…';
		this.renderNavigation();
		this.showSelected();
		new Notice(this.feedback);
		try {
			const result = await plugin.applyConflictReview(review, choice, draft, () => {
				this.feedback = 'Saving your choice…';
				if (this.panel) this.showSelected();
			});
			this.drafts.delete(key);
			this.feedback = name + ': ' + (result.startsWith('Choice saved') ? 'Choice saved.' : result);
			new Notice(this.feedback);
		} catch (error) {
			this.feedback = error instanceof Error ? error.message : String(error);
			new Notice(this.feedback);
		} finally {
			this.saving = false;
			if (this.panel) {
				this.updateStats(plugin.syncEngine?.stats || {});
				this.renderNavigation();
				this.showSelected();
			}
		}
	}

	private async openFile(path: string, source: 'device' | 'drive', name: string) {
		try { await openConflictFile(this.app,path,source,name); }
		catch { new Notice('Could not open this copy.'); }
	}

	private async compare(panel: HTMLElement, review: Review & { conflict: Conflict }, generation: number, key: string) {
		const paths = [review.path, review.conflict.path];
		const markdown = /\.md$/i.test(review.path);
		const tabs = panel.createDiv({ cls: 'tether-review-tabs' });
		tabs.hidden = true;
		const comparisonHint = panel.createEl('p', { cls: 'tether-review-comparison-hint' });
		comparisonHint.hidden = true;
		const copies = panel.createDiv({ cls: 'tether-review-copies' });
		const texts = ['This device', 'Google Drive'].map((label, i) => {
			const copy = copies.createEl('section', { cls: 'tether-review-copy ' + (i === 0 ? 'tether-review-device' : 'tether-review-drive') });
			const row = copy.createDiv({ cls: 'tether-review-source' });
			row.createEl('h3', { text: label });
			row.createEl('button', { text: 'Open', attr: { 'aria-label': 'Open ' + label + ' copy' } })
				.onClickEvent(() => this.openFile(paths[i], i===0?'device':'drive',review.path.split('/').pop() || review.path));
			return copy.createDiv({ cls: 'tether-review-text', text: markdown ? 'Loading…' : 'Open the file to compare.' });
		});
		const choiceSection = panel.createDiv({cls:'tether-review-resolution'});
		choiceSection.createEl('h3',{text:'Choose which copy to keep'});
		choiceSection.createEl('p',{text:markdown ? 'This keeps the entire chosen note.' : 'This keeps the entire chosen file.',cls:'tether-muted'});
		const choices = choiceSection.createDiv({ cls: 'tether-review-choices' });
		this.action(choices, 'Keep device copy', () => this.save(review, key, 'local'));
		this.action(choices, 'Keep Drive copy', () => this.save(review, key, 'remote'));
		if (!markdown) return;
		const adapter = this.app.vault.adapter;
		let notes: string[];
		try {
			const stats = await Promise.all(paths.map(path => adapter.stat(path)));
			if (generation !== this.generation) return;
			if (stats.some(stat => !stat || stat.size > 512 * 1024)) {
				texts.forEach(text => text.setText('Open the note to compare.'));
				return;
			}
			notes = await Promise.all(paths.map(path => adapter.read(path)));
		} catch {
			if (generation === this.generation) texts.forEach(text => text.setText('Preview unavailable. Open the note to compare.'));
			return;
		}
		if (generation !== this.generation) return;
		const base = await this.plugin?.syncEngine?.readConflictBase?.(review.conflict);
		if (generation !== this.generation) return;
		const reviewed = typeof base === 'string' ? reviewMerge(base,notes[0],notes[1]) : undefined;
		const changes = reviewed ? reviewed.conflicts : changedSections(notes[0], notes[1]);
		const editor = panel.createDiv({ cls: 'tether-review-editor' });
		editor.createEl('p', { cls: 'tether-muted', text: reviewed ? 'Non-conflicting edits are combined in place. Conflicting Drive text follows device text. Review before saving.' : 'No common saved version is available. Both differing copies are kept in this draft. Review before saving.' });
		const draft = editor.createEl('textarea', { attr: { 'aria-label': 'Merged note' } });
		draft.value = this.drafts.get(key) ?? (reviewed ? reviewed.draft : proposedMerge(notes[0], notes[1]));
		draft.addEventListener('input', () => this.drafts.set(key, draft.value));
		this.action(editor, 'Save merged note', () => this.save(review, key, 'merged', draft.value));
		const buttons = ['Changes', 'Full notes', 'Merge'].map((label, i) => {
			const button = tabs.createEl('button', { text: label });
			button.onClickEvent(() => show(i));
			return button;
		});
		const show = (index: number) => {
			buttons.forEach((button, i) => button.setAttribute('aria-pressed', String(index === i)));
			editor.hidden = index !== 2;
			choiceSection.hidden = copies.hidden = !editor.hidden;
			comparisonHint.hidden = !editor.hidden;
			if (editor.hidden) {
				comparisonHint.setText(index === 0 ? (reviewed ? 'Only overlapping edits are shown.' : 'No common saved version. Compare the differences in both copies.') : 'Both notes in full (Markdown source).');
				texts.forEach((text, i) => {
					text.empty();
					if (index === 0) renderChanges(text, changes, i, !!reviewed);
					else text.createDiv({cls:'tether-review-full-note',text:notes[i] || 'Empty note'});
				});
			}
		};
		tabs.hidden = false;
		show(this.drafts.has(key) ? 2 : 0);
	}
}
