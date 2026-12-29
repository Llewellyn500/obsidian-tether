import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { TFile } from 'obsidian';
import { GoogleDriveClient, DriveFile, DriveRevision, HISTORY_DOWNLOAD_LIMIT } from '../sync/gdrive';
import { digest } from '../sync/content';
import { ROOT } from '../sync/state';
import { disposableVault } from './vault';

const encode = (text: string) => new TextEncoder().encode(text).buffer;
const currentBytes = encode('current content');
const historicalBytes = encode('previous content');
const checksum = (bytes: ArrayBuffer) => createHash('md5').update(new Uint8Array(bytes)).digest('hex');
const folderMime = 'application/vnd.google-apps.folder';

test('history lists paginated Drive revisions without pinning, validates raw download and invokes decode hook', async () => {
	const api = new GoogleDriveClient('unused');
	const calls: { method: string; url: URL }[] = [];
	let kept = false, raw = historicalBytes, size = String(historicalBytes.byteLength);
	(api as any).request = async ({ url, method, body }: any) => {
		const parsed = new URL(url);
		calls.push({ method, url: parsed });
		if (method === 'PATCH') {
			assert.equal(JSON.parse(body).keepForever, true);
			kept = true;
			return { json: { id: 'r1', keepForever: true } };
		}
		if (parsed.searchParams.get('alt') === 'media') return { arrayBuffer: raw };
		if (parsed.pathname.endsWith('/revisions')) return { json: {
			revisions: [{ id: 'r1', modifiedTime: '2026-01-01' }], nextPageToken: 'next token'
		} };
		return { json: { id: 'r1', size, keepForever: kept, md5Checksum: checksum(historicalBytes) } };
	};
	await api.listRevisionsPage('file', 'first token');
	assert.equal(calls[0].url.searchParams.get('pageToken'), 'first token');
	assert.equal(calls[0].method, 'GET');
	await assert.rejects(api.downloadRevision('file', 'r1'), /Keep this version/);
	assert.ok(calls.every(call => call.method !== 'PATCH' && call.url.searchParams.get('alt') !== 'media'));
	await api.pinRevision('file', 'r1');
	let decoded = 0;
	(api as any).decodeRevisionContent = async (fileId: string, bytes: ArrayBuffer) => {
		assert.equal(fileId, 'file');
		assert.deepEqual(bytes, historicalBytes);
		decoded++;
		return encode('decoded');
	};
	assert.deepEqual(await api.downloadRevision('file', 'r1'), encode('decoded'));
	assert.equal(decoded, 1);
	raw = encode('corrupt content!');
	await assert.rejects(api.downloadRevision('file', 'r1'), /integrity/);
	assert.equal(decoded, 1);
	size = String(HISTORY_DOWNLOAD_LIMIT + 1);
	const mediaBefore = calls.filter(call => call.url.searchParams.get('alt') === 'media').length;
	await assert.rejects(api.downloadRevision('file', 'r1'), /too large/);
	assert.equal(calls.filter(call => call.url.searchParams.get('alt') === 'media').length, mediaBefore);
});

async function fixture(t: import('node:test').TestContext, filePath = 'Note.md') {
	const drive: DriveFile = {
		id: 'file', name: filePath.split('/').pop()!, mimeType: 'application/octet-stream', modifiedTime: '2026-01-02',
		headRevisionId: 'head', sha256Checksum: digest(currentBytes), size: String(currentBytes.byteLength),
		parents: [filePath.includes('/') ? 'child' : 'vault']
	};
	const root: DriveFile = { id: 'vault', name: 'Vault', mimeType: folderMime, modifiedTime: '2026-01-01', parents: ['parent'] };
	const child: DriveFile = { id: 'child', name: 'Folder', mimeType: folderMime, modifiedTime: '2026-01-01', parents: ['vault'] };
	const old: DriveRevision = { id: 'r1', modifiedTime: '2026-01-01', size: String(historicalBytes.byteLength), md5Checksum: checksum(historicalBytes) };
	const pinned: string[] = [], requests: string[] = [];
	const client = {
		async getFile(id: string) { requests.push('file:' + id); return { ...(id === 'vault' ? root : id === 'child' ? child : drive) }; },
		async listRevisionsPage(id: string, token?: string) { requests.push('list:' + id + (token || '')); return { revisions: [old] }; },
		async getRevision(_id: string, revisionId: string) { return { ...old, id: revisionId, keepForever: pinned.includes(revisionId) }; },
		async pinRevision(_id: string, revisionId: string) { if (!pinned.includes(revisionId)) pinned.push(revisionId); },
		async downloadFile(id: string) { requests.push('download:' + id); return currentBytes.slice(0); },
		async downloadRevision(_id: string, revisionId: string) {
			assert.ok(pinned.includes(revisionId));
			return historicalBytes.slice(0);
		}
	};
	const local = await disposableVault(client as any, 'parent');
	t.after(local.cleanup);
	if (filePath.includes('/')) await local.adapter.mkdir('Folder');
	await local.adapter.writeBinary(filePath, currentBytes);
	const engine = await local.restart();
	engine.stateManager.set(ROOT, { driveId: root.id, folder: true, protocol: '2', etag: '', remoteMtime: '', lastSyncedMtime: 0 });
	if (filePath.includes('/')) engine.stateManager.set('Folder', { driveId: 'child', folder: true, etag: '', remoteMtime: '', lastSyncedMtime: 0 });
	const stat = (await local.adapter.stat(filePath))!;
	engine.stateManager.set(filePath, { driveId: drive.id, etag: drive.sha256Checksum!, revision: 'head',
		remoteMtime: drive.modifiedTime, lastSyncedMtime: stat.mtime, localCtime: stat.ctime, localSize: stat.size });
	const note = Object.assign(new TFile(), { path: filePath });
	Object.assign(engine.app.vault, {
		getAbstractFileByPath: () => note,
		process: async (_file: any, fn: (text: string) => string) => local.adapter.write(filePath, fn(await local.adapter.read(filePath))),
		createBinary: async (path: string, bytes: ArrayBuffer) => {
			assert.equal(await local.adapter.exists(path), false);
			await local.adapter.writeBinary(path, bytes);
		}
	});
	return { engine, local, old, pinned, client, requests, drive, root, child, filePath, note };
}

test('history lists safely, pins only selected versions, preserves current head and journals restoration', async t => {
	const { engine, local, old, pinned, filePath } = await fixture(t);
	const snapshot = await engine.historySnapshot(filePath);
	assert.equal(snapshot.localHash, digest(currentBytes));
	assert.deepEqual((await engine.historyPage(snapshot)).revisions, [old]);
	assert.deepEqual(pinned, []);
	await assert.rejects(engine.openHistoryVersion(snapshot, old, false), /Keep and preview/);
	assert.deepEqual(pinned, []);
	assert.deepEqual(await engine.openHistoryVersion(snapshot, old, true), historicalBytes);
	assert.deepEqual(pinned, ['r1']);
	assert.equal(await engine.restoreHistoryVersion(snapshot, old, false), filePath);
	assert.deepEqual(pinned, ['r1', 'head']);
	assert.equal(await local.adapter.read(filePath), 'previous content');
	assert.equal(engine.stateManager.pending.get(filePath)?.kind, 'write');
	const restarted = await local.restart();
	assert.equal(restarted.stateManager.pending.get(filePath)?.kind, 'write');
});

test('history rejects stale local edits and newer Drive revisions before replacing anything', async t => {
	const { engine, local, old, pinned, filePath, drive } = await fixture(t);
	const snapshot = await engine.historySnapshot(filePath);
	await engine.openHistoryVersion(snapshot, old, true);
	await local.adapter.write(filePath, 'new local edits');
	await assert.rejects(engine.restoreHistoryVersion(snapshot, old, false), /changed since/);
	assert.equal(await local.adapter.read(filePath), 'new local edits');
	assert.deepEqual(pinned, ['r1']);
	drive.headRevisionId = 'different';
	await assert.rejects(engine.openHistoryVersion(snapshot, old, true), /newer version/);
	await assert.rejects(engine.restoreHistoryVersion(snapshot, old, false), /newer version/);
	assert.equal(await local.adapter.read(filePath), 'new local edits');
});

test('history refuses files moved outside vault even if the local index still maps their ID', async t => {
	const { engine, old, pinned, child } = await fixture(t, 'Folder/Note.md');
	const snapshot = await engine.historySnapshot('Folder/Note.md');
	child.parents = ['outside'];
	await assert.rejects(engine.historyPage(snapshot), /folder moved/);
	await assert.rejects(engine.openHistoryVersion(snapshot, old, true), /folder moved/);
	assert.deepEqual(pinned, []);
});

test('version copy is non-destructive for attachments and skips existing names', async t => {
	const { engine, local, old, filePath, pinned } = await fixture(t, 'Photo.png');
	const snapshot = await engine.historySnapshot(filePath);
	assert.equal(snapshot.localHash, undefined);
	await engine.openHistoryVersion(snapshot, old, true);
	await local.adapter.write('Photo (restored 2026-01-01).png', 'untouched');
	await assert.rejects(engine.restoreHistoryVersion(snapshot, old, false), /separate copy/);
	assert.equal(await engine.restoreHistoryVersion(snapshot, old, true), 'Photo (restored 2026-01-01 2).png');
	assert.deepEqual(await local.adapter.readBinary(filePath), currentBytes);
	assert.equal(await local.adapter.read('Photo (restored 2026-01-01).png'), 'untouched');
	assert.deepEqual(await local.adapter.readBinary('Photo (restored 2026-01-01 2).png'), historicalBytes);
	assert.deepEqual(pinned, ['r1']);
	assert.ok(engine.stateManager.pending.has('Photo (restored 2026-01-01 2).png'));
});

test('a Drive change while pinning the current revision prevents stale replacement', async t => {
	const { engine, local, old, client, drive, filePath } = await fixture(t);
	const snapshot = await engine.historySnapshot(filePath);
	await engine.openHistoryVersion(snapshot, old, true);
	const pin = client.pinRevision.bind(client);
	client.pinRevision = async (fileId, revisionId) => {
		await pin(fileId, revisionId);
		drive.headRevisionId = 'new-head';
	};
	await assert.rejects(engine.restoreHistoryVersion(snapshot, old, false), /changed while preserving/);
	assert.equal(await local.adapter.read(filePath), 'current content');
});

test('current history head is previewed without pinning and rejects corrupt or stale data', async t => {
 const f = await fixture(t);
 const snapshot = await f.engine.historySnapshot(f.filePath);
 assert.deepEqual(await f.engine.historyCurrent(snapshot),currentBytes);
 assert.deepEqual(f.pinned,[]);
 f.client.downloadFile = async () => historicalBytes;
 await assert.rejects(f.engine.historyCurrent(snapshot),/integrity verification/);
 f.drive.headRevisionId = 'changed';
 await assert.rejects(f.engine.historyCurrent(snapshot),/newer version/);
 assert.deepEqual(f.pinned,[]);
});