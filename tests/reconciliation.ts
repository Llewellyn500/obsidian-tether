import GoogleDriveSyncPlugin from '../main';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mergeMarkdown } from '../sync/merge';
import { proposedMerge } from '../ui/conflict-view';
import { digest } from '../sync/content';
import { DriveFile, GoogleDriveApiError, GoogleDriveClient } from '../sync/gdrive';
import { ROOT } from '../sync/state';
import { disposableVault } from './vault';
import { Platform, TFile } from 'obsidian';
import { localContent } from '../sync/content';
import { SyncEngine } from '../sync/engine';
import { cloudCheckDelay, DEFAULT_CLOUD_CHECK_MINUTES, LOCAL_CHANGE_DEBOUNCE_MS, fileConcurrency } from '../sync/scheduling';

const folder = 'application/vnd.google-apps.folder';
const encode = (text: string) => new TextEncoder().encode(text).buffer;
const missing = () => new GoogleDriveApiError(404, 'missing');

class Drive {
	files = new Map<string, DriveFile>();
	bytes = new Map<string, ArrayBuffer>();
	events: string[] = [];
	next = 0;
	interrupt = '';
	invalid = false;
	async getStartPageToken() { return String(this.events.length); }
	async listChangesPage(token: string) {
		if (this.invalid) {
			this.invalid = false;
			throw new GoogleDriveApiError(410, 'expired');
		}
		const changes = [...new Set(this.events.slice(Number(token)))].map(fileId =>
			({ fileId, file: this.files.get(fileId), removed: !this.files.has(fileId) }));
		return { changes, newStartPageToken: await this.getStartPageToken() };
	}
	async generateFileId() { return 'id' + (++this.next); }
	async getFile(id: string) {
		if (!this.files.has(id)) throw missing();
		return this.files.get(id)!;
	}
	async listFiles(parent: string) {
		return [...this.files.values()].filter(f => f.parents?.includes(parent) && !f.trashed);
	}
	async listFolders(parent: string) { return (await this.listFiles(parent)).filter(f => f.mimeType === folder); }
	async createFolder(name: string, parent: string, id: string) {
		assert.ok(!this.files.has(id));
		return this.set({ id, name, parents: [parent], mimeType: folder, modifiedTime: '2026-01-01' });
	}
	set(file: DriveFile) {
		this.files.set(file.id, file);
		this.events.push(file.id);
		return file;
	}
	async patchFile(id: string, metadata: Partial<DriveFile>) { return this.set({ ...await this.getFile(id), ...metadata }); }
	async renameFile(id: string, name: string) { return this.patchFile(id, { name }); }
	async moveFile(id: string, _from: string, to: string, name: string) { return this.patchFile(id, { parents: [to], name }); }
	async trashFile(id: string) { await this.patchFile(id, { trashed: true }); }
	async downloadFile(id: string) { return this.bytes.get(id)!; }
	async preserveIntervening() { return []; }
	async uploadFile(name: string, parent: string, bytes: ArrayBuffer, mimeType: string, _progress: unknown, id: string) {
		assert.ok(!this.files.has(id));
		return this.commit({ id, name, parents: [parent], mimeType, modifiedTime: '2026-01-01' }, bytes);
	}
	async updateFile(id: string, bytes: ArrayBuffer, _mime: string, _progress: unknown, base: string) {
		const current = await this.getFile(id);
		assert.equal(current.headRevisionId, base);
		return this.commit({ ...current, properties: { tetherBaseRevision: base } }, bytes);
	}
	commit(file: DriveFile, bytes: ArrayBuffer) {
		this.bytes.set(file.id, bytes);
		const written = this.set({ ...file, headRevisionId: 'rev' + this.events.length, size: String(bytes.byteLength), sha256Checksum: digest(bytes) });
		if (this.interrupt === file.name) {
			this.interrupt = '';
			throw new Error('lost response');
		}
		return written;
	}
}

async function pair(t: import('node:test').TestContext, text = 'top\nmiddle\nbottom\n') {
	const drive = new Drive();
	const create = () => disposableVault(drive as unknown as GoogleDriveClient, 'parent');
	const a = await create(), b = await create();
	t.after(async () => { await a.cleanup(); await b.cleanup(); });
	const left = await a.restart(), right = await b.restart();
	await a.adapter.write('Note.md', text);
	await left.sync();
	await right.sync();
	assert.equal(await b.adapter.read('Note.md'), text);
	const id = left.stateManager.get('Note.md')!.driveId;
	return { drive, a, b, left, right, id };
}

test('Markdown merges separate edits, keeps line endings and rejects ambiguous and binary input', () => {
	assert.equal(mergeMarkdown('a\r\nb\r\nc', 'A\r\nb\r\nc', 'a\r\nb\r\nC'), 'A\r\nb\r\nC');
	assert.equal(mergeMarkdown('a\nb\nc\n', 'b\nc\n', 'a\nb\nc\nd\n'), 'b\nc\nd\n');
	assert.equal(mergeMarkdown('x\nx\n', 'a\nx\n', 'b\nx\n'), null);
	assert.equal(mergeMarkdown('a\n', 'A\na\n', 'B\na\n'), null);
	assert.equal(mergeMarkdown('a\0b', 'x\0b', 'a\0c'), null);
});

test('deleting or inserting a repeated line never guesses which copy was edited', () => {
	const base = 'Top\nx\nx\nBottom\n';
	for (const changed of ['Top\nX\nx\nBottom\n', 'Top\nx\nX\nBottom\n']) {
		for (const resized of ['Top\nx\nBottom\n', 'Top\nx\nx\nx\nBottom\n']) {
			assert.equal(mergeMarkdown(base, resized, changed), null);
			assert.equal(mergeMarkdown(base, changed, resized), null);
		}
	}
	assert.equal(mergeMarkdown(base, 'Top\nx\nBottom\n', 'Top\nx\nx\nDone\n'), 'Top\nx\nDone\n');
	assert.equal(mergeMarkdown('x\nx', 'x', 'x\nX'), null);
	assert.equal(mergeMarkdown('x\r\nx', 'X\r\nx', 'x'), null);
});

test('ambiguous checklist edits preserve both notes and remain reviewable after restart', async t => {
	const task = '- [ ] Call client\n';
	const { a, b, left, right } = await pair(t, task + task);
	const checked = '- [x] Call client\n' + task;
	await a.adapter.write('Note.md', checked);
	await b.adapter.write('Note.md', task);
	await left.queueChange('Note.md', { kind: 'write' });
	await right.queueChange('Note.md', { kind: 'write' });
	await left.sync();
	await right.sync();
	assert.equal(right.stats.status, 'Conflict');
	const resumed = await b.restart();
	await resumed.sync();
	assert.equal(resumed.stats.status, 'Conflict');
	assert.equal(await b.adapter.read('Note.md'), task);
	assert.equal(await b.adapter.read(resumed.stats.conflicts[0].path), checked);
	await resumed.resolveConflict(resumed.stats.conflicts[0], 'local');
	await resumed.sync();
	await left.sync();
	assert.equal(await a.adapter.read('Note.md'), task);
	assert.equal(resumed.stateManager.pending.size, 0);
	assert.equal((await b.adapter.list('')).files.filter(path=>path.includes('Tether recovery')).length,0);
});

test('an unresolved startup conflict does not repeat the local inventory on every app poll', async t => {
	const { a, b, left, right, drive } = await pair(t);
	await a.adapter.write('Note.md', 'local');
	await b.adapter.write('Note.md', 'remote');
	await left.queueChange('Note.md', { kind: 'write' });
	await right.queueChange('Note.md', { kind: 'write' });
	await right.sync();
	const engine = await a.restart();
	const plugin: any = Object.assign(new GoogleDriveSyncPlugin(engine.app, { version: '2.0.0' } as any), {
		settings: { accessToken: 'test', folderId: 'parent', vaultRootId: engine.stateManager.get(ROOT)!.driveId },
		app: engine.app, stateManager: engine.stateManager, syncEngine: engine, client: drive, ensureValidSession: async () => true
	});
	let scans = 0;
	const list = a.adapter.list;
	a.adapter.list = async path => {
		if (!path) scans++;
		return list(path);
	};
	const poll = () => plugin.runSync('sync', { silent: true, revealStatus: false });
	await poll();
	assert.equal(engine.stats.status, 'Conflict');
	assert.equal(scans, 1);
	await poll();
	await poll();
	assert.equal(scans, 1);
	assert.equal(engine.stats.conflicts.length, 1);
	await a.adapter.write('Missed.md', 'found later');
	(engine as any).lastLocalScanAt -= 60 * 60 * 1000;
	await poll();
	assert.equal(scans, 2);
	assert.ok(engine.stateManager.get('Missed.md')?.etag);
});

test('offline edits merge after restart and a reviewed conflict converges on both clients', async t => {
	const { a, b, left, right } = await pair(t);
	await a.adapter.write('Note.md', 'A\nmiddle\nbottom\n');
	await b.adapter.write('Note.md', 'top\nmiddle\nB\n');
	await left.queueChange('Note.md', { kind: 'write' });
	await right.queueChange('Note.md', { kind: 'write' });
	await left.sync();
	const replay = await b.restart();
	await replay.sync();
	await left.sync();
	assert.equal(await a.adapter.read('Note.md'), 'A\nmiddle\nB\n');
	await a.adapter.write('Note.md', 'first\n');
	await b.adapter.write('Note.md', 'second\n');
	await left.queueChange('Note.md', { kind: 'write' });
	await replay.queueChange('Note.md', { kind: 'write' });
	await left.sync();
	await replay.sync();
	assert.equal(replay.stats.status, 'Conflict');
	assert.equal(await b.adapter.read(replay.stats.conflicts[0].path), 'first\n');
	const again = await b.restart();
	await again.sync();
	await again.resolveConflict(again.stats.conflicts[0], 'merged', 'first\nsecond\n');
	await again.sync();
	await left.sync();
	assert.equal(await a.adapter.read('Note.md'), 'first\nsecond\n');
	assert.equal(again.stateManager.pending.size, 0);
	assert.equal((await b.adapter.list('')).files.filter(path=>path.includes('Tether recovery')).length,0);
});

test('chained moves, a remote edit and a folder rename keep the original ID', async t => {
	const { a, b, left, right, id } = await pair(t);
	await a.adapter.mkdir('folder');
	await a.adapter.rename('Note.md', 'folder/new.md');
	await left.queueChange('draft.md', { kind: 'move', from: 'Note.md' });
	await left.queueChange('folder/new.md', { kind: 'move', from: 'draft.md' });
	await b.adapter.write('Note.md', 'remote');
	await right.queueChange('Note.md', { kind: 'write' });
	await right.sync();
	const resumed = await a.restart();
	await resumed.sync();
	assert.equal(await a.adapter.read('folder/new.md'), 'remote');
	await right.sync();
	await b.adapter.rename('folder', 'renamed');
	await right.queueChange('renamed', { kind: 'move', folder: true, from: 'folder' });
	await right.sync();
	await resumed.sync();
	assert.equal(resumed.stateManager.get('renamed/new.md')?.driveId, id);
	assert.equal(await a.adapter.read('renamed/new.md'), 'remote');
	assert.equal(await b.adapter.exists('Note.md'), false);
});

test('offline child and parent renames replay parent first, preserving both IDs across a restart', async t => {
	const { a, b, left, right, id, drive } = await pair(t);
	await a.adapter.mkdir('A');
	await a.adapter.rename('Note.md', 'A/N.md');
	await left.queueChange('A/N.md', { kind: 'move', from: 'Note.md' });
	await left.sync();
	await right.sync();
	const folderId = left.stateManager.get('A')!.driveId;
	await a.adapter.rename('A/N.md', 'A/X.md');
	await left.queueChange('A/X.md', { kind: 'move', from: 'A/N.md' });
	await a.adapter.rename('A', 'B');
	await left.queueChange('B', { kind: 'move', folder: true, from: 'A' });
	await left.queueChange('B/X.md', { kind: 'move', from: 'A/X.md' });
	await b.adapter.write('A/N.md', 'other device edit');
	await right.queueChange('A/N.md', { kind: 'write' });
	await right.sync();
	const resumed = await a.restart();
	await resumed.sync();
	await right.sync();
	for (const engine of [resumed, right]) {
		assert.equal(engine.stats.status, 'Synced');
		assert.equal(engine.stateManager.pending.size, 0);
		assert.equal(engine.stateManager.get('B')?.driveId, folderId);
		assert.equal(engine.stateManager.get('B/X.md')?.driveId, id);
	}
	for (const { adapter } of [a, b]) {
		assert.equal(await adapter.exists('A'), false);
		assert.equal(await adapter.read('B/X.md'), 'other device edit');
	}
	const files = await drive.listFiles(left.stateManager.get(ROOT)!.driveId);
	assert.deepEqual(files.filter(f => ['A', 'B'].includes(f.name)).map(f => f.id), [folderId]);
});

test('renames and deletions queued after a parent move still refer to the original children', async t => {
	const { a, b, left, right, id, drive } = await pair(t);
	await a.adapter.mkdir('A');
	await a.adapter.rename('Note.md', 'A/N.md');
	await left.queueChange('A/N.md', { kind: 'move', from: 'Note.md' });
	await a.adapter.write('A/Remove.md', 'obsolete');
	await left.queueChange('A/Remove.md', { kind: 'write' });
	await left.sync();
	await right.sync();
	const removedId = left.stateManager.get('A/Remove.md')!.driveId;
	await a.adapter.rename('A', 'B');
	await left.queueChange('B', { kind: 'move', folder: true, from: 'A' });
	await left.queueChange('B/N.md', { kind: 'move', from: 'A/N.md' });
	await left.queueChange('B/Remove.md', { kind: 'move', from: 'A/Remove.md' });
	await a.adapter.rename('B/N.md', 'B/X.md');
	await left.queueChange('B/X.md', { kind: 'move', from: 'B/N.md' });
	await a.adapter.trashLocal('B/Remove.md');
	await left.queueChange('B/Remove.md', { kind: 'delete' });
	const resumed = await a.restart();
	await resumed.sync();
	await right.sync();
	assert.equal(resumed.stats.status, 'Synced');
	assert.equal(right.stats.status, 'Synced');
	assert.equal(right.stateManager.get('B/X.md')?.driveId, id);
	assert.equal((await drive.getFile(removedId)).trashed, true);
	assert.deepEqual((await b.adapter.list('B')).files, ['B/X.md']);
});

test('simultaneous renames use the committed Drive name and keep local edits', async t => {
	const { a, b, left, right, id } = await pair(t);
	await a.adapter.rename('Note.md', 'A.md');
	await left.queueChange('A.md', { kind: 'move', from: 'Note.md' });
	await b.adapter.rename('Note.md', 'B.md');
	await right.queueChange('B.md', { kind: 'move', from: 'Note.md' });
	await b.adapter.write('B.md', 'changed');
	await left.sync();
	await right.sync();
	await left.sync();
	assert.equal(right.stateManager.get('A.md')?.driveId, id);
	assert.equal(await a.adapter.read('A.md'), 'changed');
	assert.equal(await b.adapter.exists('B.md'), false);
});

test('deletion loses to edits in either order, explicit trash survives restart and cursor expiry', async t => {
	const { a, b, left, right, drive, id } = await pair(t);
	await a.adapter.trashLocal('Note.md');
	await left.queueChange('Note.md', { kind: 'delete' });
	await b.adapter.write('Note.md', 'kept');
	await right.queueChange('Note.md', { kind: 'write' });
	await right.sync();
	await left.sync();
	assert.equal(await a.adapter.read('Note.md'), 'kept');
	await a.adapter.trashLocal('Note.md');
	await left.queueChange('Note.md', { kind: 'delete' });
	await left.sync();
	assert.equal((await drive.getFile(id)).trashed, true);
	await b.adapter.write('Note.md', 'restored');
	await right.queueChange('Note.md', { kind: 'write' });
	await right.sync();
	await left.sync();
	assert.equal(await a.adapter.read('Note.md'), 'restored');
	await a.adapter.trashLocal('Note.md');
	await left.queueChange('Note.md', { kind: 'delete' });
	await (await a.restart()).sync();
	drive.invalid = true;
	await right.sync();
	assert.ok(right.stateManager.get('Note.md')?.deletedAt);
	assert.equal(await b.adapter.exists('Note.md'), false);
});

test('uncertain creates and updates do not upload twice, even across a restart', async t => {
	const { a, left, drive } = await pair(t);
	for (const value of ['new', 'replacement']) {
		await a.adapter.write('lost.md', value);
		const engine = await a.restart();
		await engine.queueChange('lost.md', { kind: 'write' });
		drive.interrupt = 'lost.md';
		await assert.rejects(engine.sync(), /lost response/);
		const count = drive.events.length;
		const retry = await a.restart();
		await retry.sync();
		assert.equal(retry.stats.status, 'Synced');
		assert.equal(drive.events.length, count);
	}
	assert.equal((await drive.listFiles(left.stateManager.get(ROOT)!.driveId)).filter(f => f.name === 'lost.md').length, 1);
});

test('missing folder, long absence and permission loss never imply deletion', async t => {
	const { drive, right, b, id } = await pair(t);
	const root = right.stateManager.get(ROOT)!;
	drive.files.delete(id);
	drive.events.push(id);
	await right.sync();
	assert.equal(right.stats.status, 'Pending');
	assert.equal(await b.adapter.exists('Note.md'), true);
	assert.notEqual(right.stateManager.get(ROOT)?.changeToken, root.changeToken);
	assert.ok(right.stateManager.get(ROOT)?.remoteRetries?.some(retry => retry.id === id));
	drive.files.delete(root.driveId);
	await assert.rejects(right.sync(), /missing/);
	assert.equal(await b.adapter.exists('Note.md'), true);
});

test('batch trash needs confirmation and newly queued writes survive older acknowledgements', async t => {
	const { drive, left, a } = await pair(t);
	for (let i = 0; i < 20; i++) {
		await a.adapter.write(i + '.md', String(i));
		await left.queueChange(i + '.md', { kind: 'write' });
	}
	await left.sync();
	for (let i = 0; i < 20; i++) {
		await a.adapter.trashLocal(i + '.md');
		await left.queueChange(i + '.md', { kind: 'delete' });
	}
	await left.sync({ silent: true });
	assert.equal(left.stats.status, 'Pending');
	assert.ok(![...drive.files.values()].some(f => f.trashed));
	await left.sync();
	assert.equal([...drive.files.values()].filter(f => f.trashed).length, 20);
	const state = left.stateManager;
	await state.queue('X.md', { kind: 'move', from: 'Note.md' });
	const old = state.pending.get('X.md');
	await state.queue('X.md', { kind: 'write' });
	state.ack('X.md', old);
	assert.ok(state.pending.has('X.md'));
});

test('quota errors, disk exhaustion and a torn journal leave changes recoverable', async t => {
	const { drive, left, a } = await pair(t);
	await a.adapter.write('Note.md', 'local');
	await left.queueChange('Note.md', { kind: 'write' });
	const update = drive.updateFile.bind(drive);
	drive.updateFile = async () => { throw new GoogleDriveApiError(403, 'quota', 'storageQuotaExceeded', 'Free space in Drive.'); };
	await assert.rejects(left.sync(), /quota/);
	assert.equal(left.stats.errors[0].message, 'Free space in Drive.');
	drive.updateFile = update;
	const append = a.adapter.append;
	a.adapter.append = async () => { throw new Error('ENOSPC'); };
	await assert.rejects(left.queueChange('more.md', { kind: 'write' }), /ENOSPC/);
	a.adapter.append = append;
	await left.stateManager.save();
	await append(left.stateManager.getStatePath() + '.journal', '{"partial":');
	const replay = await a.restart();
	assert.equal(replay.stateManager.pending.size, 2);
	await replay.sync();
	assert.equal(replay.stats.status, 'Synced');
	assert.equal(await a.adapter.read('Note.md'), 'local');
});

test('a failed staged rename rolls back the original and retries without advancing the cursor', async t => {
	const { drive, right, b, id } = await pair(t);
	const before = right.stateManager.get(ROOT)?.changeToken;
	drive.commit(await drive.getFile(id), encode('changed'));
	const rename = b.adapter.rename;
	b.adapter.rename = async (from, to) => {
		if (from.endsWith('.tether-part')) throw new Error('ENOSPC');
		await rename(from, to);
	};
	await assert.rejects(right.sync(), /ENOSPC/);
	assert.equal(await b.adapter.read('Note.md'), 'top\nmiddle\nbottom\n');
	assert.equal(right.stateManager.get(ROOT)?.changeToken, before);
	b.adapter.rename = rename;
	await (await b.restart()).sync();
	assert.equal(await b.adapter.read('Note.md'), 'changed');
});

test('secrets, recovery and temporary files are excluded from replication', async t => {
	const { left } = await pair(t);
	for (const path of ['.obsidian/plugins/tether/data.json', '.obsidian/plugins/other/data.json', '.obsidian/gdrive-sync.json.journal',
		'.obsidian/.cache/tether/123.base', 'clip.tether-part', 'Note (Tether recovery local 1).md', '.env.local', '.ssh/id_rsa']) {
		assert.equal(left.shouldScheduleLocalChange(path), false, path);
	}
});

test('migration requires a manual review and a newer protocol prevents writes', async t => {
	const { drive, left, a, id } = await pair(t);
	const root = left.stateManager.get(ROOT)!;
	const before = await drive.getFile(id);
	await drive.patchFile(root.driveId, { properties: {} });
	left.stateManager.set(ROOT, { ...root, changeToken: undefined, protocol: undefined });
	left.stateManager.set('Note.md', { driveId: id, lastSyncedMtime: 0, remoteMtime: '', etag: '' });
	await left.stateManager.save();
	const legacy = await a.restart();
	await assert.rejects(legacy.sync({ silent: true }), /manual sync/);
	await legacy.sync();
	assert.equal(legacy.stateManager.get('Note.md')?.etag, before.sha256Checksum);
	assert.equal((await drive.getFile(id)).headRevisionId, before.headRevisionId);
	await drive.patchFile(root.driveId, { properties: { tetherSync: '3' } });
	await assert.rejects(legacy.sync(), /Incompatible/);
});

test('folder move on Drive carries an offline local edit to the new path', async t => {
	const { left, right, drive, a, b, id } = await pair(t);
	await a.adapter.mkdir('Old');
	await a.adapter.rename('Note.md', 'Old/Note.md');
	await left.queueChange('Old/Note.md', { kind: 'move', from: 'Note.md' });
	await left.sync();
	await right.sync();
	await b.adapter.write('Old/Note.md', 'edited offline');
	await right.queueChange('Old/Note.md', { kind: 'write' });
	await a.adapter.rename('Old', 'New');
	await left.queueChange('New', { kind: 'move', from: 'Old', folder: true });
	await left.sync();
	await right.sync();
	assert.equal(new TextDecoder().decode(await drive.downloadFile(id)), 'edited offline');
	assert.equal(await b.adapter.read('New/Note.md'), 'edited offline');
});

test('missing local copy without a delete event is restored, including after an interrupted replacement', async t => {
	const { b, id, drive, right } = await pair(t);
	await right.sync();
	await b.adapter.rename('Note.md', 'Note.md.tether-backup');
	await b.adapter.write('Note.md.tether-part', 'partial');
	drive.commit(await drive.getFile(id), encode('verified'));
	await (await b.restart()).sync();
	assert.equal(await b.adapter.read('Note.md'), 'verified');
	assert.equal(await b.adapter.exists('Note.md.tether-part'), false);
	assert.equal(await b.adapter.exists('Note.md.tether-backup'), false);
	await b.adapter.remove('Note.md');
	await (await b.restart()).sync();
	assert.equal(await b.adapter.read('Note.md'), 'verified');
	assert.ok(!(await drive.getFile(id)).trashed);
});

test('a bad checksum never replaces a file or advances the cursor', async t => {
	const { drive, right, b, id } = await pair(t);
	const before = right.stateManager.get(ROOT)?.changeToken;
	drive.commit(await drive.getFile(id), encode('unsound'));
	drive.bytes.set(id, encode('corrupt'));
	await assert.rejects(right.sync(), /checksum/);
	assert.equal(await b.adapter.read('Note.md'), 'top\nmiddle\nbottom\n');
	assert.equal(right.stateManager.get(ROOT)?.changeToken, before);
});

test('waiting on a conflict costs no extra file reads and a stale choice cannot overwrite a newer edit', async t => {
	const { drive, b, right, id } = await pair(t);
	await b.adapter.write('Note.md', 'on device');
	await right.queueChange('Note.md', { kind: 'write' });
	drive.commit(await drive.getFile(id), encode('on Drive'));
	await right.sync();
	const conflict = right.stats.conflicts[0];
	const read = b.adapter.readBinary;
	b.adapter.readBinary = async () => { throw new Error('unnecessary content read'); };
	await right.sync();
	assert.equal(right.stats.status, 'Conflict');
	b.adapter.readBinary = read;
	await b.adapter.write('Note.md', 'newer local copy');
	await right.resolveConflict(conflict, 'remote');
	await right.sync();
	assert.equal(right.stats.status, 'Conflict');
	assert.equal(right.stateManager.pending.get('Note.md')?.review,undefined);
	assert.equal(await b.adapter.read('Note.md'), 'newer local copy');
	assert.equal(new TextDecoder().decode(await drive.downloadFile(id)), 'on Drive');
});

test('journal rotation can restart after the snapshot lands and before old frames are removed', async t => {
	const { a, left } = await pair(t);
	const state = left.stateManager;
	const remove = a.adapter.remove;
	await state.queue('Note.md', { kind: 'write' });
	(state as any).journalSize = 1024 * 1024;
	a.adapter.remove = async path => {
		if (path.endsWith('.journal')) throw new Error('simulated crash');
		await remove(path);
	};
	await assert.rejects(state.queue('Moved.md', { kind: 'move', from: 'Note.md' }), /simulated crash/);
	a.adapter.remove = remove;
	const after = (await a.restart()).stateManager;
	assert.equal(after.pending.size, 1);
	assert.equal(after.pending.get('Moved.md')?.id, state.get('Note.md')?.driveId);
	assert.equal(after.pending.get('Moved.md')?.from, 'Note.md');
});

test('revision audit pins only intervening edits and follows Drive pagination', async () => {
	const api = new GoogleDriveClient('unused');
	const calls: string[] = [];
	(api as any).request = async ({ url, method, body }: any) => {
		calls.push(method);
		if (method === 'PATCH') {
			assert.ok(url.includes('/revisions/race?'));
			assert.equal(JSON.parse(body).keepForever, true);
			return { json: { keepForever: true } };
		}
		return { json: url.includes('pageToken=next') ? { revisions: [{ id: 'race' }, { id: 'current' }] }
			: { revisions: [{ id: 'base' }], nextPageToken: 'next' } };
	};
	assert.deepEqual(await api.preserveIntervening('file', 'base', 'current'), ['race']);
	assert.deepEqual(calls, ['GET', 'GET', 'PATCH']);
});

test('mobile uploads the same large file in Drive chunks with whole-file and ranged adapters', async t => {
	const flags = { ...Platform };
	const fetch = globalThis.fetch;
	t.after(() => { Object.assign(Platform, flags); globalThis.fetch = fetch; });
	const bytes = new Uint8Array(17 * 1024 * 1024 + 13);
	bytes.fill(123);
	const checksum = digest(bytes.buffer);
	const stat = { type: 'file' as const, mtime: 0, ctime: 0, size: bytes.byteLength };
	Object.assign(Platform, { isDesktopApp: false, isMobileApp: true, isIosApp: true });
	let wholeReads = 0;
	globalThis.fetch = async () => new Response(null, { status: 200 });
	const ios = await localContent({
		getResourcePath: () => 'mock://whole-file-only',
		readBinary: async () => { wholeReads++; return bytes.buffer; }
	} as any, 'movie.mp4', stat, () => {});
	assert.equal(wholeReads, 1);
	assert.equal(ios.checksum, checksum);
	const client = new GoogleDriveClient('unused');
	let transferred = 0;
	const expectedLength = bytes.byteLength;
	(client as any).request = async ({ method, body }: any) => {
		if (method === 'POST') return { headers: { location: 'test' } };
		assert.ok(body.byteLength <= 512 * 1024);
		assert.deepEqual(new Uint8Array(body), bytes.subarray(transferred, transferred + body.byteLength));
		transferred += body.byteLength;
		return transferred === expectedLength ? { status: 200, json: { sha256Checksum: checksum } }
			: { status: 308, headers: { range: 'bytes=0-' + (transferred - 1) } };
	};
	await client.uploadFile('movie.mp4', 'folder', ios.content, 'video/mp4', undefined, 'reserved');
	assert.equal(transferred, bytes.byteLength);
	Object.assign(Platform, { isIosApp: false, isAndroidApp: true });
	globalThis.fetch = async (_url, options) => {
		const [start, end] = (options?.headers as any).Range.slice(6).split('-').map(Number);
		assert.ok(end - start < 1024 * 1024);
		return new Response(bytes.slice(start, end + 1), {
			status: 206, headers: { 'Content-Range': 'bytes ' + start + '-' + end + '/' + bytes.byteLength }
		});
	};
	const android = await localContent({ getResourcePath: () => 'mock://video' } as any, 'movie.mp4', stat, () => {});
	assert.equal(android.checksum, checksum);
	transferred = 0;
	await client.uploadFile('movie.mp4', 'folder', android.content, 'video/mp4', undefined, 'reserved');
	assert.equal(transferred, bytes.byteLength);
});

test('resumable upload resumes from the acknowledged server offset after restart', async () => {
 const total = 3 * 512 * 1024;
 const content = new Uint8Array(total).buffer;
 const url = 'https://www.googleapis.com/upload/drive/v3/files?upload_id=test';
 let saved: string | undefined;
 let accepted = 0;
 let initializations = 0;
 const first = new GoogleDriveClient('unused');
 (first as any).request = async ({ method, headers }: any) => {
  if (method === 'POST') { initializations++; return { headers: { location: url } }; }
  assert.equal(headers['Content-Range'], 'bytes 0-524287/' + total);
  accepted = 512 * 1024;
  throw new Error('network lost after acceptance');
 };
 const checkpoint = { save: async (value?: string) => { saved = value; } };
 await assert.rejects(first.uploadFile('file', 'parent', content, 'application/octet-stream', undefined, 'reserved', checkpoint), /network lost/);
 assert.equal(saved, url);
 const second = new GoogleDriveClient('unused');
 (second as any).request = async ({ method, headers, body }: any) => {
  assert.equal(method, 'PUT');
  if (headers['Content-Range'] === 'bytes */' + total) return { status: 308, headers: { range: 'bytes=0-' + (accepted - 1) } };
  const end = accepted + body.byteLength;
  assert.equal(headers['Content-Range'], 'bytes ' + accepted + '-' + (end - 1) + '/' + total);
  accepted = end;
  return accepted === total ? { status: 200, json: { id: 'reserved' } } : { status: 308, headers: { range: 'bytes=0-' + (accepted - 1) } };
 };
 let position = 0;
 const source = {
  byteLength: total,
  async read(start: number, end: number) {
   assert.equal(start, position);
   position = end;
   return content.slice(start, end);
  }
 };
 const result = await second.uploadFile('file', 'parent', source, 'application/octet-stream', undefined, 'reserved', { url: saved, ...checkpoint });
 assert.equal(position, total);
 assert.equal(result.id, 'reserved');
 assert.equal(accepted, total);
 assert.equal(initializations, 1);
});

test('three offline clients converge without losing separate edits', async t => {
 const { drive, a, b, left, right } = await pair(t);
 const third = await disposableVault(drive as unknown as GoogleDriveClient, 'parent');
 t.after(() => third.cleanup());
 const c = await third.restart();
 await c.sync();
 await a.adapter.write('Note.md', 'A\nmiddle\nbottom\n');
 await b.adapter.write('Note.md', 'top\nB\nbottom\n');
 await third.adapter.write('Note.md', 'top\nmiddle\nC\n');
 for (const e of [left,right,c]) await e.queueChange('Note.md',{kind:'write'});
 for (const e of [left,right,c,left,right,c]) await e.sync();
 for (const v of [a,b,third]) assert.equal(await v.adapter.read('Note.md'),'A\nB\nC\n');
});

test('download resumes verified partial bytes across a restart and rejects stale partials', async t => {
 const { drive, b, right } = await pair(t);
 const originalFetch = globalThis.fetch;
 t.after(() => { globalThis.fetch = originalFetch; });
 (b.adapter as any).getResourcePath = (path: string) => 'app://vault/' + path;
 globalThis.fetch = async (url, options) => {
  assert.equal(String(url), 'app://vault/large.bin.tether-part');
  const partial = await b.adapter.readBinary('large.bin.tether-part');
  const [start, end] = (options?.headers as any).Range.slice(6).split('-').map(Number);
  return new Response(partial.slice(start, end + 1), {
   status: 206, headers: { 'Content-Range': 'bytes ' + start + '-' + end + '/' + partial.byteLength }
  });
 };
 const root = right.stateManager.get(ROOT)!.driveId;
 const total = 5 * 1024 * 1024 + 7;
 const bytes = new Uint8Array(total).fill(11).buffer;
 const remote = drive.commit({ id: 'large1', name: 'large.bin', parents: [root], mimeType: 'application/octet-stream', modifiedTime: '2026-01-01' }, bytes);
 const offsets: number[] = [];
 let interrupt = true;
 (drive as any).downloadFileRange = async (id: string, start: number, end: number) => {
  offsets.push(start);
  if (interrupt && start > 0) throw new Error('connection interrupted');
  return { status: 206, content: drive.bytes.get(id)!.slice(start, end + 1) };
 };
 await assert.rejects(right.sync(), /connection interrupted/);
 assert.equal((await b.adapter.stat('large.bin.tether-part'))!.size, 2 * 1024 * 1024);
 assert.equal(await b.adapter.exists('large.bin'), false);
 interrupt = false;
 offsets.length = 0;
 const resumed = await b.restart();
 await resumed.sync();
 assert.equal(offsets[0], 2 * 1024 * 1024);
 assert.equal(digest(await b.adapter.readBinary('large.bin')), digest(bytes));
 assert.equal(await b.adapter.exists('large.bin.tether-part.json'), false);
 const replacement = new Uint8Array(total).fill(33).buffer;
 drive.commit(remote, replacement);
 interrupt = true;
 await assert.rejects(resumed.sync(), /connection interrupted/);
 assert.equal(digest(await b.adapter.readBinary('large.bin')), digest(bytes));
 const final = new Uint8Array(total).fill(44).buffer;
 drive.commit(remote, final);
 interrupt = false;
 offsets.length = 0;
 const restarted = await b.restart();
 await restarted.sync();
 assert.equal(offsets[0], 0);
 assert.equal(digest(await b.adapter.readBinary('large.bin')), digest(final));
});

test('expired resumable upload session restarts with the same reserved ID', async () => {
 const content = new Uint8Array(1024 * 1024 + 1).buffer;
 const stale = 'https://www.googleapis.com/upload/drive/v3/files?upload_id=expired';
 const fresh = 'https://www.googleapis.com/upload/drive/v3/files?upload_id=fresh';
 const client = new GoogleDriveClient('unused');
 const saved: (string | undefined)[] = [];
 let sent = 0;
 (client as any).request = async ({ url, method, body }: any) => {
  if (url === stale) throw new GoogleDriveApiError(404, 'expired');
  if (method === 'POST') {
   assert.equal(JSON.parse(body).id, 'reserved');
   return { headers: { location: fresh } };
  }
  assert.equal(url, fresh);
  sent += body.byteLength;
  return sent === content.byteLength ? { status: 200, json: { id: 'reserved' } } : { status: 308, headers: { range: 'bytes=0-' + (sent - 1) } };
 };
 await client.uploadFile('large', 'parent', content, 'application/octet-stream', undefined, 'reserved', { url: stale, save: async value => { saved.push(value); } });
 assert.deepEqual(saved, [undefined, fresh]);
 assert.equal(sent, content.byteLength);
});

test('three racing writers keep all competing revisions recoverable', async t => {
 const { drive, a, b, left, right, id } = await pair(t);
 const third = await disposableVault(drive as unknown as GoogleDriveClient, 'parent');
 t.after(() => third.cleanup());
 const c = await third.restart();
 await c.sync();
 const base = (await drive.getFile(id)).headRevisionId!;
 const history: { revision: string; text: string }[] = [{ revision: base, text: 'original' }];
 const pinned = new Set<string>();
 let reached = 0;
 let release!: () => void;
 const ready = new Promise<void>(resolve => { release = resolve; });
 (drive as any).updateFile = async (fileId: string, bytes: ArrayBuffer, _mime: string, _progress: unknown, expected: string) => {
  assert.equal(expected, base);
  reached++;
  if (reached === 3) release();
  await ready;
  const result = drive.commit({ ...await drive.getFile(fileId), properties: { tetherBaseRevision: base } }, bytes);
  history.push({ revision: result.headRevisionId!, text: new TextDecoder().decode(bytes) });
  return result;
 };
 (drive as any).preserveIntervening = async (_id: string, from: string, head: string) => {
  const start = history.findIndex(x => x.revision === from);
  const end = history.findIndex(x => x.revision === head);
  if (start < 0 || end < start) throw new Error('missing mock revision');
  const revisions = history.slice(start + 1, end).map(x => x.revision);
  revisions.forEach(x => pinned.add(x));
  return revisions;
 };
 const clients = [left, right, c];
 const vaults = [a, b, third];
 for (let i=0; i<3; i++) {
  await vaults[i].adapter.write('Note.md', 'edit ' + i);
  await clients[i].queueChange('Note.md',{kind:'write'});
 }
 await Promise.all(clients.map(e => e.sync()));
 assert.equal(reached, 3);
 const latest = (await drive.getFile(id)).headRevisionId!;
 const recoverable = history.filter(x => x.revision === latest || pinned.has(x.revision)).map(x => x.text);
 assert.deepEqual(new Set(recoverable), new Set(['edit 0','edit 1','edit 2']));
 assert.ok(clients.some(e => e.stats.status !== 'Synced'));
});

test('a phone without range reads or append writes can transfer large files in both directions', async t => {
 const { drive, a, left, right, b } = await pair(t);
 const flags = { ...Platform };
 t.after(() => { Object.assign(Platform, flags); });
 Object.assign(Platform, { isDesktopApp: false, isMobileApp: true });
 const large = new Uint8Array(9 * 1024 * 1024 + 1).fill(107).buffer;
 (b.adapter as any).appendBinary = undefined;
 await a.adapter.writeBinary('video.bin', large);
 await a.adapter.write('Small.md', 'still working');
 await left.queueChange('video.bin', {kind:'write'});
 await left.queueChange('Small.md', {kind:'write'});
 await left.sync();
 assert.equal(left.stats.status, 'Synced');
 assert.equal(left.stateManager.pending.size, 0);
 const uploaded = [...drive.files.values()].filter(x => x.name === 'video.bin');
 assert.equal(uploaded.length, 1);
 assert.equal(uploaded[0].sha256Checksum, digest(large));
 await right.sync();
 assert.equal(right.stats.status, 'Synced');
 assert.equal(await b.adapter.read('Small.md'), 'still working');
 assert.equal(digest(await b.adapter.readBinary('video.bin')), digest(large));
});

test('empty device joins explicitly selected Drive vault without matching local vault name', async t => {
 const { drive, left, id } = await pair(t);
 const root = left.stateManager.get(ROOT)!.driveId;
 const original = await drive.getFile(root);
 const other = await disposableVault(drive as unknown as GoogleDriveClient, 'parent');
 t.after(() => other.cleanup());
 const joined = await other.restart();
 joined.app.vault.getName = () => 'My differently named vault';
 joined.selectedRootId = root;
 await joined.sync();
 assert.equal(await other.adapter.read('Note.md'), 'top\nmiddle\nbottom\n');
 assert.equal(joined.stateManager.get(ROOT)!.driveId, root);
 assert.equal(joined.stateManager.get('Note.md')!.driveId,id);
 assert.equal((await drive.getFile(root)).name, original.name);
 const restart = await other.restart();
 restart.app.vault.getName = () => 'Another local name';
 restart.selectedRootId = root;
 await other.adapter.write('Another.md','hello');
 await restart.queueChange('Another.md',{kind:'write'});
 await restart.sync();
 assert.equal((await drive.getFile(root)).name, original.name);
 assert.deepEqual((await drive.listFiles(root)).filter(f => f.mimeType !== folder).map(f => f.name).sort(), ['Another.md','Note.md']);
 assert.equal((await drive.listFolders('parent')).length,1);
});

test('creating a new vault never silently joins a same-name existing vault', async t => {
 const { drive, left } = await pair(t);
 const existing = left.stateManager.get(ROOT)!.driveId;
 const other = await disposableVault(drive as unknown as GoogleDriveClient, 'parent');
 t.after(() => other.cleanup());
 const fresh = await other.restart();
 fresh.createNewVault = true;
 await assert.rejects(fresh.sync(), /already exists/);
 assert.equal(fresh.stateManager.get(ROOT), undefined);
 fresh.app.vault.getName = () => 'New vault';
 await fresh.sync();
 assert.notEqual(fresh.stateManager.get(ROOT)!.driveId,existing);
 assert.equal((await drive.getFile(fresh.stateManager.get(ROOT)!.driveId)).name,'New vault');
});

test('explicitly selected root cannot override a different persisted root', async t => {
 const { drive,left }=await pair(t);
 const original=left.stateManager.get(ROOT)!.driveId;
 const other=await drive.createFolder('Another','parent','other-root');
 left.selectedRootId=other.id;
 await assert.rejects(left.sync(), /does not match/);
 assert.equal(left.stateManager.get(ROOT)!.driveId,original);
});

test('existing vault hydration includes nested files and binary attachments without creating a second vault', async t => {
 const { drive,left } = await pair(t);
 const root=left.stateManager.get(ROOT)!.driveId;
 await drive.createFolder('Journal',root,'nested');
 const file = drive.commit({id:'attachment',name:'picture.bin',mimeType:'application/octet-stream',parents:['nested'],modifiedTime:'2026-01-01'},new Uint8Array([1,2,3,4]).buffer);
 drive.commit({id:'nestednote',name:'Today.md',mimeType:'text/markdown',parents:['nested'],modifiedTime:'2026-01-01'},encode('Hello'));
 const other=await disposableVault(drive as unknown as GoogleDriveClient,'parent');
 t.after(()=>other.cleanup());
 const joined=await other.restart();
 joined.app.vault.getName=()=> 'Different on my phone';
 joined.selectedRootId=root;
 await joined.sync();
 assert.equal(joined.stats.status,'Synced');
 assert.equal(await other.adapter.read('Journal/Today.md'),'Hello');
 assert.equal(digest(await other.adapter.readBinary('Journal/picture.bin')),file.sha256Checksum);
 assert.equal((await drive.listFolders('parent')).length,1);
});

test('a fresh device receives its first note before the last folder responds and commits the cursor only at the end', async t => {
 const { drive, left } = await pair(t);
 const root = left.stateManager.get(ROOT)!.driveId;
 const phone = await disposableVault(drive as any, 'parent');
 t.after(() => phone.cleanup());
 const joined = await phone.restart();
 joined.selectedRootId = root;
 await drive.createFolder('Journal', root, 'nested');
 drive.commit({id:'today', name:'Today.md', mimeType:'text/markdown', parents:['nested'], modifiedTime:'2026-01-01'}, encode('Today'));
 let resume!: () => void;
 const gate = new Promise<void>(resolve => { resume = resolve; });
 const list = drive.listFiles.bind(drive);
 drive.listFiles = async id => {
  if (id === 'nested') await gate;
  return list(id);
 };
 let received!: () => void;
 const first = new Promise<void>(resolve => { received = resolve; });
 const rename = phone.adapter.rename;
 phone.adapter.rename = async (from, to) => {
  await rename(from, to);
  if (to === 'Note.md') received();
 };
 const syncing = joined.sync();
 let timer: ReturnType<typeof setTimeout> | undefined;
 try {
  await Promise.race([first, syncing, new Promise((_, reject) => {
   timer = setTimeout(() => reject(new Error('First download blocked by nested folder')), 3000);
  })]);
  assert.equal(await phone.adapter.read('Note.md'), 'top\nmiddle\nbottom\n');
  assert.equal(joined.stateManager.get(ROOT)?.changeToken, undefined);
  assert.ok(joined.stats.discovery);
 } finally {
  clearTimeout(timer);
  resume();
  await syncing;
 }
 assert.equal(await phone.adapter.read('Journal/Today.md'), 'Today');
 assert.ok(joined.stateManager.get(ROOT)?.changeToken);
 assert.equal(joined.stats.discovery, undefined);
});

test('failed folder discovery leaves a fresh vault retryable and never uploads local files from an incomplete inventory', async t => {
 const { drive, left } = await pair(t);
 const root = left.stateManager.get(ROOT)!.driveId;
 const phone = await disposableVault(drive as any, 'parent');
 t.after(() => phone.cleanup());
 const joined = await phone.restart();
 joined.selectedRootId = root;
 await drive.createFolder('Later', root, 'later');
 await phone.adapter.write('Local.md', 'offline');
 const list = drive.listFiles.bind(drive);
 drive.listFiles = async id => {
  if (id === 'later') throw new Error('Incomplete listing');
  return list(id);
 };
 await assert.rejects(joined.sync(), /Incomplete listing/);
 assert.equal(joined.stateManager.get(ROOT)?.changeToken, undefined);
 assert.equal(await phone.adapter.read('Local.md'), 'offline');
 assert.equal((await list(root)).some(file => file.name === 'Local.md'), false);
 drive.listFiles = list;
 const retry = await phone.restart();
 retry.selectedRootId = root;
 await retry.sync();
 assert.equal(retry.stats.status, 'Synced');
 assert.equal((await list(root)).filter(file => file.name === 'Local.md').length, 1);
 assert.equal((await list(root)).filter(file => file.name === 'Note.md').length, 1);
});

test('orphaned local index never blocks creating a new vault, and archived metadata preserves the prior connection', async t => {
 const { drive, a, left } = await pair(t);
 const previousRoot=left.stateManager.get(ROOT)!.driveId;
 const parent=await drive.createFolder('New parent','parent','new-parent');
 // Reproduce the reported state: the root index survives but settings no longer have a folder.
 const plugin: any=Object.create(GoogleDriveSyncPlugin.prototype);
 plugin.app=left.app;
 plugin.stateManager=left.stateManager;
 plugin.client=drive;
 plugin.settings={folderId:'',folderName:'',vaultMode:'legacy',vaultRootId:'',accessToken:'test',syncPaused:false,syncInterval:1};
 let persisted={...plugin.settings};
 plugin.loadData=async()=>({...persisted});
 plugin.saveData=async (value:any)=>{persisted={...value};};
 plugin.clearAutomaticSyncTimers=()=>{};
 plugin.initializeClient=()=>{};
 plugin.setupSyncEngine=()=>{};
 plugin.refreshAutomaticSyncTimers=()=>{};
 let initial: Promise<void>|undefined;
 plugin.initialSync=()=>{
  const engine=new SyncEngine(plugin.app,drive as unknown as GoogleDriveClient,plugin.stateManager,plugin.settings.folderId,{setText:()=>{}} as any);
  engine.createNewVault=true;
  initial=engine.sync();
  return initial;
 };
 await plugin.selectVault(parent,'new');
 await initial;
 const root=plugin.stateManager.get(ROOT)!;
 assert.notEqual(root.driveId,previousRoot);
 assert.equal((await drive.getFile(root.driveId)).parents![0],parent.id);
 assert.equal((await drive.getFile(previousRoot)).trashed,undefined);
 assert.equal(await a.adapter.read('Note.md'),'top\nmiddle\nbottom\n');
 const archives=(await a.adapter.list(plugin.stateManager.localDir)).folders.filter(x=>x.includes('connection-archive-'));
 assert.equal(archives.length,1);
 assert.ok(await a.adapter.exists(archives[0]+'/gdrive-sync.json.journal') || await a.adapter.exists(archives[0]+'/gdrive-sync.json'));
 assert.equal(persisted.folderId,parent.id);
 const another=await drive.createFolder('Another parent','parent','another-parent');
 await assert.rejects(plugin.selectVault(another,'new'),/already linked/);
});

test('active polling is near-live, idle checks back off, and failures or constrained networks avoid repeated fast polling', () => {
 assert.equal(LOCAL_CHANGE_DEBOUNCE_MS,750);
 assert.equal(cloudCheckDelay(DEFAULT_CLOUD_CHECK_MINUTES,0,false,false,false),3000);
 assert.equal(cloudCheckDelay(DEFAULT_CLOUD_CHECK_MINUTES,1,false,false,false),6000);
 assert.equal(cloudCheckDelay(DEFAULT_CLOUD_CHECK_MINUTES,5,false,false,false),15000);
 assert.equal(cloudCheckDelay(DEFAULT_CLOUD_CHECK_MINUTES,5,false,false,false,true),3000);
 assert.ok(cloudCheckDelay(DEFAULT_CLOUD_CHECK_MINUTES,0,true,false,false)>=30000);
 assert.ok(cloudCheckDelay(DEFAULT_CLOUD_CHECK_MINUTES,0,false,true,false)>=30000);
 assert.ok(cloudCheckDelay(DEFAULT_CLOUD_CHECK_MINUTES,4,false,false,true)>=120000);
});


test('independent uploads and downloads really overlap, stay within three workers and preserve every nested file', async t => {
 const drive = new Drive();
 const a = await disposableVault(drive as any, 'parent'), b = await disposableVault(drive as any, 'parent');
 t.after(async () => { await a.cleanup(); await b.cleanup(); });
 const left = await a.restart(), right = await b.restart();
 const files = ['Recent.md','a.md','b.md','c.md','d.md','Nested/e.md','Nested/f.md','Nested/g.md','Attachment.bin'];
 await a.adapter.mkdir('Nested');
 for (const path of files) await a.adapter.write(path, 'contents of ' + path);
 await left.queueChange('Recent.md', {kind:'write'});
 let uploads = 0, peakUpload = 0, downloads = 0, peakDownload = 0;
 const started: string[] = [];
 const upload = drive.uploadFile.bind(drive), download = drive.downloadFile.bind(drive);
 drive.uploadFile = async (...args: Parameters<Drive['uploadFile']>) => {
  started.push(args[0]); uploads++; peakUpload = Math.max(peakUpload, uploads);
  try { await new Promise(resolve => setTimeout(resolve, 25)); return await upload(...args); }
  finally { uploads--; }
 };
 drive.downloadFile = async id => {
  downloads++; peakDownload = Math.max(peakDownload, downloads);
  try { await new Promise(resolve => setTimeout(resolve, 25)); return await download(id); }
  finally { downloads--; }
 };
 await left.sync();
 assert.equal(left.stats.status,'Synced');
 assert.equal(peakUpload,3);
 assert.ok(started.slice(0,3).includes('Recent.md'));
 assert.equal(started.length, files.length);
 assert.equal(new Set(started).size,files.length);
 await right.sync();
 assert.equal(right.stats.status,'Synced');
 assert.equal(peakDownload,3);
 for (const path of files) assert.equal(await b.adapter.read(path),'contents of '+path);
 assert.equal(uploads+downloads,0);
 assert.equal(left.stats.activeFiles?.length,0);
 assert.equal(right.stats.activeFiles?.length,0);
});

test('a failed concurrent upload drains siblings and restarts without duplicate files', async t => {
 const drive = new Drive();
 const vault = await disposableVault(drive as any,'parent');
 t.after(() => vault.cleanup());
 let engine = await vault.restart();
 const files = ['a.md','b.md','c.md','d.md','e.md','f.md'];
 for (const path of files) await vault.adapter.write(path,path);
 const upload = drive.uploadFile.bind(drive);
 let active = 0, peak = 0;
 drive.interrupt = 'a.md';
 drive.uploadFile = async (...args: Parameters<Drive['uploadFile']>) => {
  active++; peak = Math.max(peak,active);
  try { await new Promise(resolve => setTimeout(resolve,args[0] === 'a.md' ? 5 : 35)); return await upload(...args); }
  finally { active--; }
 };
 await assert.rejects(engine.sync(),/lost response/);
 assert.equal(active,0,'all workers must be drained before sync reports failure');
 assert.equal(peak,3);
 assert.equal(engine.stats.activeFiles?.length,0);
 engine = await vault.restart();
 await engine.sync();
 assert.equal(engine.stats.status,'Synced');
 const copies = [...drive.files.values()].filter(file => file.mimeType !== folder && !file.trashed);
 assert.equal(copies.length,files.length);
 assert.deepEqual(copies.map(file => file.name).sort(),files);
 for (const file of copies) assert.equal(new TextDecoder().decode(drive.bytes.get(file.id)),file.name);
});

test('parallelism ignores unreliable browser estimates and backs off on actual Drive limits or data saver', () => {
 assert.equal(fileConcurrency(false),3);
 assert.equal(fileConcurrency(true),2);
 assert.equal(fileConcurrency(true,{saveData:true}),1);
 assert.equal(fileConcurrency(false,{effectiveType:'3g'}),3);
 assert.equal(fileConcurrency(false,{effectiveType:'2g'}),3);
 assert.equal(fileConcurrency(false,{downlink:0.5}),3);
 assert.equal(fileConcurrency(false,{downlink:0.4}),3);
 assert.equal(fileConcurrency(false,{downlink:87},true),1);
});


test('mobile engine runs two actual file workers, and a data-saving connection runs only one', async t => {
 const drive = new Drive();
 const vault = await disposableVault(drive as any,'parent');
 t.after(() => vault.cleanup());
 const engine = await vault.restart();
 const previous = Platform.isMobileApp;
 const nav = Object.getOwnPropertyDescriptor(globalThis,'navigator');
 let active = 0, peak = 0;
 try {
  (Platform as any).isMobileApp = true;
  Object.defineProperty(globalThis,'navigator',{configurable:true,value:{onLine:true,connection:{effectiveType:'4g'}}});
  const work = async () => {
   active++; peak = Math.max(active,peak);
   try { await new Promise(resolve => setTimeout(resolve,10)); } finally { active--; }
  };
  await (engine as any).runFileWorkers(['a','b','c','d'],(x:string)=>x,work);
  assert.equal(peak,2);
  peak = 0;
  Object.defineProperty(globalThis,'navigator',{configurable:true,value:{onLine:true,connection:{saveData:true}}});
  await (engine as any).runFileWorkers(['a','b','c','d'],(x:string)=>x,work);
  assert.equal(peak,1);
 } finally {
  (Platform as any).isMobileApp=previous;
  if (nav) Object.defineProperty(globalThis,'navigator',nav);
  else delete (globalThis as any).navigator;
 }
});


test('Drive rate-limit responses trigger temporary real backoff, including resumable chunks', async () => {
 const client = new GoogleDriveClient('fake') as any;
 let calls = 0;
 client.executeRequest = async () => {
  if (calls++ === 0) throw new GoogleDriveApiError(429,'rate limit','rateLimitExceeded');
  return {status:200,json:{}};
 };
 client.getRetryDelayMs = () => 0;
 await client.requestWithRetries({url:'https://www.googleapis.com/drive/v3/files'},true);
 assert.equal(client.recentRateLimit,true);
 client.requestQueue.rateLimitedUntil = Date.now()-1;
 assert.equal(client.recentRateLimit,false);
 client.executeRequest = async () => { throw new GoogleDriveApiError(429,'rate limit','rateLimitExceeded'); };
 await assert.rejects(client.request({url:'https://www.googleapis.com/upload/drive/v3/files',method:'PUT'},true,false),/rate limit/);
 assert.equal(client.recentRateLimit,true);
});


test('empty background polls do not flicker the status bar or advance the last synced time', async t => {
 const nav=Object.getOwnPropertyDescriptor(globalThis,'navigator');
 Object.defineProperty(globalThis,'navigator',{configurable:true,value:{onLine:true}});
 t.after(()=> { if(nav) Object.defineProperty(globalThis,'navigator',nav); else delete (globalThis as any).navigator; });
 const { left, a }=await pair(t);
 await left.sync({silent:true}); // drain the original creation's Drive change event
 const old='2025-01-01T11:00:00.000Z';
 left.stateManager.set(ROOT,{...left.stateManager.get(ROOT)!,lastSuccess:old});
 await left.stateManager.save();
 left.stats.lastSync=new Date(old).toLocaleString();
 const labels:string[]=[];
 left.statusBarItem={setText:(label:string)=>labels.push(label)} as any;
 await left.sync({silent:true});
 await left.sync({silent:true});
 assert.equal(left.stats.lastSync,new Date(old).toLocaleString());
 assert.equal(left.stateManager.get(ROOT)?.lastSuccess,old);
 assert.deepEqual(labels,[]);
 await a.adapter.write('Note.md','New edit');
 await left.queueChange('Note.md',{kind:'write'});
 assert.equal(labels.at(-1),'Tether: Changes to sync');
 await left.sync({silent:true});
 assert.equal(labels.at(-1),'Tether: Synced');
 assert.notEqual(left.stateManager.get(ROOT)?.lastSuccess,old);
 assert.equal(left.stateManager.pending.size,0);
});


test('saving the proposed merge sends the combined note to Drive and both devices', async t => {
 const { a, b, left, right, drive, id } = await pair(t,'Heading\nOriginal line\nShared closing\n');
 const local='Heading\nOn device\nShared closing\n';
 const remote='Heading\nOn Drive\nShared closing\nCloud addition\n';
 await a.adapter.write('Note.md',remote);
 await b.adapter.write('Note.md',local);
 await left.queueChange('Note.md',{kind:'write'});
 await right.queueChange('Note.md',{kind:'write'});
 await left.sync(); await right.sync();
 assert.equal(right.stats.status,'Conflict');
 const conflict=right.stats.conflicts[0];
 const draft=proposedMerge(await b.adapter.read('Note.md'),await b.adapter.read(conflict.path));
 assert.equal(draft,'Heading\nOn device\nOn Drive\nShared closing\nCloud addition\n');
 // Generating the draft alone never writes either version.
 assert.equal(await b.adapter.read('Note.md'),local);
 assert.equal(new TextDecoder().decode(await drive.downloadFile(id)),remote);
 await right.resolveConflict(conflict,'merged',draft);
 await right.sync(); await left.sync();
 assert.equal(await a.adapter.read('Note.md'),draft);
 assert.equal(await b.adapter.read('Note.md'),draft);
 assert.equal(new TextDecoder().decode(await drive.downloadFile(id)),draft);
 assert.equal(right.stats.status,'Synced');
});


test('verified common base yields only real conflicts and persists the reviewed merge on both devices', async t => {
 const base='Heading\nOriginal A\nOriginal B\nOriginal C\nClosing\n';
 const {a,b,left,right,drive,id}=await pair(t,base);
 const local='Heading\nDevice A\nOriginal B\nDevice C\nClosing\n';
 const remote='Heading\nOriginal A\nDrive B\nDrive C\nClosing\n';
 await a.adapter.write('Note.md',remote);await b.adapter.write('Note.md',local);
 await left.queueChange('Note.md',{kind:'write'});await right.queueChange('Note.md',{kind:'write'});
 await left.sync();await right.sync();
 const conflict=right.stats.conflicts[0];assert.ok(conflict?.baseHash);
 const verified=await right.readConflictBase(conflict);assert.equal(verified,base);
 assert.equal(await right.readConflictBase({...conflict,baseHash:'wrong'}),undefined);
 const draft=proposedMerge(await b.adapter.read('Note.md'),await b.adapter.read(conflict.path),verified);
 assert.equal(draft,'Heading\nDevice A\nDrive B\nDevice C\nDrive C\nClosing\n');
 await right.resolveConflict(conflict,'merged',draft);await right.sync();await left.sync();
 assert.equal(await a.adapter.read('Note.md'),draft);assert.equal(await b.adapter.read('Note.md'),draft);
 assert.equal(new TextDecoder().decode(await drive.downloadFile(id)),draft);assert.equal(right.stats.status,'Synced');
 assert.equal(await right.readConflictBase(conflict),undefined); // stale base cannot be used after the commit
});


test('open note safety warning survives background retries and clears after the tab closes', async t => {
 const {a,b,left,right}=await pair(t,'Original note');
 (right.app.workspace as any).iterateAllLeaves=(cb:any)=>cb({view:{file:{path:'Note.md'}}});
 await a.adapter.write('Note.md','New Drive version');await left.queueChange('Note.md',{kind:'write'});await left.sync();
 await right.sync({silent:true});
 assert.equal(right.stats.status,'Pending');
 assert.equal(right.stats.deferred[0].action,'close-note');
 assert.equal(await b.adapter.read('Note.md'),'Original note');
 const labels:string[]=[];right.statusBarItem={setText:(label:string)=>labels.push(label)} as any;
 await right.sync({silent:true});await right.sync({silent:true});
 assert.deepEqual(labels,[]); // existing waiting status does not flicker
 assert.equal(right.stats.deferred[0].action,'close-note');
 assert.equal(await b.adapter.read('Note.md'),'Original note');
 (right.app.workspace as any).iterateAllLeaves=()=>{};
 await right.sync({silent:true});
 assert.equal(await b.adapter.read('Note.md'),'New Drive version');
 assert.equal(right.stats.status,'Synced');assert.equal(right.stats.deferred.length,0);
 assert.equal(right.stats.previousWaiting,undefined);assert.equal(labels.at(-1),'Tether: Synced');
});


test('the plugin durably queues a choice during an active pass without waiting for it', async t => {
 const {a,b,left,right,drive,id}=await pair(t,'Original');
 await a.adapter.write('Note.md','Drive version');await left.queueChange('Note.md',{kind:'write'});await left.sync();
 await b.adapter.write('Note.md','Device version');await right.queueChange('Note.md',{kind:'write'});await right.sync();
 const conflict=right.stats.conflicts[0];assert.ok(conflict);
 const plugin=new (GoogleDriveSyncPlugin as any)();
 Object.assign(plugin,{syncEngine:right,stateManager:right.stateManager,
  settings:{accessToken:'fake',folderId:'parent',vaultRootId:'root-id',initialPullComplete:true,lastPluginVersion:'2.0.1'},
  manifest:{version:'2.0.1'},ensureValidSession:async()=>true,setupSyncEngine:()=>{},refreshStatusViews:()=>{}});
 const original=right.sync.bind(right);
 let unblock!:()=>void;
 const gate=new Promise<void>(resolve=>unblock=resolve);
 let passes=0;
 right.sync=async options=>{passes++;if(passes===1)await gate;await original(options);};
 const background=plugin.runSync('sync',{silent:true,revealStatus:false});
 const result=await plugin.applyConflictReview({path:'Note.md',conflict},'remote');
 assert.match(result,/Choice saved/);
 assert.equal(right.stateManager.pending.get('Note.md')?.review?.choice,'remote');
 assert.equal((await b.restart()).stateManager.pending.get('Note.md')?.review?.choice,'remote');
 assert.equal(await b.adapter.read('Note.md'),'Device version');
 unblock();await background;await plugin.conflictDrain;
 assert.equal(await b.adapter.read('Note.md'),'Drive version');
 assert.equal(new TextDecoder().decode(await drive.downloadFile(id)),'Drive version');
 assert.equal(right.stats.conflicts.length,0);
 assert.equal(right.stateManager.pending.get('Note.md'),undefined);
});

test('mobile last-active-file does not block a saved choice when only the conflict view is open', async t=>{
 const {a,b,left,right}=await pair(t,'Original');
 await a.adapter.write('Note.md','Drive version');await left.queueChange('Note.md',{kind:'write'});await left.sync();
 await b.adapter.write('Note.md','Device version');await right.queueChange('Note.md',{kind:'write'});await right.sync();
 const conflict=right.stats.conflicts[0];assert.ok(conflict);
 (right.app.workspace as any).getActiveFile=()=>({path:'Note.md'});
 (right.app.workspace as any).iterateAllLeaves=(cb:any)=>cb({view:{getViewType:()=> 'tether-conflicts-view'}});
 await right.resolveConflict(conflict,'remote');
 await right.sync();
 assert.equal(await b.adapter.read('Note.md'),'Drive version');
 assert.equal(right.stateManager.pending.get('Note.md'),undefined);
 assert.equal(right.stats.deferred.length,0);
});

test('a queued remote choice survives restart and retries automatically when an actual note closes', async t=>{
 const {a,b,left,right}=await pair(t,'Original');
 await a.adapter.write('Note.md','Drive version');await left.queueChange('Note.md',{kind:'write'});await left.sync();
 await b.adapter.write('Note.md','Device version');await right.queueChange('Note.md',{kind:'write'});await right.sync();
 const conflict=right.stats.conflicts[0];assert.ok(conflict);
 (right.app.workspace as any).iterateAllLeaves=(cb:any)=>cb({view:{file:{path:'Note.md'},editor:{getValue:()=> 'unsaved text'}}});
 await right.resolveConflict(conflict,'remote');await right.sync();
 assert.equal(await b.adapter.read('Note.md'),'Device version');
 assert.equal(right.stats.deferred[0].action,'close-note');
 assert.equal(right.stateManager.pending.get('Note.md')?.review?.choice,'remote');
 const restarted=await b.restart();
 (restarted.app.workspace as any).iterateAllLeaves=()=>{};
 await restarted.sync();
 assert.equal(await b.adapter.read('Note.md'),'Drive version');
 assert.equal(restarted.stateManager.pending.get('Note.md'),undefined);
});


test('explicit choice updates an open unchanged Markdown editor via Obsidian, and not a stale buffer', async t=>{
 const {a,b,left,right}=await pair(t,'Original');
 await a.adapter.write('Note.md','Drive version');await left.queueChange('Note.md',{kind:'write'});await left.sync();
 await b.adapter.write('Note.md','Device version');await right.queueChange('Note.md',{kind:'write'});await right.sync();
 const conflict=right.stats.conflicts[0];assert.ok(conflict);
 const file=Object.assign(new TFile(),{path:'Note.md'});
 let editor='unsaved changes', writes=0;
 (right.app.workspace as any).iterateAllLeaves=(cb:any)=>cb({view:{file,editor:{getValue:()=>editor}}});
 Object.assign(right.app.vault,{getAbstractFileByPath:()=>file,process:async(_file:any,fn:(text:string)=>string)=>{
  const result=fn(await b.adapter.read('Note.md'));await b.adapter.write('Note.md',result);editor=result;writes++;return result;
 }});
 await right.resolveConflict(conflict,'remote');await right.sync();
 assert.equal(writes,0);assert.equal(await b.adapter.read('Note.md'),'Device version');
 assert.equal(right.stateManager.pending.get('Note.md')?.review?.choice,'remote');
 editor='Device version';await right.sync();
 assert.equal(writes,1);assert.equal(editor,'Drive version');
 assert.equal(await b.adapter.read('Note.md'),'Drive version');
 assert.equal(right.stateManager.pending.get('Note.md'),undefined);
});

test('one failed saved choice does not block the next, and both recover after restart',async t=>{
 const {a,b,left,right,drive,id}=await pair(t,'Original');
 await a.adapter.write('Next.md','Original');await left.queueChange('Next.md',{kind:'write'});await left.sync();await right.sync();
 for(const path of ['Note.md','Next.md']){
  await a.adapter.write(path,'Drive '+path);await left.queueChange(path,{kind:'write'});
  await b.adapter.write(path,'Local '+path);await right.queueChange(path,{kind:'write'});
 }
 await left.sync();await right.sync();
 assert.equal(right.stats.conflicts.length,2);
 for(const path of ['Note.md','Next.md']) await right.resolveConflict(right.stats.conflicts.find(c=>c.originalPath===path)!,'remote');
 const original=drive.downloadFile.bind(drive);
 drive.downloadFile=async fileId=>{if(fileId===id)throw new Error('temporary network error');return original(fileId);};
 await right.sync();
 assert.equal(await b.adapter.read('Note.md'),'Local Note.md');
 assert.equal(await b.adapter.read('Next.md'),'Drive Next.md');
 assert.equal(right.stateManager.pending.get('Next.md'),undefined);
 assert.equal(right.stateManager.pending.get('Note.md')?.review?.choice,'remote');
 assert.ok(right.stats.deferred.some(d=>d.path==='Note.md'&&d.reason.includes('temporary network error')));
 drive.downloadFile=original;
 const restarted=await b.restart();await restarted.sync();
 assert.equal(await b.adapter.read('Note.md'),'Drive Note.md');
 assert.equal(restarted.stateManager.pending.get('Note.md'),undefined);
});


test('a changing Drive note is deferred without blocking unrelated downloads, and the retry survives restart', async t=>{
 const {a,b,left,right,drive,id}=await pair(t,'Original');
 await a.adapter.write('Other.md','Original');await left.queueChange('Other.md',{kind:'write'});await left.sync();await right.sync();
 drive.commit(await drive.getFile(id),encode('First'));
 const other=left.stateManager.get('Other.md')!.driveId;
 drive.commit(await drive.getFile(other),encode('Other updated'));
 const download=drive.downloadFile.bind(drive);let changed=false;
 drive.downloadFile=async fileId=>{
  if(fileId===id&&!changed){changed=true;drive.commit(await drive.getFile(id),encode('Second, longer live edit'));}
  return download(fileId);
 };
 await right.sync();
 assert.equal(right.stats.failed,0);assert.equal(right.stats.status,'Pending');
 assert.equal(await b.adapter.read('Note.md'),'Original');assert.equal(await b.adapter.read('Other.md'),'Other updated');
 assert.ok(right.stateManager.get(ROOT)?.remoteRetries?.some(item=>item.id===id));
 const restarted=await b.restart();await restarted.sync();
 assert.equal(await b.adapter.read('Note.md'),'Second, longer live edit');
 assert.equal(restarted.stats.deferred.length,0);assert.equal(restarted.stateManager.get(ROOT)?.remoteRetries,undefined);
});

test('when both devices edited, a racing Drive revision is retried and becomes a real conflict',async t=>{
 const {b,right,drive,id}=await pair(t,'Original');
 await b.adapter.write('Note.md','Phone edit');await right.queueChange('Note.md',{kind:'write'});
 drive.commit(await drive.getFile(id),encode('First laptop edit'));
 const download=drive.downloadFile.bind(drive);let changed=false;
 drive.downloadFile=async fileId=>{
  if(fileId===id&&!changed){changed=true;drive.commit(await drive.getFile(id),encode('New laptop edit'));}
  return download(fileId);
 };
 await right.sync();assert.equal(right.stats.failed,0);
 await right.sync();assert.equal(right.stats.conflicts.length,1);
 assert.equal(await b.adapter.read('Note.md'),'Phone edit');
 assert.equal(await b.adapter.read(right.stats.conflicts[0].path),'New laptop edit');
});

test('missing hidden metadata checkpoints the cursor and does not repeat full inventory',async t=>{
 const {a,b,left,right,drive}=await pair(t);
 const path='.obsidian/metadata.json';await a.adapter.write(path,'old');
 await left.queueChange(path,{kind:'write'});await left.sync();await right.sync();
 const id=left.stateManager.get(path)!.driveId;
 const original=await drive.getFile(id);drive.files.delete(id);drive.events.push(id);
 let lists=0,missingGets=0;
 const ls=drive.listFiles.bind(drive),get=drive.getFile.bind(drive);
 drive.listFiles=async folder=>{lists++;return ls(folder);};
 drive.getFile=async fileId=>{if(fileId===id)missingGets++;return get(fileId);};
 await right.sync();assert.equal(right.stats.deferred.length,0);assert.equal(right.stats.failed,0);
 assert.ok(right.stateManager.get(ROOT)?.remoteRetries?.some(item=>item.id===id));
 const previous=lists,reads=missingGets;
 await right.sync();await right.sync();
 assert.equal(lists,previous);assert.equal(missingGets,reads);assert.equal(await b.adapter.read(path),'old');
 drive.commit(original,encode('restored'));
 await right.sync();assert.equal(await b.adapter.read(path),'restored');
 assert.equal(right.stateManager.get(ROOT)?.remoteRetries,undefined);
});

test('hidden conflicts prefer Drive within two minutes, otherwise use newer local copy and clean recovery files',async t=>{
 const {a,b,left,right,drive}=await pair(t);
 const paths=['.obsidian/near.json','.obsidian/newer.json'];
 for(const path of paths){await a.adapter.write(path,'baseline');await left.queueChange(path,{kind:'write'});}
 await left.sync();await right.sync();
 for(const path of paths){await b.adapter.write(path,'local change');await right.queueChange(path,{kind:'write'});}
 for(const path of paths){
  const stat=await b.adapter.stat(path);const id=left.stateManager.get(path)!.driveId;
  const time=stat!.mtime-(path.includes('near')?60_000:180_000);
  drive.commit({...await drive.getFile(id),modifiedTime:new Date(time).toISOString()},encode('drive change'));
 }
 await right.sync();
 assert.equal(right.stats.conflicts.length,0);assert.equal(right.stats.deferred.length,0);
 assert.equal(await b.adapter.read(paths[0]),'drive change');
 assert.equal(await b.adapter.read(paths[1]),'local change');
 const id=left.stateManager.get(paths[1])!.driveId;
 assert.equal(new TextDecoder().decode(await drive.downloadFile(id)),'local change');
 const recovery=(await b.adapter.list('.obsidian')).files.filter(path=>path.includes('Tether recovery'));
 assert.deepEqual(recovery,[]);
});


test('restoring an existing vault never uploads newer Obsidian defaults or device-only settings', async t => {
 const drive=new Drive();
 const root=await drive.createFolder('Arcarium','parent','vault-root');
 await drive.patchFile(root.id,{properties:{tetherSync:'2'}});
 const config=await drive.createFolder('.obsidian',root.id,'config-root');
 const originals: Record<string,string>={'appearance.json':'{"cssTheme":"Vanilla AMOLED"}','app.json':'{"attachmentFolderPath":"99 - Meta/attachments"}','community-plugins.json':'["tether","obsidian-icon-folder"]','core-plugins.json':'{"file-explorer":true}','graph.json':'{"showOrphans":false}'};
 for(const [name,body] of Object.entries(originals))drive.commit({id:name,name,parents:[config.id],mimeType:'application/json',modifiedTime:'2020-01-01'},encode(body));
 const vault=await disposableVault(drive as any,'parent');t.after(()=>vault.cleanup());
 for(const name of Object.keys(originals))await vault.adapter.write('.obsidian/'+name,'{}');
 await vault.adapter.write('.obsidian/mobile-only.json','{"default":true}');
 await vault.adapter.write('My local note.md','Keep this note');
 const engine=await vault.restart();engine.selectedRootId=root.id;engine.protectConfiguration=true;
 const before=Platform.isMobileApp;
 try {
  (Platform as any).isMobileApp=true;
  await engine.sync();
  for(const [name,body] of Object.entries(originals)){
   assert.equal(await vault.adapter.read('.obsidian/'+name),body);
   assert.equal(new TextDecoder().decode(drive.bytes.get(name)),body);
  }
  assert.ok(!(await drive.listFiles(config.id)).some(item=>item.name==='mobile-only.json'));
  assert.ok((await drive.listFiles(root.id)).some(item=>item.name==='My local note.md'));
  assert.equal(engine.stats.status,'Synced');assert.equal(await engine.configurationMatchesState(),true);
 }finally{(Platform as any).isMobileApp=before;}
});

test('a guarded restore repairs tracked defaults, drops stale config moves/deletes, and survives a restart', async t=>{
 const {a,b,left,right,drive}=await pair(t);
 const paths=['.obsidian/appearance.json','.obsidian/app.json','.obsidian/graph.json'];
 const values=['{"cssTheme":"Vanilla AMOLED"}','{"attachmentFolderPath":"99 - Meta"}','{"showOrphans":false}'];
 for(const [i,path] of paths.entries()){await a.adapter.write(path,values[i]);await left.queueChange(path,{kind:'write'});}
 await left.sync();await right.sync();
 // Simulate a previously interrupted restore: persisted operations include
 // a default write, a delete, and moving a configuration file.
 await b.adapter.write(paths[0],'{}');await right.queueChange(paths[0],{kind:'write'});
 await b.adapter.remove(paths[1]);await right.queueChange(paths[1],{kind:'delete'});
 await b.adapter.rename(paths[2],'.obsidian/old-graph.json');
 await right.queueChange('.obsidian/old-graph.json',{kind:'move',from:paths[2]});
 const guarded=await b.restart();guarded.protectConfiguration=true;
 assert.equal(await guarded.configurationMatchesState(),false);
 await guarded.sync();
 for(const [i,path] of paths.entries()){
  assert.equal(await b.adapter.read(path),values[i]);
  const id=left.stateManager.get(path)!.driveId;
  assert.equal(new TextDecoder().decode(drive.bytes.get(id)),values[i]);assert.ok(!(await drive.getFile(id)).trashed);
 }
 assert.equal(guarded.stateManager.pending.size,0);
 assert.equal(await guarded.configurationMatchesState(),true);
 // Runtime rewrites after the pull cannot escape in a later scan or queued event.
 await b.adapter.write(paths[0],'{}');
 assert.equal(guarded.shouldScheduleLocalChange(paths[0]),false);
 await guarded.queueChange(paths[0],{kind:'write'});assert.equal(guarded.stateManager.pending.size,0);
 const restarted=await b.restart();restarted.protectConfiguration=true;
 assert.equal(await restarted.configurationMatchesState(),false);
 await restarted.sync();
 assert.equal(await b.adapter.read(paths[0]),values[0]);
 // The guard can end after the next verified app restart, without blocking
 // everyday intentional changes on an already synced device.
 assert.equal(await restarted.configurationMatchesState(),true);
 restarted.protectConfiguration=false;
 await b.adapter.write(paths[0],'{"cssTheme":"Intentional new theme"}');
 await restarted.queueChange(paths[0],{kind:'write'});await restarted.sync();
 assert.equal(new TextDecoder().decode(drive.bytes.get(left.stateManager.get(paths[0])!.driveId)),'{"cssTheme":"Intentional new theme"}');
});

test('Obsidian rewriting a setting just after a protected download cannot become the agreed checksum', async t=>{
 const drive=new Drive();
 const root=await drive.createFolder('Arcarium','parent','vault-root');
 await drive.patchFile(root.id,{properties:{tetherSync:'2'}});
 const config=await drive.createFolder('.obsidian',root.id,'config-root');
 const value='{"cssTheme":"Vanilla AMOLED"}',path='.obsidian/appearance.json';
 drive.commit({id:'appearance',name:'appearance.json',parents:[config.id],mimeType:'application/json',modifiedTime:'2020-01-01'},encode(value));
 const vault=await disposableVault(drive as any,'parent');t.after(()=>vault.cleanup());
 await vault.adapter.write(path,'{}');
 const engine=await vault.restart();engine.selectedRootId=root.id;engine.protectConfiguration=true;
 const rename=vault.adapter.rename.bind(vault.adapter);
 let rewritten=false;
 vault.adapter.rename=async (from,to)=>{await rename(from,to);if(to===path&&!rewritten){rewritten=true;await vault.adapter.write(path,'{}');}};
 await engine.sync();
 assert.equal(new TextDecoder().decode(drive.bytes.get('appearance')),value);
 assert.equal(await engine.configurationMatchesState(),false);
 assert.ok(engine.stateManager.get(ROOT)?.remoteRetries?.some(item=>item.id==='appearance'));
 const retry=await vault.restart();retry.selectedRootId=root.id;retry.protectConfiguration=true;
 await retry.sync();
 assert.equal(await vault.adapter.read(path),value);
 assert.equal(await retry.configurationMatchesState(),true);
 assert.equal(new TextDecoder().decode(drive.bytes.get('appearance')),value);
});

test('plugin persists protection before existing-vault reconciliation and releases only on a verified fresh app launch', async t=>{
 const {a,b,left,right,drive}=await pair(t);
 const path='.obsidian/app.json',value='{"attachmentFolderPath":"99 - Meta"}';
 await a.adapter.write(path,value);await left.queueChange(path,{kind:'write'});await left.sync();await right.sync();
 await b.adapter.write(path,'{}');await right.queueChange(path,{kind:'write'});
 const plugin=new (GoogleDriveSyncPlugin as any)();
 let durablePending=false;
 Object.assign(plugin,{syncEngine:right,stateManager:right.stateManager,
  settings:{accessToken:'fake',folderId:'parent',vaultRootId:'plugin-test-root',vaultMode:'existing',initialPullComplete:false,lastPluginVersion:'2.1.1'},
  manifest:{version:'2.1.1'},ensureValidSession:async()=>true,
  setupSyncEngine:()=>{right.protectConfiguration=!!plugin.settings.configurationRestorePending;},
  saveData:async()=>{durablePending=!!plugin.settings.configurationRestorePending;},
  saveSettings:async()=>{durablePending=!!plugin.settings.configurationRestorePending;},
  refreshStatusViews:()=>{}});
 const original=right.sync.bind(right);
 right.sync=async options=>{assert.equal(durablePending,true);assert.equal(right.protectConfiguration,true);await original(options);};
 await plugin.runSync('sync',{silent:true,revealStatus:false});
 assert.equal(plugin.settings.initialPullComplete,true);assert.equal(durablePending,true);
 assert.equal(await b.adapter.read(path),value);
 await plugin.runSync('sync',{silent:true,revealStatus:false});
 assert.equal(durablePending,true,'a second sync in the same app session must not release the guard');
 // This flag is only set on plugin startup in a genuinely new window.
 plugin.verifyConfigurationAfterRestart=true;
 await plugin.runSync('sync',{silent:true,revealStatus:false});
 assert.equal(durablePending,false);
 assert.equal(new TextDecoder().decode(drive.bytes.get(left.stateManager.get(path)!.driveId)),value);
});

test('a verified restart cannot release settings protection if a different Drive configuration arrived during startup', async t=>{
 const {a,b,left,right,drive}=await pair(t);
 const path='.obsidian/appearance.json',defaultSettings='{}',restored='{"cssTheme":"Vanilla AMOLED"}';
 await a.adapter.write(path,defaultSettings);await left.queueChange(path,{kind:'write'});await left.sync();await right.sync();
 assert.equal(await right.configurationMatchesState(),true);
 const id=left.stateManager.get(path)!.driveId;drive.commit(await drive.getFile(id),encode(restored));
 const plugin=new (GoogleDriveSyncPlugin as any)();
 let durablePending=true;
 Object.assign(plugin,{syncEngine:right,stateManager:right.stateManager,verifyConfigurationAfterRestart:true,
  settings:{accessToken:'fake',folderId:'parent',vaultRootId:'changed-config-root',vaultMode:'existing',configurationRestorePending:true,initialPullComplete:true,lastPluginVersion:'2.1.1'},
  manifest:{version:'2.1.1'},ensureValidSession:async()=>true,
  setupSyncEngine:()=>{right.protectConfiguration=!!plugin.settings.configurationRestorePending;},
  saveSettings:async()=>{durablePending=!!plugin.settings.configurationRestorePending;},refreshStatusViews:()=>{}});
 await plugin.runSync('sync',{silent:true,revealStatus:false});
 assert.equal(await b.adapter.read(path),restored);
 assert.equal(plugin.settings.configurationRestorePending,true);
 assert.equal(durablePending,true,'a different Drive head must be loaded in a fresh window first');
});

test('a legacy first pull also prefers the existing Drive settings when no local checksum was agreed', async t=>{
 const {a,left,drive}=await pair(t);
 const path='.obsidian/appearance.json';
 await a.adapter.write(path,'{"cssTheme":"Vanilla AMOLED"}');await left.queueChange(path,{kind:'write'});await left.sync();
 const vault=await disposableVault(drive as any,'parent');t.after(()=>vault.cleanup());
 await vault.adapter.write(path,'{}');
 const engine=await vault.restart();
 await engine.sync();
 assert.equal(await vault.adapter.read(path),'{"cssTheme":"Vanilla AMOLED"}');
 assert.equal(new TextDecoder().decode(drive.bytes.get(left.stateManager.get(path)!.driveId)),'{"cssTheme":"Vanilla AMOLED"}');
});

test('a replacement hidden Drive file at the same path repairs an unavailable tracked ID without deleting local data',async t=>{
 const {a,b,left,right,drive}=await pair(t);
 const path='.obsidian/settings.json';await a.adapter.write(path,'old');
 await left.queueChange(path,{kind:'write'});await left.sync();await right.sync();
 const old=left.stateManager.get(path)!.driveId;const original=await drive.getFile(old);
 drive.files.delete(old);drive.events.push(old);
 await right.sync();
 const newId=await drive.generateFileId();
 drive.commit({...original,id:newId,modifiedTime:new Date().toISOString()},encode('replacement'));
 await right.sync();
 assert.equal(await b.adapter.read(path),'replacement');
 assert.equal(right.stateManager.get(path)?.driveId,newId);
 assert.equal(right.stateManager.get(ROOT)?.remoteRetries,undefined);
 assert.equal(right.stats.conflicts.length,0);
});


test('resolved choices remove only unedited recovery copies after agreement',async t=>{
 const {a,b,left,right,drive,id}=await pair(t,'Original');
 await a.adapter.write('Note.md','Drive version');await left.queueChange('Note.md',{kind:'write'});await left.sync();
 await b.adapter.write('Note.md','Device version');await right.queueChange('Note.md',{kind:'write'});await right.sync();
 const saved=right.stats.conflicts[0];assert.ok(await b.adapter.exists(saved.path));
 const unrelated='Note (Tether recovery letters).md';
 const edited='Note (Tether recovery 0123456789ab).md';
 await b.adapter.write(unrelated,'unrelated');await b.adapter.write(edited,'edited backup');
 await right.resolveConflict(saved,'remote');await right.sync();
 assert.equal(await b.adapter.read('Note.md'),'Drive version');
 assert.equal(new TextDecoder().decode(await drive.downloadFile(id)),'Drive version');
 assert.equal(await b.adapter.exists(saved.path),false);
 assert.equal(await b.adapter.exists('Note (Tether recovery local '+digest(encode('Device version')).slice(0,12)+').md'),false);
 assert.equal(await b.adapter.read(unrelated),'unrelated');assert.equal(await b.adapter.read(edited),'edited backup');
});

test('startup cleans old unedited snapshots for an agreed note, not orphans or edited copies',async t=>{
 const {b,right}=await pair(t,'Original');
 const old='Note (Tether recovery '+digest(encode('old Drive version')).slice(0,12)+').md';
 const legacy='Note (Tether recovery local '+Date.now()+').md';
 const orphan='Missing (Tether recovery '+digest(encode('orphan')).slice(0,12)+').md';
 const edited='Note (Tether recovery '+digest(encode('before edit')).slice(0,12)+').md';
 await b.adapter.write(old,'old Drive version');await b.adapter.write(legacy,'old local version');
 await b.adapter.write(orphan,'orphan');await b.adapter.write(edited,'after edit');
 const resumed=await b.restart();await resumed.sync();
 assert.equal(await b.adapter.exists(old),false);assert.equal(await b.adapter.exists(legacy),false);
 assert.equal((await b.adapter.list('.trash')).files.length,1);
 assert.equal(await b.adapter.read(orphan),'orphan');assert.equal(await b.adapter.read(edited),'after edit');
 assert.equal(await b.adapter.read('Note.md'),'Original');
});

test('recovery files survive failed decisions and disappear when the saved decision succeeds',async t=>{
 const {a,b,left,right,drive,id}=await pair(t,'Original');
 await a.adapter.write('Note.md','Drive version');await left.queueChange('Note.md',{kind:'write'});await left.sync();
 await b.adapter.write('Note.md','Device version');await right.queueChange('Note.md',{kind:'write'});await right.sync();
 const saved=right.stats.conflicts[0];await right.resolveConflict(saved,'remote');
 const download=drive.downloadFile.bind(drive);drive.downloadFile=async fileId=>{if(fileId===id)throw new Error('offline');return download(fileId);};
 await right.sync();assert.ok(await b.adapter.exists(saved.path));assert.equal(await b.adapter.read('Note.md'),'Device version');
 drive.downloadFile=download;const resumed=await b.restart();await resumed.sync();
 assert.equal(await b.adapter.exists(saved.path),false);assert.equal(await b.adapter.read('Note.md'),'Drive version');
});

for (const mobile of [false,true]) {
 test(`restore with stale local size metadata completes all files (${mobile ? 'mobile' : 'desktop'})`, async t => {
  const drive = new Drive();
  const root = await drive.createFolder('Cadence','parent','vault-root');
  await drive.patchFile(root.id,{properties:{tetherSync:'2'}});
  const files = ['QA Checklist.md',...Array.from({length:67},(_,i)=>`Note-${i}.md`)];
  for (const [i,name] of files.entries()) drive.commit({id:'file-'+i,name,parents:[root.id],mimeType:'text/markdown',modifiedTime:'2026-01-01'},encode('Verified content: '+name));
  const vault = await disposableVault(drive as any,'parent');t.after(()=>vault.cleanup());
  const engine = await vault.restart();engine.selectedRootId=root.id;
  const stat = vault.adapter.stat.bind(vault.adapter);
  vault.adapter.stat=async path=>{
   const value=await stat(path);
   return value && path==='QA Checklist.md' ? {...value,size:0} : value;
  };
  const before=Platform.isMobileApp;
  try {
   (Platform as any).isMobileApp=mobile;
   await engine.sync();
   assert.equal(engine.stats.failed,0);
   assert.equal(engine.stats.status,'Synced');
   assert.ok(engine.stateManager.get(ROOT)?.changeToken);
   for(const name of files) assert.equal(await vault.adapter.read(name),'Verified content: '+name);
   assert.equal(drive.events.filter(id=>id.startsWith('file-')).length,files.length,'restore must not upload downloaded files');
  } finally {(Platform as any).isMobileApp=before;}
 });

 test(`copied vault defers a mismatched read, finishes other files, and retries only that file (${mobile ? 'mobile' : 'desktop'})`, async t=>{
  const drive=new Drive();
  const root=await drive.createFolder('Cadence','parent','vault-root');
  await drive.patchFile(root.id,{properties:{tetherSync:'2'}});
  drive.commit({id:'qa',name:'QA Checklist.md',parents:[root.id],mimeType:'text/markdown',modifiedTime:'2026-01-01'},encode('Drive copy'));
  drive.commit({id:'other',name:'Other.md',parents:[root.id],mimeType:'text/markdown',modifiedTime:'2026-01-01'},encode('Other content'));
  const vault=await disposableVault(drive as any,'parent');t.after(()=>vault.cleanup());
  await vault.adapter.write('QA Checklist.md','Local edit must be preserved');
  const stat=vault.adapter.stat.bind(vault.adapter);
  let stale=true;
  vault.adapter.stat=async path=>{const value=await stat(path);return stale&&value&&path==='QA Checklist.md'?{...value,size:1}:value;};
  const before=Platform.isMobileApp;
  try {
   (Platform as any).isMobileApp=mobile;
   let engine=await vault.restart();engine.selectedRootId=root.id;
   await engine.sync();
   assert.equal(engine.stats.failed,0);
   assert.equal(engine.stats.status,'Pending');
   assert.equal(await vault.adapter.read('Other.md'),'Other content');
   assert.equal(await vault.adapter.read('QA Checklist.md'),'Local edit must be preserved');
   assert.ok(engine.stateManager.get(ROOT)?.changeToken);
   assert.ok(engine.stateManager.get(ROOT)?.remoteRetries?.some(item=>item.id==='qa'));
   assert.equal(new TextDecoder().decode(drive.bytes.get('qa')),'Drive copy');
   stale=false;
   let listCalls=0;const list=drive.listFiles.bind(drive);
   drive.listFiles=async id=>{listCalls++;return list(id);};
   engine=await vault.restart();engine.selectedRootId=root.id;
   await engine.sync();
   assert.equal(engine.stats.failed,0);
   assert.equal(engine.stats.conflicts.length,1);
   assert.equal(listCalls,0,'a deferred note must not restart the Drive inventory');
   assert.equal(await vault.adapter.read('QA Checklist.md'),'Local edit must be preserved');
   assert.equal(await vault.adapter.read(engine.stats.conflicts[0].path),'Drive copy');
  }finally{(Platform as any).isMobileApp=before;}
 });
}

test('interrupted restore scans sibling Drive folders and device folders in bounded parallel batches',async t=>{
 const drive=new Drive();
 const root=await drive.createFolder('Cadence','parent','vault-root');
 await drive.patchFile(root.id,{properties:{tetherSync:'2'}});
 for(let i=0;i<9;i++){
  await drive.createFolder('Folder '+i,root.id,'folder-'+i);
  drive.commit({id:'note-'+i,name:'Note.md',parents:['folder-'+i],mimeType:'text/markdown',modifiedTime:'2026-01-01'},encode('Note '+i));
 }
 const vault=await disposableVault(drive as any,'parent');t.after(()=>vault.cleanup());
 const engine=await vault.restart();engine.selectedRootId=root.id;
 const list=drive.listFiles.bind(drive);
 drive.listFiles=async id=>{if(id==='folder-3')throw new Error('Interrupted listing');return list(id);};
 await assert.rejects(engine.sync(),/Interrupted listing/);
 assert.equal(engine.stateManager.get(ROOT)?.changeToken,undefined);
 let active=0,peak=0,localActive=0,localPeak=0;
 drive.listFiles=async id=>{active++;peak=Math.max(peak,active);try{await new Promise(r=>setTimeout(r,8));return await list(id);}finally{active--;}};
 const localList=vault.adapter.list.bind(vault.adapter);
 vault.adapter.list=async path=>{localActive++;localPeak=Math.max(localPeak,localActive);try{await new Promise(r=>setTimeout(r,8));return await localList(path);}finally{localActive--;}};
 const before=Platform.isMobileApp;
 try{
  (Platform as any).isMobileApp=true;
  const retry=await vault.restart();retry.selectedRootId=root.id;
  await retry.sync();
  assert.equal(retry.stats.status,'Synced');
  assert.equal(peak,2);
  assert.equal(localPeak,2);
  assert.ok(retry.stateManager.get(ROOT)?.changeToken);
  for(let i=0;i<9;i++)assert.equal(await vault.adapter.read('Folder '+i+'/Note.md'),'Note '+i);
 }finally{(Platform as any).isMobileApp=before;}
});


test('delayed restore notifications verify the note locally without another Drive lookup, but actual edits still upload', async t=>{
 const {b,right,drive,id}=await pair(t,'Old content');
 let gets=0;
 const get=drive.getFile.bind(drive);
 drive.getFile=async fileId=>{if(fileId===id)gets++;return get(fileId);};
 await right.queueChange('Note.md',{kind:'write'});
 await right.sync();
 assert.equal(gets,0);
 assert.equal(right.stateManager.pending.size,0);
 const previous=await b.adapter.stat('Note.md');
 const stat=b.adapter.stat.bind(b.adapter);
 await b.adapter.write('Note.md','New content');
 // Coarse/stale metadata cannot hide a same-length edit with a queued event.
 b.adapter.stat=async path=>path==='Note.md'?previous:stat(path);
 await right.queueChange('Note.md',{kind:'write'});
 await right.sync();
 assert.equal(new TextDecoder().decode(drive.bytes.get(id)),'New content');
 assert.ok(gets>0);
});


test('an edit during first restore preserves the local edit and continues with the remaining notes', async t=>{
 const drive=new Drive();
 const root=await drive.createFolder('Cadence','parent','vault-root');
 await drive.patchFile(root.id,{properties:{tetherSync:'2'}});
 for (const [id,name] of [['qa','QA Checklist.md'],['other','Other.md']]) drive.commit({id,name,parents:[root.id],mimeType:'text/markdown',modifiedTime:'2026-01-01'},encode('Drive text'));
 const vault=await disposableVault(drive as any,'parent');t.after(()=>vault.cleanup());
 const engine=await vault.restart();engine.selectedRootId=root.id;
 const rename=vault.adapter.rename.bind(vault.adapter);
 const binary=vault.adapter.readBinary.bind(vault.adapter);
 let promoted=false,changed=false;
 vault.adapter.rename=async (from,to)=>{await rename(from,to);if(to==='QA Checklist.md')promoted=true;};
 vault.adapter.readBinary=async path=>{
  if(path==='QA Checklist.md'&&promoted&&!changed){changed=true;await vault.adapter.write(path,'New local text after promotion');}
  return binary(path);
 };
 await engine.sync();
 assert.equal(engine.stats.failed,0);
 assert.equal(engine.stats.status,'Pending');
 assert.equal(await vault.adapter.read('Other.md'),'Drive text');
 assert.equal(await vault.adapter.read('QA Checklist.md'),'New local text after promotion');
 assert.ok(engine.stateManager.get(ROOT)?.changeToken);
 assert.ok(engine.stateManager.get(ROOT)?.remoteRetries?.some(item=>item.id==='qa'));
 await engine.sync();
 assert.equal(engine.stats.conflicts.length,1);
 assert.equal(await vault.adapter.read(engine.stats.conflicts[0].path),'Drive text');
});


test('restoring an older version creates a normal new Drive revision and converges across both devices', async t => {
 const {drive, a, b, left, right, id} = await pair(t, 'original');
 const oldId = (await drive.getFile(id)).headRevisionId!;
 await a.adapter.write('Note.md', 'latest');
 await left.queueChange('Note.md', {kind: 'write'});
 await left.sync();
 await right.sync();
 const headId = (await drive.getFile(id)).headRevisionId!;
 assert.notEqual(oldId, headId);
 const old = {id: oldId, modifiedTime: '2026-01-01', size: '8', md5Checksum:'mock'};
 const pinned = new Set<string>();
 Object.assign(drive, {
  getRevision: async (_id: string, revision: string) => ({...old, id: revision, keepForever: pinned.has(revision)}),
  pinRevision: async (_id: string, revision: string) => { pinned.add(revision); },
  downloadRevision: async (_id: string, revision: string) => { assert.ok(pinned.has(revision)); assert.equal(revision, oldId); return encode('original'); }
 });
 const file = Object.assign(new TFile(), {path:'Note.md'});
 Object.assign(left.app.vault, {getAbstractFileByPath: () => file, process: async (_file: any, fn: (text:string)=>string) => a.adapter.write('Note.md', fn(await a.adapter.read('Note.md')))});
 const snapshot = await left.historySnapshot('Note.md');
 await left.openHistoryVersion(snapshot, old, true);
 await left.restoreHistoryVersion(snapshot, old, false);
 assert.ok(pinned.has(headId), 'Latest revision retained');
 assert.equal((await drive.getFile(id)).headRevisionId, headId, 'Restore is a local edit until sync');
 await left.sync();
 await right.sync();
 assert.notEqual((await drive.getFile(id)).headRevisionId, headId);
 assert.equal(await a.adapter.read('Note.md'), 'original');
 assert.equal(await b.adapter.read('Note.md'), 'original');
 assert.equal(left.stateManager.pending.size, 0);
});

test('mobile existing-vault restore includes Homepage and Iconize settings without leaking device secrets', async t => {
 const drive=new Drive();
 const root=await drive.createFolder('Vault','parent','vault-root');
 await drive.patchFile(root.id,{properties:{tetherSync:'2'}});
 const config=await drive.createFolder('.obsidian',root.id,'config-root');
 const plugins=await drive.createFolder('plugins',config.id,'plugins-root');
 const fixture=[
  ['homepage','{"homepages":{"Main":{"value":"00 - Maps of Content/Dashboard"}},"separateMobile":false}'],
  ['obsidian-icon-folder','{"01 - Projects":"BoBxsPen","02 - Operations":"BoBxsPackage"}']
 ];
 const vault=await disposableVault(drive as any,'parent');t.after(()=>vault.cleanup());
 for(const [name,value] of fixture) {
  const folder=await drive.createFolder(name,plugins.id,name+'-folder');
  drive.commit({id:name,name:'data.json',parents:[folder.id],mimeType:'application/json',modifiedTime:'2020-01-01'},encode(value));
  await vault.adapter.mkdir('.obsidian/plugins/'+name);
  await vault.adapter.write('.obsidian/plugins/'+name+'/data.json','{}');
  await vault.adapter.write('.obsidian/plugins/'+name+'/data.json.bak','PRIVATE LOCAL BACKUP');
 }
 const unknown=await drive.createFolder('unknown',plugins.id,'unknown-folder');
 drive.commit({id:'unknown-data',name:'data.json',parents:[unknown.id],mimeType:'application/json',modifiedTime:'2020-01-01'},encode('REMOTE SECRET'));
 await vault.adapter.mkdir('.obsidian/plugins/unknown');await vault.adapter.write('.obsidian/plugins/unknown/data.json','LOCAL SECRET');
 await vault.adapter.mkdir('.obsidian/plugins/tether');await vault.adapter.write('.obsidian/plugins/tether/data.json','LOCAL AUTH');
 await vault.adapter.write('.obsidian/workspace-mobile.json','LOCAL WORKSPACE');
 const iconFolder=await drive.createFolder('icons',config.id,'icon-folder');
 drive.commit({id:'icon-svg',name:'Pen.svg',parents:[iconFolder.id],mimeType:'image/svg+xml',modifiedTime:'2020-01-01'},encode('<svg/>'));
 const engine=await vault.restart();engine.selectedRootId=root.id;engine.protectConfiguration=true;
 const before=Platform.isMobileApp;
 try {
  (Platform as any).isMobileApp=true;
  await engine.sync();
  for(const [name,value] of fixture){
   assert.equal(await vault.adapter.read('.obsidian/plugins/'+name+'/data.json'),value);
   assert.equal(new TextDecoder().decode(drive.bytes.get(name)),value);
   assert.ok(!(await drive.listFiles(name+'-folder')).some(file=>file.name==='data.json.bak'));
  }
  assert.equal(await vault.adapter.read('.obsidian/icons/Pen.svg'),'<svg/>');
  assert.equal(await vault.adapter.read('.obsidian/plugins/unknown/data.json'),'LOCAL SECRET');
  assert.equal(new TextDecoder().decode(drive.bytes.get('unknown-data')),'REMOTE SECRET');
  assert.equal(await vault.adapter.read('.obsidian/plugins/tether/data.json'),'LOCAL AUTH');
  assert.ok(!(await drive.listFiles(plugins.id)).some(file=>file.name==='tether'));
  assert.ok(!(await drive.listFiles(config.id)).some(file=>file.name==='workspace-mobile.json'));
  assert.equal(engine.stats.status,'Synced');assert.equal(await engine.configurationMatchesState(),true);
 } finally { (Platform as any).isMobileApp=before; }
});

test('explicit restore command repairs previously excluded Homepage and Iconize settings when the Drive cursor is current',async t=>{
 const {a,b,left,right,drive}=await pair(t);
 const files=[
  ['.obsidian/plugins/homepage/data.json','{"homepages":{"Main":{"value":"Dashboard"}}}'],
  ['.obsidian/plugins/obsidian-icon-folder/data.json','{"01 - Projects":"BoBxsPen"}']
 ];
 // The old version skipped these files even when the cloud already held them.
 const originalExcluded=(right as any).isExcluded.bind(right);
 (right as any).isExcluded=(path:string)=>files.some(([file])=>file===path)||originalExcluded(path);
 for(const [path,value] of files){
  await a.adapter.mkdir(path.slice(0,path.lastIndexOf('/')));await a.adapter.write(path,value);await left.queueChange(path,{kind:'write'});
 }
 await left.sync();await right.sync();
 for(const [path] of files){
  assert.equal(await b.adapter.exists(path),false);
  await b.adapter.mkdir(path.slice(0,path.lastIndexOf('/')));await b.adapter.write(path,'{}');
 }
 const engine=await b.restart();
 assert.equal(engine.stateManager.get(ROOT)?.changeToken,await drive.getStartPageToken());
 const heads=files.map(([path])=>drive.files.get(left.stateManager.get(path)!.driveId)!.headRevisionId);
 const plugin=new (GoogleDriveSyncPlugin as any)();
 let persisted=false;
 Object.assign(plugin,{syncEngine:engine,stateManager:engine.stateManager,
  settings:{accessToken:'fake',folderId:'parent',vaultRootId:'plugin-presentation-test',vaultMode:'existing',initialPullComplete:true,lastPluginVersion:'2.1.3'},
  manifest:{version:'2.1.3'},ensureValidSession:async()=>true,activateView:async()=>{},
  setupSyncEngine:()=>{engine.protectConfiguration=!!plugin.settings.configurationRestorePending;},
  saveData:async()=>{persisted=!!plugin.settings.configurationRestorePending;},
  saveSettings:async()=>{persisted=!!plugin.settings.configurationRestorePending;},
  clearAutomaticSyncTimers:()=>{},scheduleBackgroundSync:()=>{},refreshStatusViews:()=>{}});
 const sync=engine.sync.bind(engine);
 engine.sync=async options=>{assert.ok(persisted);assert.ok(engine.protectConfiguration);await sync(options);};
 await plugin.restoreDriveConfiguration();
 assert.equal(engine.stats.status,'Synced');assert.equal(persisted,true);
 for(const [i,[path,value]] of files.entries()){
  const id=left.stateManager.get(path)!.driveId;
  assert.equal(await b.adapter.read(path),value);
  assert.equal(drive.files.get(id)!.headRevisionId,heads[i]);
  assert.equal(new TextDecoder().decode(drive.bytes.get(id)),value);
 }
 assert.equal(await engine.configurationMatchesState(),true);
 assert.equal(await b.adapter.read('Note.md'),await a.adapter.read('Note.md'));
});

test('normal linked desktop changes sync presentation settings while unknown plugin settings and backups stay excluded',async t=>{
 const {a,b,left,right,drive}=await pair(t);
 const paths=['.obsidian/plugins/homepage/data.json','.obsidian/plugins/obsidian-icon-folder/data.json','.obsidian/plugins/handwriting/data.json'];
 for(const path of paths){
  await a.adapter.mkdir(path.slice(0,path.lastIndexOf('/')));await a.adapter.write(path,'{"initial":true}');await left.queueChange(path,{kind:'write'});
 }
 await left.sync();await right.sync();
 for(const path of paths){
  assert.equal(await b.adapter.read(path),'{"initial":true}');
  await a.adapter.write(path,'{"intentionalChange":true}');await left.queueChange(path,{kind:'write'});
 }
 const excluded=['.obsidian/plugins/homepage/data.json.bak','.obsidian/plugins/obsidian-icon-folder/data.json.backup','.obsidian/plugins/unknown/data.json','.obsidian/plugins/tether/data.json','.obsidian/workspace.json','.obsidian/workspace-mobile.json','.obsidian/workspaces.json'];
 for(const path of excluded) {
  await a.adapter.mkdir(path.slice(0,path.lastIndexOf('/')));await a.adapter.write(path,'DO NOT SYNC');assert.equal(left.shouldScheduleLocalChange(path),false);await left.queueChange(path,{kind:'write'});
 }
 await left.sync({scan:true});await right.sync();
 for(const path of paths) assert.equal(await b.adapter.read(path),'{"intentionalChange":true}');
 for(const path of excluded) assert.equal(await b.adapter.exists(path),false);
 assert.ok(![...drive.bytes.values()].some(bytes=>new TextDecoder().decode(bytes)==='DO NOT SYNC'));
 assert.equal(left.stats.failed,0);assert.equal(right.stats.failed,0);
});


test('enabling other plugin data imports unchanged Drive settings with durable protection and hidden conflicts remain automatic', async t=>{
 const {a,b,left,right,drive}=await pair(t);
 const path='.obsidian/plugins/example/data.json', remote='{"preference":"desktop"}';
 const localOnly='.obsidian/plugins/local-example/data.json';
 await a.adapter.mkdir('.obsidian/plugins/example');await a.adapter.write(path,remote);
 left.syncOtherPluginData=true;await left.queueChange(path,{kind:'write'});await left.sync();
 await right.sync();assert.equal(await b.adapter.exists(path),false);
 assert.equal(right.stateManager.get(ROOT)?.changeToken,await drive.getStartPageToken());
 await b.adapter.mkdir('.obsidian/plugins/example');await b.adapter.write(path,'{"default":"mobile"}');
 await b.adapter.mkdir('.obsidian/plugins/local-example');await b.adapter.write(localOnly,'{"newPreference":true}');
 const plugin=new (GoogleDriveSyncPlugin as any)();
 let persisted=false, persistedGuard=false;
 Object.assign(plugin,{syncEngine:right,stateManager:right.stateManager,
  settings:{accessToken:'fake',folderId:'parent',vaultRootId:'plugin-opt-in-test',vaultMode:'existing',initialPullComplete:true,lastPluginVersion:'2.1.3',syncOtherPluginData:false},
  manifest:{version:'2.1.3'},ensureValidSession:async()=>true,activateView:async()=>{},
  setupSyncEngine:()=>{right.protectConfiguration=!!plugin.settings.configurationRestorePending;right.syncOtherPluginData=!!plugin.settings.syncOtherPluginData;},
  saveData:async()=>{persisted=!!plugin.settings.syncOtherPluginData;persistedGuard=!!plugin.settings.configurationRestorePending;},
  saveSettings:async()=>{persistedGuard=!!plugin.settings.configurationRestorePending;plugin.setupSyncEngine();},
  clearAutomaticSyncTimers:()=>{},scheduleBackgroundSync:()=>{},refreshStatusViews:()=>{}});
 const sync=right.sync.bind(right);
 right.sync=async options=>{assert.equal(persisted,true);assert.equal(persistedGuard,true);assert.equal(right.protectConfiguration,true);await sync(options);};
 await plugin.setOtherPluginDataSync(true);
 assert.equal(right.stats.status,'Synced');
 assert.equal(await b.adapter.read(path),remote);
 assert.equal(right.stateManager.get(localOnly),undefined,'local-only settings must wait for the verified restart');
 assert.equal(persistedGuard,true);
 plugin.verifyConfigurationAfterRestart=true;
 await plugin.runSync('sync',{silent:true,revealStatus:false});
 assert.equal(persistedGuard,false);assert.equal(right.protectConfiguration,false);
 right.sync=sync;
 await right.sync();assert.ok(right.stateManager.get(localOnly)?.driveId,'first unguarded inventory includes permitted local settings');
 const id=left.stateManager.get(path)!.driveId;
 await b.adapter.write(path,'{"preference":"local"}');await right.queueChange(path,{kind:'write'});
 const time=(await b.adapter.stat(path))!.mtime-60_000;
 drive.commit({...await drive.getFile(id),modifiedTime:new Date(time).toISOString()},encode('{"preference":"remote"}'));
 await right.sync();
 assert.equal(right.stats.conflicts.length,0);
 assert.equal(await b.adapter.read(path),'{"preference":"remote"}');
 // Opting out trashes only additional Drive settings and keeps both local copies.
 await b.adapter.write(path,'{"pendingLocalEdit":true}');await right.queueChange(path,{kind:'write'});
 await plugin.setOtherPluginDataSync(false);assert.equal(persisted,false);
 await right.sync();assert.equal(right.stateManager.pending.has(path),false);
 assert.equal((await drive.getFile(id)).trashed,true);
 assert.equal(new TextDecoder().decode(drive.bytes.get(id)),'{"preference":"remote"}');
 assert.equal(await b.adapter.read(path),'{"pendingLocalEdit":true}');
 await left.sync();assert.equal(await a.adapter.read(path),remote);assert.equal(left.syncOtherPluginData,false);
 assert.equal(right.shouldScheduleLocalChange(path),false);
 drive.commit(await drive.getFile(id),encode('{"updatedOnDrive":true}'));
 await right.sync();assert.equal(await b.adapter.read(path),'{"pendingLocalEdit":true}');
});

test('the unrestricted plugin-data opt-in never includes Tether auth, backups, workspace layouts or explicitly named credential files',async t=>{
 const {a,b,left,right,drive}=await pair(t);
 left.syncOtherPluginData=true;right.syncOtherPluginData=true;
 const permitted='.obsidian/plugins/unknown/data.json';
 const blocked=['.obsidian/plugins/tether/data.json','.obsidian/plugins/unknown/data.json.bak','.obsidian/plugins/unknown/credentials.json','.obsidian/plugins/unknown/.env','.obsidian/plugins/unknown/.ssh/key','.obsidian/workspace.json','.obsidian/workspace-mobile.json','.obsidian/workspaces.json','.obsidian/gdrive-sync.json.journal'];
 await a.adapter.mkdir('.obsidian/plugins/unknown');await a.adapter.write(permitted,'{"colour":"green"}');await left.queueChange(permitted,{kind:'write'});
 for(const path of blocked.filter(path=>!path.endsWith('gdrive-sync.json.journal'))){
  await a.adapter.mkdir(path.slice(0,path.lastIndexOf('/')));await a.adapter.write(path,'DO NOT SHARE');await left.queueChange(path,{kind:'write'});
 }
 for(const path of blocked)assert.equal(left.shouldScheduleLocalChange(path),false,path);
 await left.sync();await right.sync();
 assert.equal(await b.adapter.read(permitted),'{"colour":"green"}');
 assert.ok(![...drive.bytes.values()].some(bytes=>new TextDecoder().decode(bytes)==='DO NOT SHARE'));
 for(const path of blocked.filter(path=>!path.endsWith('gdrive-sync.json.journal'))) assert.equal(await b.adapter.exists(path),false,path);
});


test('new and existing vault setup default on for additional plugin data and protect existing Drive copies',async t=>{
 for(const mode of ['new','existing'] as const){
  const drive=new Drive();
  const parent=await drive.createFolder('Parent','root','parent');
  const path='.obsidian/plugins/example/data.json';
  const vault=await disposableVault(drive as any,parent.id);t.after(()=>vault.cleanup());
  await vault.adapter.mkdir('.obsidian/plugins/example');await vault.adapter.write(path,'{"localDefault":true}');
  await vault.adapter.mkdir('.obsidian/plugins/tether');await vault.adapter.write('.obsidian/plugins/tether/data.json','LOCAL AUTH');
  await vault.adapter.write('.obsidian/plugins/example/data.json.bak','LOCAL BACKUP');
  await vault.adapter.write('.obsidian/workspace-mobile.json','LOCAL LAYOUT');
  let selected=parent;
  if(mode==='existing'){
   selected=await drive.createFolder('Existing vault',parent.id,'existing');
   await drive.patchFile(selected.id,{properties:{tetherSync:'2'}});
   const c=await drive.createFolder('.obsidian',selected.id,'config');
   const p=await drive.createFolder('plugins',c.id,'plugins');
   const k=await drive.createFolder('example',p.id,'example');
   drive.commit({id:'remote-example',name:'data.json',parents:[k.id],mimeType:'application/json',modifiedTime:'2020-01-01'},encode('{"remoteSetting":true}'));
  }
  const engine=await vault.restart();
  const plugin:any=Object.create(GoogleDriveSyncPlugin.prototype);
  plugin.app=engine.app;plugin.stateManager=engine.stateManager;plugin.client=drive;
  plugin.settings={folderId:'',folderName:'',vaultRootId:'',vaultMode:'legacy',accessToken:'test',syncPaused:false,syncInterval:1,initialPullComplete:false,lastPluginVersion:'2.1.4'};
  plugin.manifest={version:'2.1.4'};
  let persisted={...plugin.settings};let began=false;let initial:Promise<void>|undefined;
  plugin.loadData=async()=>({...persisted});plugin.saveData=async(value:any)=>{persisted={...value};};
  plugin.clearAutomaticSyncTimers=()=>{};plugin.initializeClient=()=>{};
  plugin.setupSyncEngine=()=>{
   const e=plugin.syncEngine??new SyncEngine(plugin.app,drive as any,plugin.stateManager,plugin.settings.folderId,{setText:()=>{}} as any);
   e.selectedRootId=plugin.settings.vaultRootId;e.createNewVault=plugin.settings.vaultMode==='new';
   e.protectConfiguration=!!plugin.settings.configurationRestorePending;e.syncOtherPluginData=!!plugin.settings.syncOtherPluginData;
   plugin.syncEngine=e;
  };
  plugin.refreshAutomaticSyncTimers=()=>{};plugin.refreshStatusViews=()=>{};plugin.ensureValidSession=async()=>true;plugin.activateView=async()=>{};
  const original=plugin.initialSync.bind(plugin);
  plugin.initialSync=(folder?:DriveFile)=>{
   began=true;assert.equal(persisted.syncOtherPluginData,true,'new links default on');
   assert.equal(!!persisted.configurationRestorePending,mode==='existing');
   initial=original(folder);return initial;
  };
  assert.equal(began,false);
  await plugin.selectVault(selected,mode,false);await initial;
  assert.equal(began,true);assert.equal(plugin.syncEngine.stats.status,'Synced');
  assert.equal(persisted.syncOtherPluginData,true);
  if(mode==='existing'){
   assert.equal(await vault.adapter.read(path),'{"remoteSetting":true}');
   assert.equal(new TextDecoder().decode(drive.bytes.get('remote-example')),'{"remoteSetting":true}');
   assert.equal(persisted.configurationRestorePending,true);
  }else{
   assert.equal(!!plugin.stateManager.get(path)?.driveId,true);
  }
  assert.ok(![...drive.bytes.values()].some(bytes=>['LOCAL AUTH','LOCAL BACKUP','LOCAL LAYOUT'].includes(new TextDecoder().decode(bytes))));
  assert.equal(await vault.adapter.read('.obsidian/plugins/tether/data.json'),'LOCAL AUTH');
 }
});

test('existing linked users retain saved plugin data choices; unrelated relink uses default on', async t=>{
 const {left,drive,a}=await pair(t);
 const plugin:any=Object.create(GoogleDriveSyncPlugin.prototype);
 plugin.app=left.app;plugin.stateManager=left.stateManager;plugin.client=drive;
 plugin.manifest={version:'2.1.4'};
 plugin.initializeClient=()=>{};plugin.setupSyncEngine=()=>{};plugin.refreshAutomaticSyncTimers=()=>{};
 for(const old of [undefined,false,true]){
  plugin.settings={folderId:'parent',folderName:'Round trip',vaultRootId:left.stateManager.get(ROOT)!.driveId,vaultMode:'existing',accessToken:'test',initialPullComplete:true,lastPluginVersion:'2.1.3',syncOtherPluginData:old};
  let persisted={...plugin.settings};plugin.loadData=async()=>({...persisted});plugin.saveData=async(value:any)=>{persisted={...value};};
  plugin.settings.lastPluginVersion='2.1.4';await plugin.saveSettings();
  assert.equal(persisted.syncOtherPluginData,old);
  await plugin.selectVault(await drive.getFile(plugin.settings.vaultRootId),'existing',false);
  assert.equal(persisted.syncOtherPluginData,old,'already-linked selection cannot change a saved preference');
 }
 const rootBefore=left.stateManager.get(ROOT)!.driveId;
 let stored={...plugin.settings};plugin.loadData=async()=>({...stored});plugin.saveData=async(value:any)=>{stored={...value};};
 plugin.settings.folderId='differentParent';plugin.settings.vaultRootId='differentRoot';
 await plugin.saveSettings();
 assert.equal(stored.syncOtherPluginData,true,'new link defaults on');
 assert.equal(stored.configurationRestorePending,true);
 assert.equal((await drive.getFile(rootBefore)).trashed,undefined);
 assert.equal(await a.adapter.exists('Note.md'),true);
});
test('upgrading an undecided vault enables additional plugin data with durable restore protection, respecting saved choices',async()=>{
 for(const choice of [undefined,false,true]){
  const plugin:any=Object.create(GoogleDriveSyncPlugin.prototype);
  const saved:any={accessToken:'test',folderId:'parent',vaultRootId:'linked',initialPullComplete:true,syncOtherPluginData:choice};
  let persisted:any;
  plugin.loadData=async()=>({...saved});
  plugin.saveData=async(value:any)=>{persisted={...value};};
  await plugin.loadSettings();
  assert.equal(plugin.settings.syncOtherPluginData,choice!==false);
  assert.equal(persisted.syncOtherPluginData,choice!==false);
  assert.equal(!!plugin.settings.configurationRestorePending,choice===undefined);
 }
});
test('disabling additional settings trashes exact files in linked cloud only, retains local data and prevents another updated device reuploading',async t=>{
 const {a,b,left,right,drive}=await pair(t);
 left.syncOtherPluginData=true;right.syncOtherPluginData=true;
 const extra='.obsidian/plugins/example/data.json', safe='.obsidian/plugins/homepage/data.json', other='.obsidian/plugins/example/other.json';
 for(const [path,value] of [[extra,'extra'],[safe,'dashboard'],[other,'other']]){
  await a.adapter.mkdir(path.slice(0,path.lastIndexOf('/')));await a.adapter.write(path,value);await left.queueChange(path,{kind:'write'});
 }
 await left.sync();await right.sync();
 const id=left.stateManager.get(extra)!.driveId,safeId=left.stateManager.get(safe)!.driveId,otherId=left.stateManager.get(other)!.driveId;
 const cloudOnlyFolder=await drive.createFolder('cloud-only',left.stateManager.get('.obsidian/plugins')!.driveId,'cloud-only');
 const cloudOnly=drive.commit({id:'extra-cloud-only',name:'data.json',parents:[cloudOnlyFolder.id],mimeType:'application/json',modifiedTime:'2026-01-01'},encode('cloud only'));
 const authFolder=await drive.createFolder('tether',left.stateManager.get('.obsidian/plugins')!.driveId,'local-auth');
 const auth=drive.commit({id:'auth-never-touch',name:'data.json',parents:[authFolder.id],mimeType:'application/json',modifiedTime:'2026-01-01'},encode('AUTH'));
 const backup=drive.commit({id:'backup-never-touch',name:'data.json.bak',parents:[left.stateManager.get('.obsidian/plugins/example')!.driveId],mimeType:'application/json',modifiedTime:'2026-01-01'},encode('BACKUP'));
 const outside=drive.commit({id:'other-vault-data',name:'data.json',parents:['another-root'],mimeType:'application/json',modifiedTime:'2026-01-01'},encode('OUTSIDE'));
 await b.adapter.write(extra,'new local edits');await right.queueChange(extra,{kind:'write'});
 await left.changeOtherPluginDataPolicy(false);
 await left.sync();await right.sync();
 assert.equal(left.syncOtherPluginData,false);assert.equal(right.syncOtherPluginData,false);
 assert.equal((await drive.getFile(left.stateManager.get(ROOT)!.driveId)).properties?.tetherSync,'5');
 for(const removedId of [id,cloudOnly.id])assert.equal((await drive.getFile(removedId)).trashed,true);
 for(const keep of [safeId,otherId,auth.id,backup.id,outside.id])assert.ok(!(await drive.getFile(keep)).trashed,keep);
 assert.equal(await a.adapter.read(extra),'extra');assert.equal(await b.adapter.read(extra),'new local edits');
 assert.equal(right.stateManager.pending.has(extra),false);
 assert.equal(right.shouldScheduleLocalChange(extra),false);
 await b.adapter.write('Note.md','normal notes still sync');await right.queueChange('Note.md',{kind:'write'});await right.sync();await left.sync();
 assert.equal(await a.adapter.read('Note.md'),'normal notes still sync');
 const restarted=await b.restart();restarted.syncOtherPluginData=true;await restarted.sync();
 assert.equal(restarted.syncOtherPluginData,false);
 assert.equal(await b.adapter.read(extra),'new local edits');
 assert.equal((await drive.getFile(id)).trashed,true);
});
test('failed Drive trash is retried without deleting local settings',async t=>{
 const {a,left,drive}=await pair(t);const path='.obsidian/plugins/extra/data.json';
 left.syncOtherPluginData=true;await a.adapter.mkdir('.obsidian/plugins/extra');await a.adapter.write(path,'keep on disk');await left.queueChange(path,{kind:'write'});await left.sync();
 const id=left.stateManager.get(path)!.driveId;
 await left.changeOtherPluginDataPolicy(false);
 const trash=drive.trashFile.bind(drive);let interrupted=true;
 drive.trashFile=async fileId=>{if(interrupted && fileId===id){interrupted=false;throw Error('temporary network failure');}await trash(fileId);};
 await assert.rejects(left.sync(),/temporary network failure/);
 assert.ok(!(await drive.getFile(id)).trashed);assert.equal(await a.adapter.read(path),'keep on disk');
 const restarted=await a.restart();restarted.syncOtherPluginData=true;await restarted.sync();
 assert.equal(restarted.syncOtherPluginData,false);assert.equal((await drive.getFile(id)).trashed,true);assert.equal(await a.adapter.read(path),'keep on disk');
});
