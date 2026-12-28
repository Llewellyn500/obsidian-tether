import assert from 'node:assert/strict';
import './reconciliation';
import './encryption';
import './interface';
import './history';
import './authentication';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { access, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SyncEngine } from '../sync/engine';
import { DriveFile, GoogleDriveApiError, GoogleDriveClient } from '../sync/gdrive';
import { StateManager } from '../sync/state';
import { handwritingLayout } from '../sync/handwriting-layout';
import { performance } from 'node:perf_hooks';

const FOLDER = 'application/vnd.google-apps.folder';
(globalThis as any).window = { confirm: () => true, setTimeout };

interface StoredItem extends DriveFile {
	parentId: string;
	content?: string;
	trashed?: boolean;
}

class FakeState {
	state: Record<string, { driveId: string, lastSyncedMtime: number, remoteMtime: string, etag: string }> = {};
	saveCount = 0;

	get(path: string) {
		return this.state[path];
	}

	set(path: string, entry: typeof this.state[string]) {
		this.state[path] = entry;
	}

	remove(path: string) {
		delete this.state[path];
	}

	getStatePath() {
		return '.obsidian/gdrive-sync.json';
	}

	shouldSave() {
		return false;
	}

	async save() {
		this.saveCount++;
	}
}

class FakeDrive {
	async preserveIntervening() { return []; }
	items = new Map<string, StoredItem>();
	createFolderCalls = 0;
	moveCalls: Array<{ id: string, from: string, to: string, name?: string }> = [];
	renameCalls: Array<{ id: string, name: string }> = [];
	trashCalls: string[] = [];
	deleteCalls: string[] = [];
	updateCalls: string[] = [];
	private nextId = 1;

	add(item: StoredItem) {
		this.items.set(item.id, { ...item });
	}

	async listFiles(parentId: string): Promise<DriveFile[]> {
		const snapshot = [...this.items.values()]
			.filter(item => !item.trashed && item.parentId === parentId)
			.map(item => this.driveFile(item));
		await Promise.resolve();
		return snapshot;
	}

	async getFile(id: string): Promise<DriveFile> {
		return this.driveFile(this.required(id));
	}

	async downloadFile(id: string): Promise<ArrayBuffer> {
		return new TextEncoder().encode(this.required(id).content || '').buffer;
	}

	async createFolder(name: string, parentId: string): Promise<DriveFile> {
		this.createFolderCalls++;
		await Promise.resolve();
		const id = `created-${this.nextId++}`;
		const item: StoredItem = {
			id,
			name,
			mimeType: FOLDER,
			createdTime: '2026-01-01T00:00:00.000Z',
			modifiedTime: '2026-01-01T00:00:00.000Z',
			parentId
		};
		this.add(item);
		return this.driveFile(item);
	}

	async moveFile(id: string, from: string, to: string, name?: string): Promise<DriveFile> {
		const item = this.required(id);
		assert.equal(item.parentId, from);
		item.parentId = to;
		if (name) item.name = name;
		this.moveCalls.push({ id, from, to, name });
		return this.driveFile(item);
	}

	async renameFile(id: string, name: string): Promise<DriveFile> {
		const item = this.required(id);
		item.name = name;
		this.renameCalls.push({ id, name });
		return this.driveFile(item);
	}

	async trashFile(id: string): Promise<void> {
		const item = this.required(id);
		if (item.mimeType === FOLDER) {
			const children = await this.listFiles(id);
			assert.equal(children.length, 0, `refused to trash non-empty folder ${id}`);
		}
		item.trashed = true;
		this.trashCalls.push(id);
	}

	async deleteFile(id: string): Promise<void> {
		this.deleteCalls.push(id);
		const removeTree = (itemId: string) => {
			for (const child of this.activeChildren(itemId)) {
				removeTree(child.id);
			}
			this.items.delete(itemId);
		};
		this.required(id);
		removeTree(id);
	}

	async updateFile(id: string): Promise<DriveFile> {
		this.updateCalls.push(id);
		throw new Error(`Unexpected content overwrite of ${id}`);
	}

	activeChildren(parentId: string): StoredItem[] {
		return [...this.items.values()].filter(item => !item.trashed && item.parentId === parentId);
	}

	private required(id: string): StoredItem {
		const item = this.items.get(id);
		if (!item) throw new Error(`Missing fake Drive item ${id}`);
		return item;
	}

	private driveFile(item: StoredItem): DriveFile {
		return {
			id: item.id,
			name: item.name,
			mimeType: item.mimeType,
			createdTime: item.createdTime,
			modifiedTime: item.modifiedTime,
			md5Checksum: item.md5Checksum,
			sha256Checksum: item.content === undefined ? undefined : createHash('sha256').update(item.content).digest('hex'),
			version: item.version,
			headRevisionId: item.headRevisionId,
			appProperties: item.appProperties,
			size: item.size,
			trashed: item.trashed,
			parents: [item.parentId]
		};
	}
}

function file(id: string, name: string, parentId: string, content: string): StoredItem {
	return {
		id,
		name,
		parentId,
		content,
		mimeType: 'text/markdown',
		createdTime: `2026-01-01T00:00:${id.length.toString().padStart(2, '0')}.000Z`,
		modifiedTime: '2026-01-01T00:01:00.000Z',
		md5Checksum: `md5-${content}`,
		size: String(content.length)
	};
}

function folder(id: string, name: string, parentId: string, second: number): StoredItem {
	return {
		id,
		name,
		parentId,
		mimeType: FOLDER,
		createdTime: `2026-01-01T00:00:${second.toString().padStart(2, '0')}.000Z`,
		modifiedTime: `2026-01-01T00:00:${second.toString().padStart(2, '0')}.000Z`
	};
}

function makeEngine(drive: FakeDrive, state = new FakeState()) {
	const app = {
		vault: { configDir: '.obsidian' },
		workspace: {
			getLeavesOfType: () => [],
			getActiveFile: () => null,
			iterateAllLeaves: () => {}
		}
	};
	const statusBar = { setText: () => {} };
	const engine = new SyncEngine(app as any, drive as any, state as any, 'selected-root', statusBar as any);
	return {
		engine: engine as unknown as {
			ensureRemotePathByPath(path: string, rootId: string): Promise<string>;
			listCanonicalRemoteItems(folderId: string, parentPath: string): Promise<DriveFile[]>;
		},
		state
	};
}

test('three concurrent folder resolutions create one Drive folder', async () => {
	const drive = new FakeDrive();
	const { engine } = makeEngine(drive);

	const ids = await Promise.all([
		engine.ensureRemotePathByPath('00 Home', 'root'),
		engine.ensureRemotePathByPath('00 home', 'root'),
		engine.ensureRemotePathByPath('00 Home', 'root')
	]);

	assert.equal(new Set(ids).size, 1);
	assert.equal(drive.createFolderCalls, 1);
	assert.equal(drive.activeChildren('root').length, 1);
});

test('duplicate folders merge recursively before empty sources are trashed', async () => {
	const drive = new FakeDrive();
	drive.add(folder('docs-old', 'Docs', 'root', 1));
	drive.add(folder('docs-new', 'docs', 'root', 2));
	drive.add(file('file-a', 'a.md', 'docs-old', 'A'));
	drive.add(file('file-b', 'b.md', 'docs-new', 'B'));
	drive.add(file('copy-old', 'copy.md', 'docs-old', 'same'));
	drive.add(file('copy-new', 'copy.md', 'docs-new', 'same'));
	drive.add(folder('sub-old', 'Sub', 'docs-old', 3));
	drive.add(folder('sub-new', 'sub', 'docs-new', 4));
	drive.add(file('nested-a', 'one.md', 'sub-old', 'one'));
	drive.add(file('nested-b', 'two.md', 'sub-new', 'two'));

	const { engine, state } = makeEngine(drive);
	state.set('Docs', { driveId: 'docs-new', lastSyncedMtime: 0, remoteMtime: '', etag: '' });
	await engine.listCanonicalRemoteItems('root', '');

	const rootFolders = drive.activeChildren('root').filter(item => item.mimeType === FOLDER);
	assert.deepEqual(rootFolders.map(item => item.id), ['docs-old']);
	const subFolders = drive.activeChildren('docs-old').filter(item => item.mimeType === FOLDER);
	assert.deepEqual(subFolders.map(item => item.id), ['sub-old']);
	assert.deepEqual(
		drive.activeChildren('docs-old').filter(item => item.mimeType !== FOLDER).map(item => item.id).sort(),
		['copy-old', 'file-a', 'file-b']
	);
	assert.deepEqual(drive.activeChildren('sub-old').map(item => item.id).sort(), ['nested-a', 'nested-b']);
	assert.equal(state.get('Docs')?.driveId, 'docs-old');
	assert.deepEqual(drive.trashCalls.sort(), ['copy-new', 'docs-new', 'sub-new']);
	assert.equal(drive.deleteCalls.length, 0);
});

test('differing same-name files survive folder merge and later rediscovery', async () => {
	const drive = new FakeDrive();
	drive.add(folder('docs-old', 'Docs', 'root', 1));
	drive.add(folder('docs-new', 'Docs', 'root', 2));
	drive.add(file('same-old', 'same.md', 'docs-old', 'old content'));
	drive.add(file('same-new', 'same.md', 'docs-new', 'new content'));

	const first = makeEngine(drive);
	first.state.set('Docs/same.md', { driveId: 'same-new', lastSyncedMtime: 1, remoteMtime: '', etag: '' });
	await first.engine.listCanonicalRemoteItems('root', '');

	const active = drive.activeChildren('docs-old').filter(item => item.mimeType !== FOLDER);
	assert.deepEqual(active.map(item => item.id).sort(), ['same-new', 'same-old']);
	assert.equal(new Set(active.map(item => item.name.toLowerCase())).size, 2);
	assert.deepEqual(active.map(item => item.content).sort(), ['new content', 'old content']);
	assert.equal(drive.updateCalls.length, 0);
	assert.equal(drive.deleteCalls.length, 0);

	const second = makeEngine(drive);
	await second.engine.listCanonicalRemoteItems('root', '');
	await second.engine.listCanonicalRemoteItems('docs-old', 'Docs');

	assert.deepEqual(drive.activeChildren('docs-old').map(item => item.id).sort(), ['same-new', 'same-old']);
	assert.equal(drive.updateCalls.length, 0);
	assert.equal(drive.deleteCalls.length, 0);
});

test('push preserves Drive-only files and folders', async () => {
	const drive = new FakeDrive();
	drive.add(file('keep', 'keep.md', 'root', 'keep'));
	drive.add(folder('old-folder', 'Old Structure', 'root', 1));
	drive.add(file('old-file', 'forgotten.md', 'old-folder', 'old'));

	const { engine } = makeEngine(drive);
	const subject = engine as any;
	subject.app.vault = { adapter: {
		list: async () => ({ files: ['keep.md'], folders: [] }),
		stat: async () => ({ type: 'file', mtime: 100, ctime: 100, size: 4 }),
		readBinary: async () => new TextEncoder().encode('keep').buffer,
	} };
	await subject.pushToRemote('root');

	assert.deepEqual(drive.deleteCalls, []);
	assert.deepEqual(drive.trashCalls, []);
	assert.deepEqual(drive.activeChildren('root').map(item => item.name), ['keep.md', 'Old Structure']);
	assert.equal(drive.activeChildren('old-folder').length, 1);
});

test('pull preserves a divergent note and saves a separate verified copy', async () => {
	const drive = new FakeDrive();
	drive.add(file('note', 'note.md', 'root', 'remote'));

	const { engine } = makeEngine(drive);
	const subject = engine as any;
	const bytes = new Map([['note.md', new TextEncoder().encode('local').buffer]]);
	subject.app.vault = { adapter: {
		exists: async (path: string) => bytes.has(path),
		stat: async (path: string) => bytes.has(path) ? { type: 'file', mtime: 100, ctime: 100, size: bytes.get(path)!.byteLength } : null,
		readBinary: async (path: string) => bytes.get(path),
		writeBinary: async (path: string, buffer: ArrayBuffer) => { bytes.set(path, buffer); },
		rename: async (from: string, to: string) => { bytes.set(to, bytes.get(from)!); bytes.delete(from); }
	} };
	const remote = await drive.getFile('note');
	await subject.processRemoteFile('note.md', remote);
	assert.equal(subject.stats.conflicts.length, 1);
	assert.equal(new TextDecoder().decode(bytes.get('note.md')), 'local');
	assert.equal(new TextDecoder().decode(bytes.get(subject.stats.conflicts[0].path)), 'remote');
	assert.equal(subject.stateManager.get('note.md'), undefined);

	drive.add(file('bad', 'bad.md', 'root', 'expected'));
	const bad = await drive.getFile('bad');
	subject.client.downloadFile = async () => new TextEncoder().encode('tampered').buffer;
	await assert.rejects(subject.processRemoteFile('bad.md', bad), /checksum verification/);
	assert.equal(bytes.has('bad.md'), false);
});

test('a failed change page keeps the original cursor, and idle polling transfers no content', async () => {
	const drive = new FakeDrive();
	const { engine, state } = makeEngine(drive);
	const subject = engine as any;
	const cursor = () => (state.get('__VAULT_ROOT__') as any).changeToken;
	state.set('__VAULT_ROOT__', { driveId: 'root', etag: '', remoteMtime: '', lastSyncedMtime: 0, changeToken: 'start' } as any);
	const tokens: string[] = [];
	let interrupted = true;
	subject.client.listChangesPage = async (token: string) => {
		tokens.push(token);
		if (token === 'start') return { changes: [], nextPageToken: 'page-2' };
		if (interrupted) throw new Error('Connection lost');
		return { changes: [], newStartPageToken: 'current' };
	};
	for (const method of ['getStartPageToken', 'listFiles', 'downloadFile']) {
		subject.client[method] = async () => assert.fail(`Unexpected call to ${method}`);
	}

	await assert.rejects(subject.pullFromRemote('root'), /Connection lost/);
	assert.equal(cursor(), 'start');
	interrupted = false;
	await subject.pullFromRemote('root');
	assert.equal(cursor(), 'current');
	await subject.pullFromRemote('root');
	assert.deepEqual(tokens, ['start', 'page-2', 'start', 'page-2', 'current']);
});

test('two clients that upload against one Drive revision surface a recovery copy', async () => {
	const drive = new FakeDrive();
	drive.add({ ...file('note', 'note.md', 'root', 'original'), version: '1', headRevisionId: 'initial' });
	const initial = await drive.getFile('note');
	const revisions: string[] = [];
	let releaseFirst!: () => void;
	let releaseSecond!: () => void;
	const firstMayCommit = new Promise<void>(resolve => { releaseFirst = resolve; });
	const firstVerified = new Promise<void>(resolve => { releaseSecond = resolve; });

	function client(local: string) {
		const { engine, state } = makeEngine(drive);
		const subject = engine as any;
		const files = new Map([['note.md', new TextEncoder().encode(local).buffer]]);
		state.set('note.md', {
			driveId: 'note', etag: initial.sha256Checksum!, remoteMtime: initial.modifiedTime,
			lastSyncedMtime: 10, localCtime: 10, localSize: 8,
		} as any);
		subject.app.vault = { adapter: {
			exists: async (path: string) => files.has(path),
			stat: async (path: string) => files.has(path) ? { type: 'file', ctime: 100, mtime: 100, size: files.get(path)!.byteLength } : null,
			readBinary: async (path: string) => files.get(path),
			writeBinary: async (path: string, bytes: ArrayBuffer) => { files.set(path, bytes); },
			rename: async (from: string, to: string) => { files.set(to, files.get(from)!); files.delete(from); },
		} };
		return { subject, files };
	}

	(drive as any).updateFile = async (id: string, bytes: ArrayBuffer, _mime: string, _progress: unknown, base: string) => {
		assert.equal(base, 'initial');
		const content = new TextDecoder().decode(bytes);
		if (content === 'first') {
			await firstMayCommit;
		} else {
			releaseFirst();
			await firstVerified;
		}
		revisions.push(content);
		const revision = String(revisions.length + 1);
		drive.add({
			...file(id, 'note.md', 'root', content), version: revision, headRevisionId: revision,
			appProperties: { tetherBaseRevision: base },
		});
		return drive.getFile(id);
	};

	const first = client('first');
	const second = client('second');
	const left = first.subject.processLocalPath('note.md', 'root').finally(releaseSecond);
	const right = second.subject.processLocalPath('note.md', 'root');
	await Promise.all([left, right]);
	await first.subject.processRemoteFile('note.md', await drive.getFile('note'));
	assert.deepEqual(revisions, ['first', 'second']);
	assert.equal(new TextDecoder().decode(first.files.get('note.md')), 'first');
	const conflict = first.subject.stats.conflicts[0];
	assert.equal(new TextDecoder().decode(first.files.get(conflict.path)), 'second');
});

const inventoryTestCount = Number(process.env.TETHER_STRESS_FILES || 3000);
test(`initial verification and second poll on ${inventoryTestCount.toLocaleString()} matching mock notes`, async (t) => {
	const drive = new FakeDrive();
	const { engine, state } = makeEngine(drive);
	const subject = engine as any;
	const count = inventoryTestCount;
	const bytes = new TextEncoder().encode('unchanged').buffer;
	for (let number = 0; number < count; number++) {
		drive.add(file(`id-${number}`, `note-${number}.md`, 'root', 'unchanged'));
	}
	state.set('__VAULT_ROOT__', { driveId: 'root', etag: '', remoteMtime: '', lastSyncedMtime: 0 });
	let readCount = 0;
	let listCount = 0;
	let contentRequests = 0;
	const listFiles = drive.listFiles.bind(drive);
	subject.client.listFiles = async (id: string) => {
		listCount++;
		return listFiles(id);
	};
	subject.client.getStartPageToken = async () => 'start';
	subject.client.listChangesPage = async () => ({ changes: [], newStartPageToken: 'start' });
	subject.client.downloadFile = async () => { contentRequests++; return bytes; };
	subject.app.vault = { adapter: {
		stat: async () => ({ type: 'file', mtime: 100, ctime: 100, size: bytes.byteLength }),
		readBinary: async () => { readCount++; return bytes; },
	} };

	const started = performance.now();
	await subject.pullFromRemote('root');
	const initialMs = performance.now() - started;
	assert.equal(readCount, count);
	assert.equal(listCount, 1);
	assert.equal(subject.stats.processed, count);
	const steady = performance.now();
	await subject.pullFromRemote('root');
	const steadyMs = performance.now() - steady;
	assert.equal(readCount, count);
	assert.equal(listCount, 1);
	assert.equal(contentRequests, 0);
	t.diagnostic(`Mock: ${initialMs.toFixed(1)} ms initial, ${steadyMs.toFixed(2)} ms idle. Idle used one change page, zero vault reads and zero content requests.`);
});

test('folder creation retries reuse one pre-generated Drive ID', async () => {
	const client = new GoogleDriveClient('token') as any;
	const requests: any[] = [];
	client.request = async (options: any) => {
		requests.push(options);
		if (options.url.includes('generateIds')) {
			return { json: { ids: ['fixed-folder-id'] } };
		}
		if (options.method === 'POST') {
			const body = JSON.parse(options.body);
			assert.equal(body.id, 'fixed-folder-id');
			throw new GoogleDriveApiError(409, 'Already exists');
		}
		return {
			json: {
				id: 'fixed-folder-id',
				name: 'Notes',
				mimeType: FOLDER,
				createdTime: '2026-01-01T00:00:00.000Z',
				modifiedTime: '2026-01-01T00:00:00.000Z',
				parents: ['root'],
				trashed: false
			}
		};
	};

	const created = await client.createFolder('Notes', 'root');
	assert.equal(created.id, 'fixed-folder-id');
	assert.equal(requests.filter(request => request.method === 'POST').length, 1);
});

test('range downloads request only the selected bytes', async () => {
	const client = new GoogleDriveClient('token') as any;
	client.request = async (options: any) => {
		assert.equal(options.method, 'GET');
		assert.equal(options.headers.Range, 'bytes=2097152-4194303');
		return { status: 206, arrayBuffer: new ArrayBuffer(2 * 1024 * 1024) };
	};

	const chunk = await client.downloadFileRange('large-video', 2 * 1024 * 1024, 4 * 1024 * 1024 - 1);
	assert.equal(chunk.status, 206);
	assert.equal(chunk.content.byteLength, 2 * 1024 * 1024);
});

test('a failed folder creation invocation keeps its generated ID reserved', async () => {
	const reservations = new Map<string, Promise<string>>();
	const firstClient = new GoogleDriveClient('token-1', undefined, undefined, reservations) as any;
	const replacementClient = new GoogleDriveClient('token-2', undefined, undefined, reservations) as any;
	let generatedIds = 0;
	let postCalls = 0;
	const postedIds: string[] = [];

	const request = async (options: any) => {
		if (options.url.includes('generateIds')) {
			generatedIds++;
			return { json: { ids: [`reserved-${generatedIds}`] } };
		}
		if (options.method === 'POST') {
			postCalls++;
			const body = JSON.parse(options.body);
			postedIds.push(body.id);
			if (postCalls === 1) {
				throw new GoogleDriveApiError(0, 'Timed out');
			}
			return {
				json: {
					id: body.id,
					name: body.name,
					mimeType: FOLDER,
					createdTime: '2026-01-01T00:00:00.000Z',
					modifiedTime: '2026-01-01T00:00:00.000Z',
					parents: body.parents,
					trashed: false
				}
			};
		}
		throw new GoogleDriveApiError(404, 'Not found');
	};
	firstClient.request = request;
	replacementClient.request = request;

	await assert.rejects(firstClient.createFolder('Notes', 'root'));
	const created = await replacementClient.createFolder('notes', 'root');

	assert.equal(created.id, 'reserved-1');
	assert.equal(generatedIds, 1);
	assert.deepEqual(postedIds, ['reserved-1', 'reserved-1']);
});

test('state saves serialize and finish with the newest snapshot on disk', async () => {
	let startFirstWrite!: () => void;
	let releaseFirstWrite!: () => void;
	const firstWriteStarted = new Promise<void>(resolve => { startFirstWrite = resolve; });
	const firstWriteReleased = new Promise<void>(resolve => { releaseFirstWrite = resolve; });
	const committedWrites: string[] = [];
	let writeCalls = 0;
	const plugin = {
		app: {
			vault: {
				configDir: '.obsidian',
				adapter: {
					read: async () => '{}',
					exists: async () => false,
					rename: async () => {},
					write: async (_path: string, data: string) => {
						writeCalls++;
						if (writeCalls === 1) {
							startFirstWrite();
							await firstWriteReleased;
						}
						committedWrites.push(data);
					}
				}
			}
		}
	};
	const state = new StateManager(plugin);
	const entry = (driveId: string) => ({
		driveId,
		lastSyncedMtime: 0,
		remoteMtime: '2026-01-01T00:00:00.000Z',
		etag: ''
	});

	state.set('first.md', entry('first'));
	const firstSave = state.save();
	await firstWriteStarted;
	state.set('second.md', entry('second'));
	const secondSave = state.save();
	releaseFirstWrite();
	await Promise.all([firstSave, secondSave]);

	assert.equal(committedWrites.length, 2);
	assert.equal(JSON.parse(committedWrites[0])['second.md'], undefined);
	assert.equal(JSON.parse(committedWrites[1])['second.md'].driveId, 'second');
	assert.equal(state.hasUnsavedChanges(), false);
});

test('a disposable vault recovers its previous state after an interrupted promotion', async () => {
	const vault = await mkdtemp(join(tmpdir(), 'tether-vault-'));
	try {
		await mkdir(join(vault, '.obsidian'));
		let interrupt = false;
		const adapter = {
			exists: (path: string) => access(join(vault, path)).then(() => true, () => false),
			read: (path: string) => readFile(join(vault, path), 'utf8'),
			write: (path: string, text: string) => writeFile(join(vault, path), text),
			remove: (path: string) => rm(join(vault, path)),
			rename: (from: string, to: string) => {
				if (interrupt && from.endsWith('.tether-part')) throw new Error('Simulated interruption');
				return rename(join(vault, from), join(vault, to));
			}
		};
		const plugin = { app: { vault: { adapter } } };
		const before = new StateManager(plugin);
		const root = { driveId: 'root', etag: '', remoteMtime: '', lastSyncedMtime: 0 };
		before.set('__VAULT_ROOT__', { ...root, changeToken: 'old' });
		await before.save();
		interrupt = true;
		before.set('__VAULT_ROOT__', { ...root, changeToken: 'uncommitted' });
		await assert.rejects(before.save(), /Simulated interruption/);

		const restarted = new StateManager(plugin);
		await restarted.load();
		assert.equal(restarted.get('__VAULT_ROOT__')?.changeToken, 'old');
	} finally {
		await rm(vault, { recursive: true, force: true });
	}
});
test('handwriting keeps the dominant writing layout and rejects invalid sidecars', () => {
	const anchor = (width: number, fontPx: number) => ({ lineAnchor: { width, fontPx } });
	assert.deepEqual(handwritingLayout({ surface: 'inline', strokes: [anchor(355, 13.6), anchor(700, 16), anchor(355, 13.6)] }), { width: 355, fontPx: 13.6 });
	assert.equal(handwritingLayout({ surface: 'pdf', strokes: [anchor(355, 13.6)] }), null);
	assert.equal(handwritingLayout({ surface: 'inline', strokes: [anchor(NaN, 16), anchor(355, Infinity), null, {}] }), null);
	assert.equal(handwritingLayout(null), null);
});

test('hidden handwriting files are inventoried and transferred without changing coordinates', async () => {
	const { engine } = makeEngine(new FakeDrive());
	const subject = engine as any;
	const path = '.handwriting/page-id.json';
	const bytes = new TextEncoder().encode(JSON.stringify({ surface: 'inline', strokes: [{ pts: [110.29, 2054.6, 0.084, 0], lineAnchor: { line: 31, top: 2022.64, width: 355, fontPx: 13.6 } }] })).buffer;
	const stat = { type: 'file', mtime: 100, size: bytes.byteLength };
	const writes = new Map<string, ArrayBuffer>();
	subject.app.vault = { adapter: {
		list: async (folder: string) => folder === '' ? { files: [], folders: ['.handwriting'] } : { files: [path], folders: [] },
		exists: async (name: string) => name === path || writes.has(name),
		stat: async (name: string) => name === path ? stat : null,
		readBinary: async () => bytes,
		writeBinary: async (name: string, data: ArrayBuffer) => { writes.set(name, data); },
		rename: async (from: string, to: string) => { writes.set(to, writes.get(from)!); writes.delete(from); },
		remove: async (name: string) => { writes.delete(name); }
	} };
	const paths = await subject.collectLocalPathSet('');
	assert.ok(paths.has(path));
	const upload = await subject.readStableLocalFile(path, stat);
	subject.client.downloadFile = async () => upload.content;
	const remote = { id: 'ink', size: String(bytes.byteLength), sha256Checksum: createHash('sha256').update(new Uint8Array(bytes)).digest('hex') };
	subject.client.getFile = async () => remote;
	await subject.downloadAndWrite(path, remote, stat);
	assert.deepEqual(new Uint8Array(writes.get(path)!), new Uint8Array(bytes));
});
