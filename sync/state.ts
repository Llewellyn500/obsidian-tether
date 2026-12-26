import { normalizePath } from 'obsidian';

export const ROOT = '__VAULT_ROOT__';
export const isHiddenSyncPath = (path: string) => path.split('/').some(segment => segment.startsWith('.'));
export type RemoteRetry = { id: string; path: string; after?: number };
export interface SyncEntry {
	driveId: string;
	lastSyncedMtime: number;
	remoteMtime: string;
	etag: string; // The agreed SHA-256. Older releases stored an empty string here.
	localCtime?: number;
	localSize?: number;
	pendingCreate?: boolean;
	changeToken?: string;
	remoteRetries?: RemoteRetry[];
	pushedFrom?: string;
	upload?: { base: string; hash: string };
	transfer?: { url: string; hash: string; base: string; size: number; parent: string; name: string };
	preserved?: string[];
	revision?: string;
	folder?: boolean;
	deletedAt?: number;
	lastSuccess?: string;
	protocol?: string;
	remoteName?: string;
}

export type ConflictDecision = { choice: 'local' | 'remote' | 'merged'; conflict: { path: string; originalPath: string; timestamp: string; revision: string; hash: string; baseHash?: string }; draft?: string };

export interface Operation {
	review?: ConflictDecision;
	kind: 'write' | 'delete' | 'move';
	retry?: boolean;
	from?: string;
	id?: string;
	folder?: boolean;
}

export type SyncState = Record<string, SyncEntry>;
type Delta = {
	files: [string, SyncEntry | null][];
	queue: [string, Operation | null][];
};

export class StateManager {
	state: SyncState = Object.create(null);
	readonly pending = new Map<string, Operation>();
	readonly paths = new Map<string, string>();
	private dirty = new Set<string>();
	private changedOps = new Set<string>();
	private lastSavedAt = 0;
	private journalSize = 0;
	private repairTail = false;
	private saveTail: Promise<void> = Promise.resolve();

	constructor(public plugin: any) {}

	getStatePath(): string {
		return normalizePath(`${this.plugin.app.vault.configDir || '.obsidian'}/gdrive-sync.json`);
	}

	get localDir(): string {
		return normalizePath(`${this.plugin.app.vault.configDir || '.obsidian'}/.cache/tether`);
	}

	private get adapter() {
		return this.plugin.app.vault.adapter;
	}

	async load() {
		await this.saveTail;
		const path = this.getStatePath();
		const backup = path + '.tether-backup';
		const adapter = this.adapter;
		if (!(await adapter.exists(path)) && await adapter.exists(backup)) await adapter.rename(backup, path);
		const data = await adapter.exists(path) ? await adapter.read(path) : '{}';
		const parsed = JSON.parse(data);
		if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
			throw new Error('Invalid Tether state. Restore the last state backup before syncing.');
		}
		this.state = Object.assign(Object.create(null), parsed);
		this.pending.clear();
		const saved = this.state[ROOT] as (SyncEntry & { queue?: [string, Operation][] }) | undefined;
		for (const [key, value] of saved?.queue ?? []) this.pending.set(key, value);
		if (saved) delete saved.queue;
		const journal = path + '.journal';
		if (await adapter.exists(journal)) {
			const log: string = await adapter.read(journal);
			const complete = log.slice(0, log.lastIndexOf('\n') + 1);
			for (const line of complete.split('\n')) {
				if (!line) continue;
				const delta: Delta = JSON.parse(line);
				for (const [key, value] of delta.files) {
					if (value) this.state[key] = value;
					else delete this.state[key];
				}
				for (const [key, value] of delta.queue) {
					if (value) this.pending.set(key, value);
					else this.pending.delete(key);
				}
			}
			this.journalSize = complete.length;
			if (complete.length !== log.length) await adapter.write(journal, complete);
		}
		this.paths.clear();
		for (const key in this.state) {
			const item = this.state[key];
			if (!item?.driveId || typeof item.driveId !== 'string') throw new Error('Damaged Tether index. Restore a state backup.');
			this.paths.set(item.driveId, key === ROOT ? '' : key);
		}
		this.dirty.clear();
		this.changedOps.clear();
		this.lastSavedAt = Date.now();
	}

	// A single ordered journal covers both operations and their acknowledgements.
	// Replaying a frame twice after a crash during compaction is idempotent.
	save() {
		const task = this.saveTail.then(() => this.flush());
		this.saveTail = task.catch(() => {});
		return task;
	}

	private async flush() {
		if (!this.hasUnsavedChanges()) return;
		const files = this.dirty;
		const ops = this.changedOps;
		this.dirty = new Set();
		this.changedOps = new Set();
		const path = this.getStatePath();
		const journal = path + '.journal';
		const adapter = this.adapter;
		try {
			if (adapter.append) {
				if (this.repairTail && await adapter.exists(journal)) {
					const log = await adapter.read(journal);
					const complete = log.slice(0, log.lastIndexOf('\n') + 1);
					if (complete.length !== log.length) await adapter.write(journal, complete);
					this.journalSize = complete.length;
				}
				const delta: Delta = {
					files: Array.from(files, key => [key, this.get(key) ?? null]),
					queue: Array.from(ops, key => [key, this.pending.get(key) ?? null])
				};
				const line = JSON.stringify(delta) + '\n';
				this.repairTail = true;
				await adapter.append(journal, line);
				this.repairTail = false;
				this.journalSize += line.length;
			}
			if (!adapter.append || (!this.hasUnsavedChanges() && this.journalSize >= 1024 * 1024 && (this.get(ROOT) || !this.pending.size))) {
				const snapshot = { ...this.state };
				if (snapshot[ROOT] && this.pending.size) {
					Object.assign(snapshot, { [ROOT]: { ...snapshot[ROOT], queue: Array.from(this.pending) } });
				} else if (this.pending.size) {
					throw new Error('Link a Drive folder before compacting the queue.');
				}
				const temp = path + '.tether-part';
				const backup = path + '.tether-backup';
				await adapter.write(temp, JSON.stringify(snapshot));
				if (await adapter.exists(path)) {
					if (await adapter.exists(backup)) await adapter.remove(backup);
					await adapter.rename(path, backup);
				}
				await adapter.rename(temp, path);
				if (await adapter.exists(journal)) await adapter.remove(journal);
				this.journalSize = 0;
			}
			this.lastSavedAt = Date.now();
		} catch (error) {
			for (const key of files) this.dirty.add(key);
			for (const key of ops) this.changedOps.add(key);
			throw error;
		}
	}

	shouldSave(changeLimit: number, maxAgeMs: number): boolean {
		return this.hasUnsavedChanges() && (this.dirty.size + this.changedOps.size >= changeLimit ||
			Date.now() - this.lastSavedAt >= maxAgeMs);
	}

	hasUnsavedChanges() {
		return this.dirty.size + this.changedOps.size > 0;
	}

	get(path: string): SyncEntry | undefined { return this.state[path]; }

	set(path: string, entry: SyncEntry) {
		const previous = this.get(path);
		if (previous && JSON.stringify(previous) === JSON.stringify(entry)) return;
		if (previous) this.paths.delete(previous.driveId);
		this.state[path] = entry;
		this.paths.set(entry.driveId, path === ROOT ? '' : path);
		this.dirty.add(path);
	}

	remove(path: string) {
		const previous = this.get(path);
		if (!previous) return;
		this.paths.delete(previous.driveId);
		delete this.state[path];
		this.dirty.add(path);
	}

	move(from: string, to: string) {
		if (from === to) return;
		const paths = this.get(from)?.folder ? Object.keys(this.state).filter(p => p === from || p.startsWith(from + '/')) : [from];
		for (const path of paths) {
			const other = this.get(to + path.slice(from.length));
			if (other && !other.deletedAt) throw new Error(`A synced item already exists at ${to}.`);
		}
		for (const path of paths) {
			const entry = this.get(path);
			if (!entry) continue;
			this.remove(path);
			this.set(to + path.slice(from.length), entry);
		}
	}

	// A parent can already have its new name in Obsidian while its children
	// are still indexed under the old Drive path. Use the nearest queued move.
	private indexedPath(path: string) {
		for (let slash = path.lastIndexOf('/'); slash > 0; slash = path.lastIndexOf('/', slash - 1)) {
			const parent = this.pending.get(path.slice(0, slash));
			if (parent?.kind !== 'move' || !parent.folder || !parent.id) continue;
			const original = this.paths.get(parent.id);
			if (original) return original + path.slice(slash);
		}
		return path;
	}

	queue(path: string, op: Operation) {
		const source = op.from || path;
		const previous = this.pending.get(source);
		const from = previous?.from || this.indexedPath(source);
		const id = previous?.id || this.get(from)?.driveId;
		if (op.kind === 'delete' && !id && !previous) return Promise.resolve();
		if (op.kind === 'move') {
			// Obsidian can emit a second rename for each descendant after
			// the parent event has already relocated its queued operation.
			if (source !== path && !previous && (this.indexedPath(path) === source ||
				(!id && this.pending.get(path)?.kind === 'move'))) return Promise.resolve();
			this.ack(source, previous);
			if (op.folder) {
				for (const [key, child] of Array.from(this.pending)) {
					if (!key.startsWith(source + '/')) continue;
					this.ack(key, child);
					this.pending.set(path + key.slice(source.length), { ...child, review: undefined });
					this.changedOps.add(path + key.slice(source.length));
				}
			}
		}
		if (op.kind === 'write' && previous?.kind === 'move') op = { ...previous };
		else if (op.kind === 'write' || (op.kind === 'move' && (!id || from === path))) op = { kind: 'write', folder: op.folder, id, retry: op.retry, review: op.review ?? (op.kind === 'write' ? previous?.review : undefined) };
		else op = { ...op, from, id };
		this.pending.set(path, op);
		this.changedOps.add(path);
		const saved = this.save();
		if (!op.review) return saved;
		return saved.catch(error => {
			if (this.pending.get(path) === op) {
				if (previous) this.pending.set(path, previous);
				else this.pending.delete(path);
				this.changedOps.add(path);
			}
			throw error;
		});
	}

	async clearReview(path: string, review: ConflictDecision) {
		const op = this.pending.get(path);
		if (op?.review !== review) return;
		this.pending.set(path, { ...op, review: undefined });
		this.changedOps.add(path);
		await this.save();
	}

	ack(path: string, op?: Operation) {
		if (!op || this.pending.get(path) !== op) return;
		this.pending.delete(path);
		this.changedOps.add(path);
	}

	async archiveConnection() {
		await this.save();
		const adapter = this.adapter;
		const path = this.getStatePath();
		const files = [path, path + '.journal', path + '.tether-backup'];
		const existing: string[] = [];
		for (const file of files) if (await adapter.exists(file)) existing.push(file);
		if (!existing.length) return;
		const folder = this.localDir + '/connection-archive-' + Date.now();
		let parent = '';
		for (const part of folder.split('/')) {
			parent += (parent ? '/' : '') + part;
			if (!await adapter.exists(parent)) await adapter.mkdir(parent);
		}
		for (const file of existing) {
			const dest = folder + '/' + file.split('/').pop();
			if (typeof adapter.copy === 'function') await adapter.copy(file, dest);
			else await adapter.write(dest, await adapter.read(file));
		}
	}
	clear() {
		for (const key in this.state) this.remove(key);
		for (const [key, op] of this.pending) this.ack(key, op);
		this.journalSize = Infinity;
	}
}
