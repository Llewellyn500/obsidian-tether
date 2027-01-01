import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { Platform, TFile } from 'obsidian';
import { VaultCipher, ENCRYPTED_CHUNK_BYTES, ENCRYPTED_HEADER_PROPERTY, encryptionConfig, encryptionProperties } from '../sync/encryption';
import { GoogleDriveClient, GoogleDriveApiError, type DriveFile } from '../sync/gdrive';
import { digest } from '../sync/content';
import { ROOT } from '../sync/state';
import { conversionPlan, convertDriveVault, CONVERSION_PROTOCOL, retainedEncryptionConfig } from '../sync/conversion';
import { disposableVault } from './vault';

const passphrase = 'example test passphrase only';
const bytes = (text: string) => new TextEncoder().encode(text).buffer;
const FOLDER = 'application/vnd.google-apps.folder';
async function wire(cipher: VaultCipher, id: string, plain: ArrayBuffer) {
	const sealed = await cipher.seal(id, plain, digest(plain));
	const result = new Uint8Array(sealed.source.byteLength);
	for (let start = 0; start < result.length; start += ENCRYPTED_CHUNK_BYTES) {
		result.set(new Uint8Array(await sealed.source.read(start, Math.min(start + ENCRYPTED_CHUNK_BYTES, result.length))), start);
	}
	assert.equal(sealed.wireChecksum(), digest(result.buffer));
	return { result, property: sealed.property };
}

test('encrypted format authenticates the whole file, header, every range and original file identity', async () => {
	const cipher = await VaultCipher.create(passphrase), second = await VaultCipher.unlock(cipher.config, passphrase);
	await assert.rejects(VaultCipher.unlock(cipher.config, 'wrong passphrase'), /does not unlock/);
	assert.deepEqual(encryptionConfig(encryptionProperties(cipher.config)), cipher.config);
	for (const plain of [bytes('private note'), new ArrayBuffer(0), new Uint8Array(ENCRYPTED_CHUNK_BYTES * 2 + 73).map((_, i) => i % 251).buffer]) {
		const { result, property } = await wire(cipher, 'test-file-id', plain);
		assert.ok(property.length + ENCRYPTED_HEADER_PROPERTY.length <= 124);
		const header = await second.readHeader('test-file-id', property);
		assert.equal(header.size, plain.byteLength); assert.equal(header.checksum, digest(plain));
		assert.deepEqual(await second.open('test-file-id', result.buffer), plain);
		const another = await wire(cipher, 'test-file-id', plain);
		assert.notDeepEqual(result, another.result, 'same content uses a fresh revision key');
		await assert.rejects(second.open('other-id', result.buffer), /authentication/);
		const corrupted = result.slice(); corrupted[corrupted.length - 1] ^= 1;
		await assert.rejects(second.open('test-file-id', corrupted.buffer), /authentication/);
		await assert.rejects(second.open('test-file-id', result.buffer.slice(0, -1)), /authentication/);
		if (plain.byteLength > ENCRYPTED_CHUNK_BYTES) {
			const lo = ENCRYPTED_CHUNK_BYTES - 19, hi = ENCRYPTED_CHUNK_BYTES + 103;
			assert.deepEqual(await second.openRange('test-file-id', header, lo, hi, async (start, end) => result.buffer.slice(start, end + 1)), plain.slice(lo, hi + 1));
			await assert.rejects(second.openRange('test-file-id', header, lo, hi, async (start, end) => {
				const range = new Uint8Array(result.buffer.slice(start, end + 1)); range[range.length - 1] ^= 1; return range.buffer;
			}), /authentication/);
		}
	}
});

test('encrypted streaming upload reads a sequential bounded source and fails before final commit on changed content', async () => {
	const cipher = await VaultCipher.create(passphrase);
	const original = new Uint8Array(ENCRYPTED_CHUNK_BYTES * 4 + 3).fill(23);
	const source = { byteLength: original.length, read: async (start: number, end: number) => {
		assert.ok(end - start <= ENCRYPTED_CHUNK_BYTES);
		const part = original.slice(start, end); if (end === original.length) part[0] ^= 1; return part.buffer;
	}};
	const sealed = await cipher.seal('file', source, digest(original.buffer));
	await assert.rejects(async () => {
		for (let s = 0; s < sealed.source.byteLength; s += ENCRYPTED_CHUNK_BYTES) await sealed.source.read(s, Math.min(s + ENCRYPTED_CHUNK_BYTES, sealed.source.byteLength));
	}, /changed while encrypting/);
});

// Transport fixture exercises the actual Drive client and sync engine, including
// resumable HTTP payloads and change pages. It never reaches a real account.
class Transport {
	files = new Map<string, DriveFile>();
	contents = new Map<string, ArrayBuffer>();
	revisions = new Map<string, string[]>();
	revisionData = new Map<string, ArrayBuffer>();
	kept = new Set<string>();
	rangeRequests = 0;
	events: string[] = [];
	sessions = new Map<string, { meta: DriveFile; data: Uint8Array; position: number; }>();
	next = 0;
	constructor() { this.files.set('parent', { id: 'parent', name: 'Parent', mimeType: FOLDER, modifiedTime: '2026-01-01' }); }
	set(file: DriveFile) { this.files.set(file.id, file); this.events.push(file.id); return file; }
	client(cipher?: VaultCipher) {
		const api = new GoogleDriveClient('not-a-token'); api.vaultCipher = cipher;
		(api as any).request = async ({ url, method = 'GET', body, headers }: any) => {
			const u = new URL(url), path = u.pathname;
			const json = (value: unknown) => ({ json: value, status: 200 });
			const get = (id: string) => { const f = this.files.get(id); if (!f) throw new GoogleDriveApiError(404, 'missing'); return f; };
			if (path.endsWith('/generateIds')) return json({ ids: ['item-' + (++this.next)] });
			if (path.endsWith('/startPageToken')) return json({ startPageToken: String(this.events.length) });
			if (path.endsWith('/changes')) return json({ changes: [...new Set(this.events.slice(Number(u.searchParams.get('pageToken'))))].map(fileId => ({fileId, file: get(fileId)})), newStartPageToken: String(this.events.length) });
			if (path.startsWith('/upload/') && method !== 'PUT') {
				const id = path.split('/').pop()!;
				const metadata = JSON.parse(body);
				const meta = method === 'PATCH' ? { ...get(id), ...metadata, properties: { ...get(id).properties, ...metadata.properties } } : metadata;
				const key = 'upload-' + (++this.next);
				this.sessions.set(key, { meta, position: 0, data: new Uint8Array(Number(headers['X-Upload-Content-Length'])) });
				return { headers: { location: 'https://www.googleapis.com/upload/drive/v3/files/' + key } };
			}
			if (path.startsWith('/upload/') && method === 'PUT') {
				const session = this.sessions.get(path.split('/').pop()!)!;
				const range = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(headers['Content-Range']);
				if (range) assert.equal(Number(range[1]), session.position);
				session.data.set(new Uint8Array(body), session.position); session.position = range ? Number(range[2]) + 1 : session.data.length;
				if (session.position < session.data.length) return { status: 308, headers: { range: 'bytes=0-' + (session.position - 1) } };
				const revision = 'rev-' + this.events.length;
				const result = this.set({ ...session.meta, modifiedTime: new Date(1_700_000_000_000 + this.events.length * 1000).toISOString(),
					headRevisionId: revision, size: String(session.data.length), sha256Checksum: digest(session.data.buffer),
					// Real Drive infers text/markdown from .md, despite the requested octet-stream.
					mimeType: session.meta.name.endsWith('.md') ? 'text/markdown' : session.meta.mimeType });
				this.contents.set(result.id, session.data.buffer);
				this.revisionData.set(revision, session.data.buffer);
				this.revisions.set(result.id, [...(this.revisions.get(result.id) || []), revision]);
				return json(result);
			}
			if (path === '/drive/v3/files' && method === 'POST') return json(this.set({ ...JSON.parse(body), modifiedTime: '2026-01-01' }));
			if (path === '/drive/v3/files') {
				const q = u.searchParams.get('q') || '', parent = /^'([^']+)' in parents/.exec(q)?.[1];
				return json({ files: [...this.files.values()].filter(f => f.parents?.includes(parent!) && !f.trashed && (!q.includes('mimeType =') || f.mimeType === FOLDER)) });
			}
			const parts = path.split('/'), id = parts[4];
			if (parts[5] === 'revisions') {
				const metadata = (rev: string) => {
					const content = this.revisionData.get(rev)!;
					return { id: rev, modifiedTime: '2026-01-01', size: String(content.byteLength), md5Checksum: createHash('md5').update(new Uint8Array(content)).digest('hex'), keepForever: this.kept.has(rev) };
				};
				if (!parts[6]) return json({ revisions: (this.revisions.get(id) || []).map(metadata) });
				const rev = parts[6];
				assert.ok(this.revisions.get(id)?.includes(rev));
				if (method === 'PATCH') { this.kept.add(rev); return json(metadata(rev)); }
				if (u.searchParams.get('alt') === 'media') {
					assert.ok(this.kept.has(rev)); return { status: 200, arrayBuffer: this.revisionData.get(rev)! };
				}
				return json(metadata(rev));
			}
			if (method === 'PATCH') {
				const old = get(id), updated = JSON.parse(body);
				return json(this.set({ ...old, ...updated, ...(u.searchParams.has('addParents') ? { parents: [u.searchParams.get('addParents')!] } : {}) }));
			}
			if (u.searchParams.get('alt') === 'media') {
				const content = this.contents.get(id)!;
				if (headers?.Range) {
					this.rangeRequests++;
					const match = /^bytes=(\d+)-(\d+)$/.exec(headers.Range)!;
					return { status: 206, arrayBuffer: content.slice(Number(match[1]), Number(match[2]) + 1) };
				}
				return { status: 200, arrayBuffer: content };
			}
			return json(get(id));
		};
		return api;
	}
}

test('new encrypted vault restores on another device, uses encrypted revisions and rejects old clients', async t => {
	const cipher = await VaultCipher.create(passphrase), storage = new Transport();
	const a = await disposableVault(storage.client(cipher), 'parent'), b = await disposableVault(storage.client(await VaultCipher.unlock(cipher.config, passphrase)), 'parent');
	const old = await disposableVault(storage.client(), 'parent');
	t.after(async () => { await a.cleanup(); await b.cleanup(); await old.cleanup(); });
	const left = await a.restart(); left.encryption = cipher.config; left.createNewVault = true;
	const large = new Uint8Array(5 * 1024 * 1024 + 7).fill(27).buffer;
	await a.adapter.write('Note.md', 'secret top\nsecret bottom\n'); await a.adapter.writeBinary('attachment.bin', large);
	await a.adapter.write('Empty.md', '');
	await left.sync();
	assert.equal(left.stats.status, 'Synced');
	const root = left.stateManager.get(ROOT)!.driveId;
	assert.equal(storage.files.get(root)!.properties?.tetherSync, '3');
	assert.equal(storage.files.get(left.stateManager.get('Note.md')!.driveId)!.mimeType, 'text/markdown');
	const note = left.stateManager.get('Note.md')!.driveId;
	const originalRevision = storage.files.get(note)!.headRevisionId!;
	assert.notEqual(digest(storage.contents.get(note)!), digest(bytes('secret top\nsecret bottom\n')));
	assert.ok(!JSON.stringify(storage.files.get(note)).includes(digest(bytes('secret top\nsecret bottom\n'))));
	assert.ok(!new TextDecoder().decode(storage.contents.get(note)!).includes('secret'));
	const right = await b.restart(); right.encryption = cipher.config; right.selectedRootId = root;
	const flags = { ...Platform }; t.after(() => Object.assign(Platform, flags));
	Object.assign(Platform, { isDesktopApp: false, isMobileApp: true });
	await right.sync();
	assert.equal(await b.adapter.read('Note.md'), 'secret top\nsecret bottom\n');
	assert.equal(await b.adapter.read('Empty.md'), '');
	assert.equal(digest(await b.adapter.readBinary('attachment.bin')), digest(large));
	assert.ok(storage.rangeRequests > 0, 'mobile attachment uses bounded encrypted ranges');
	await a.adapter.write('Note.md', 'new top\nsecret bottom\n'); await left.queueChange('Note.md', {kind:'write'}); await left.sync();
	await right.sync(); assert.equal(await b.adapter.read('Note.md'), 'new top\nsecret bottom\n');
	// Encrypted history uses the historical embedded header, not the current
	// revision's Drive properties. Restore through the normal local edit path.
	const snapshot = await right.historySnapshot('Note.md');
	const history = await right.historyPage(snapshot);
	const oldRevision = history.revisions.find(r => r.id === originalRevision)!;
	assert.ok(oldRevision && !oldRevision.keepForever);
	assert.deepEqual(await right.openHistoryVersion(snapshot, oldRevision, true), bytes('secret top\nsecret bottom\n'));
	const file = Object.assign(new TFile(), { path: 'Note.md' });
	Object.assign(right.app.vault, { getAbstractFileByPath: () => file,
		process: async (_: unknown, fn: (current: string) => string) => b.adapter.write('Note.md', fn(await b.adapter.read('Note.md'))) });
	await right.restoreHistoryVersion(snapshot, oldRevision, false);
	await right.sync(); await left.sync();
	assert.equal(await a.adapter.read('Note.md'), 'secret top\nsecret bottom\n');
	assert.equal(await b.adapter.read('Note.md'), 'secret top\nsecret bottom\n');
	assert.ok(!new TextDecoder().decode(storage.contents.get(note)!).includes('secret'));
	// An encrypted two-way merge still merges disjoint edits.
	await a.adapter.write('Note.md', 'edited top\nsecret bottom\n'); await left.queueChange('Note.md', {kind:'write'});
	await b.adapter.write('Note.md', 'secret top\nedited bottom\n'); await right.queueChange('Note.md', {kind:'write'});
	await left.sync(); await right.sync(); await left.sync();
	assert.equal(await a.adapter.read('Note.md'), 'edited top\nedited bottom\n');
	assert.equal(await b.adapter.read('Note.md'), 'edited top\nedited bottom\n');
	const oldEngine = await old.restart(); oldEngine.selectedRootId = root;
	await assert.rejects(oldEngine.sync(), /Incompatible Drive vault/);
	assert.equal(await old.adapter.exists('Note.md'), false);
	const locked = await old.restart(); locked.encryption = cipher.config; locked.selectedRootId = root;
	await assert.rejects(locked.sync(), /Unlock your encrypted vault/);
});

test('encrypted restore never overwrites a readable local file with unauthenticated content', async t => {
	const cipher = await VaultCipher.create(passphrase), storage = new Transport();
	const a = await disposableVault(storage.client(cipher), 'parent'), b = await disposableVault(storage.client(cipher), 'parent');
	t.after(async () => { await a.cleanup(); await b.cleanup(); });
	const left = await a.restart(); left.encryption = cipher.config; left.createNewVault = true;
	await a.adapter.write('Note.md', 'initial data'); await left.sync();
	const right = await b.restart(); right.encryption = cipher.config; right.selectedRootId = left.stateManager.get(ROOT)!.driveId; await right.sync();
	await a.adapter.write('Note.md', 'new private data'); await left.queueChange('Note.md', {kind:'write'}); await left.sync();
	const id = left.stateManager.get('Note.md')!.driveId;
	const tampered = new Uint8Array(storage.contents.get(id)!); tampered[tampered.length - 1] ^= 1;
	await assert.rejects(right.sync(), /authentication/);
	assert.equal(await b.adapter.read('Note.md'), 'initial data');
	assert.equal(await b.adapter.exists('Note.md.tether-part'), false);
});

test('encrypted blob accepts Drive-inferred MIME but not foreign plaintext, native items, damaged headers or incorrect lengths', async () => {
	const cipher = await VaultCipher.create(passphrase);
	const plain = bytes('test private content');
	const { result, property } = await wire(cipher, 'file-1', plain);
	const api = new GoogleDriveClient('test-token'); api.vaultCipher = cipher;
	const raw: DriveFile = { id: 'file-1', name: 'Private.md', modifiedTime: '2026-01-01', mimeType: 'text/markdown',
		size: String(result.byteLength), properties: { [ENCRYPTED_HEADER_PROPERTY]: property } };
	for (const mimeType of ['application/octet-stream', 'text/markdown', 'image/png', 'application/pdf']) {
		const decoded = await api.decodeVaultFile({ ...raw, mimeType });
		assert.equal(decoded.size, String(plain.byteLength));
		assert.equal(decoded.sha256Checksum, digest(plain));
	}
	await assert.rejects(api.decodeVaultFile({ ...raw, properties: {} }), /Unexpected unencrypted file.*Private.md/);
	await assert.rejects(api.decodeVaultFile({ ...raw, mimeType: 'application/vnd.google-apps.document' }), /Unsupported Drive item/);
	await assert.rejects(api.decodeVaultFile({ ...raw, mimeType: 'application/vnd.google-apps.shortcut' }), /Unsupported Drive item/);
	await assert.rejects(api.decodeVaultFile({ ...raw, id: 'other-id' }), /authentication/);
	await assert.rejects(api.decodeVaultFile({ ...raw, size: String(result.byteLength + 1) }), /content length/);
	await assert.rejects(api.decodeVaultFile({ ...raw, properties: { [ENCRYPTED_HEADER_PROPERTY]: 'not-a-header' } }), /authentication/);
});

test('retry after legacy MIME rejection adopts the already committed encrypted file without duplicate or overwrite', async t => {
	const cipher = await VaultCipher.create(passphrase), storage = new Transport();
	const client = storage.client(cipher);
	const a = await disposableVault(client, 'parent');
	t.after(a.cleanup);
	const realDecode = client.decodeVaultFile.bind(client);
	// Emulate the original preview's incorrect check as a server-side upload completes.
	client.decodeVaultFile = async file => {
		if (file.mimeType === 'text/markdown') throw new Error('Unexpected unencrypted file in an encrypted vault.');
		return realDecode(file);
	};
	const first = await a.restart(); first.encryption = cipher.config; first.createNewVault = true;
	await a.adapter.write('Note.md', 'uninterrupted local data');
	await first.sync().catch(() => {});
	assert.equal(first.stats.status, 'Failed');
	const committed = [...storage.files.values()].find(f => f.name === 'Note.md')!;
	assert.ok(committed?.properties?.[ENCRYPTED_HEADER_PROPERTY]);
	assert.equal(storage.revisions.get(committed.id)?.length, 1);
	assert.equal(first.stateManager.get('Note.md')?.pendingCreate, true);
	client.decodeVaultFile = realDecode;
	const retry = await a.restart(); retry.encryption = cipher.config; retry.createNewVault = true;
	await retry.sync();
	assert.equal(retry.stats.status, 'Synced');
	assert.equal(retry.stats.failed, 0);
	assert.equal(retry.stateManager.get('Note.md')?.driveId, committed.id);
	assert.equal(retry.stateManager.get('Note.md')?.pendingCreate, undefined);
	assert.equal(storage.revisions.get(committed.id)?.length, 1);
	assert.equal([...storage.files.values()].filter(f => f.name === 'Note.md').length, 1);
	assert.equal(await a.adapter.read('Note.md'), 'uninterrupted local data');
});

test('lock and unlock convert existing Drive files in place, resume after interruption, and preserve local notes', async t => {
	const cipher = await VaultCipher.create(passphrase), storage = new Transport();
	const local = await disposableVault(storage.client(), 'parent');
	const phone = await disposableVault(storage.client(), 'parent');
	t.after(async () => { await local.cleanup(); await phone.cleanup(); });
	const engine = await local.restart();
	engine.createNewVault = true;
	const large = new Uint8Array(1024 * 1024 + 13).map((_, i) => i % 251).buffer;
	await local.adapter.write('Note.md', 'existing note');
	await local.adapter.mkdir('Sub');
	await local.adapter.writeBinary('Sub/Attachment.bin', large);
	await local.adapter.write('Empty.md', '');
	await engine.sync();
	const root = engine.stateManager.get(ROOT)!.driveId;
	const note = engine.stateManager.get('Note.md')!.driveId;
	const attachment = engine.stateManager.get('Sub/Attachment.bin')!.driveId;
	const empty = engine.stateManager.get('Empty.md')!.driveId;
	const ids = [...storage.files.keys()].sort();
	let calls = 0;
	await assert.rejects(convertDriveVault(storage.client(), root, 'encrypt', cipher, (done, total, file) => {
		if (file && calls++ === 1) throw new Error('interrupted');
	}), /interrupted/);
	assert.equal(storage.files.get(root)?.properties?.tetherSync, CONVERSION_PROTOCOL);
	assert.equal(conversionPlan(storage.files.get(root)!)?.direction, 'encrypt');
	const old = await phone.restart(); old.selectedRootId = root;
	await assert.rejects(old.sync(), /Incompatible Drive vault/);
	assert.equal(await phone.adapter.exists('Note.md'), false);
	await assert.rejects(convertDriveVault(storage.client(), root, 'decrypt', cipher, () => {}), /Finish the current conversion/);
	await convertDriveVault(storage.client(), root, 'encrypt', cipher, () => {});
	assert.equal(storage.files.get(root)?.properties?.tetherSync, '3');
	assert.deepEqual([...storage.files.keys()].sort(), ids);
	for (const id of [note, attachment, empty]) assert.ok(storage.files.get(id)?.properties?.[ENCRYPTED_HEADER_PROPERTY]);
	assert.deepEqual(await cipher.open(note, storage.contents.get(note)!), bytes('existing note'));
	assert.deepEqual(await cipher.open(attachment, storage.contents.get(attachment)!), large);
	assert.deepEqual(await cipher.open(empty, storage.contents.get(empty)!), new ArrayBuffer(0));
	assert.equal(await local.adapter.read('Note.md'), 'existing note');
	old.client = storage.client(cipher); old.encryption = cipher.config;
	await old.sync();
	assert.equal(await phone.adapter.read('Note.md'), 'existing note');
	assert.equal(digest(await phone.adapter.readBinary('Sub/Attachment.bin')), digest(large));
	// Restart the unlock direction too; no duplicate IDs or plaintext mixed
	// into normal sync while that conversion is unfinished.
	calls = 0;
	await assert.rejects(convertDriveVault(storage.client(), root, 'decrypt', cipher, (_done, _total, file) => {
		if (file && calls++ === 1) throw new Error('interrupted unlock');
	}), /interrupted unlock/);
	assert.equal(storage.files.get(root)?.properties?.tetherSync, CONVERSION_PROTOCOL);
	await convertDriveVault(storage.client(), root, 'decrypt', cipher, () => {});
	assert.equal(storage.files.get(root)?.properties?.tetherSync, '2');
	assert.deepEqual([...storage.files.keys()].sort(), ids);
	for (const id of [note, attachment, empty]) assert.ok(!storage.files.get(id)?.properties?.[ENCRYPTED_HEADER_PROPERTY]);
	assert.deepEqual(storage.contents.get(note), bytes('existing note'));
	assert.deepEqual(storage.contents.get(attachment), large);
	assert.deepEqual(storage.contents.get(empty), new ArrayBuffer(0));
	assert.deepEqual(retainedEncryptionConfig(storage.files.get(root)!), cipher.config);
	// A new device can now connect without an encryption password.
	const restored = await disposableVault(storage.client(), 'parent'); t.after(() => restored.cleanup());
	const fresh = await restored.restart(); fresh.selectedRootId = root; await fresh.sync();
	assert.equal(await restored.adapter.read('Note.md'), 'existing note');
	assert.equal(digest(await restored.adapter.readBinary('Sub/Attachment.bin')), digest(large));
	assert.ok(storage.rangeRequests > 0);
});

test('unsupported native Drive files stop conversion before changing the root protocol', async t => {
	const cipher = await VaultCipher.create(passphrase), storage = new Transport(), local = await disposableVault(storage.client(),'parent');
	t.after(() => local.cleanup());
	const engine = await local.restart(); engine.createNewVault = true;
	await local.adapter.write('Note.md', 'existing note'); await engine.sync();
	const root = engine.stateManager.get(ROOT)!.driveId;
	storage.set({ id:'native-doc', name:'Google doc', mimeType:'application/vnd.google-apps.document', parents:[root], modifiedTime:'2026-01-01' });
	await assert.rejects(convertDriveVault(storage.client(), root, 'encrypt', cipher, () => {}), /Unsupported or unverifiable/);
	assert.equal(storage.files.get(root)?.properties?.tetherSync, '2');
	assert.equal(await local.adapter.read('Note.md'), 'existing note');
});

test('a trusted device restores a verified non-extractable key without the password', async () => {
	const cipher = await VaultCipher.create(passphrase);
	const stored = structuredClone(cipher.deviceKey());
	assert.equal(stored.extractable, false);
	await assert.rejects(crypto.subtle.exportKey('raw', stored));
	const restarted = await VaultCipher.fromDeviceKey(cipher.config, stored);
	const plain = bytes('trusted device sync');
	const sealed = await wire(cipher, 'trusted-file', plain);
	assert.deepEqual(await restarted.open('trusted-file', sealed.result.buffer), plain);
	const stranger = await VaultCipher.create('different password for this test');
	await assert.rejects(VaultCipher.fromDeviceKey(cipher.config, stranger.deviceKey()), /does not match/);
});

test('parallel conversion drains started workers on error and resumes only unconverted files', async t => {
	const cipher = await VaultCipher.create(passphrase), storage = new Transport();
	const local = await disposableVault(storage.client(), 'parent');
	t.after(() => local.cleanup());
	const engine = await local.restart(); engine.createNewVault = true;
	for (let i = 0; i < 7; i++) await local.adapter.write('Note-' + i + '.md', 'note ' + i);
	await engine.sync();
	const root = engine.stateManager.get(ROOT)!.driveId;
	const ids = [...storage.files.keys()].sort();
	const client = storage.client();
	const original = client.convertFileContents.bind(client);
	let active = 0, peak = 0, starts = 0;
	client.convertFileContents = async (...args: Parameters<typeof original>) => {
		const n = starts++;
		active++; peak = Math.max(peak, active);
		try {
			await new Promise(resolve => setTimeout(resolve, 10));
			if (n === 1) throw new Error('test interrupted worker');
			return await original(...args);
		} finally { active--; }
	};
	await assert.rejects(convertDriveVault(client, root, 'encrypt', cipher, () => {}, () => {}, () => 3), /interrupted worker/);
	assert.equal(peak, 3);
	assert.equal(active, 0, 'all started jobs must drain before returning');
	assert.equal(storage.files.get(root)?.properties?.tetherSync, CONVERSION_PROTOCOL);
	const finished = new Set([...storage.files.values()].filter(f => !!f.properties?.[ENCRYPTED_HEADER_PROPERTY]).map(f => f.id));
	assert.ok(finished.size > 0 && finished.size < 7);
	const revisions = new Map([...finished].map(id => [id, storage.revisions.get(id)!.length]));
	const retry = storage.client(), run = retry.convertFileContents.bind(retry);
	const retried: string[] = [];
	retry.convertFileContents = async (...args: Parameters<typeof run>) => { retried.push(args[0].id); return run(...args); };
	let firstDone: number | undefined, progressSeen = false;
	await convertDriveVault(retry, root, 'encrypt', cipher, (_done, _total, _file, p) => {
		if (p.phase === 'convert') firstDone ??= p.done;
		if (p.active.some(a => (a.transferred ?? 0) > 0)) progressSeen = true;
	}, () => {}, () => 2);
	assert.equal(firstDone, finished.size, 'progress starts at the durable completed count');
	assert.ok(progressSeen);
	assert.equal(retried.length, 7 - finished.size);
	assert.ok(retried.every(id => !finished.has(id)));
	for (const [id, count] of revisions) assert.equal(storage.revisions.get(id)!.length, count, 'already converted revisions must not be uploaded again');
	assert.equal(storage.files.get(root)?.properties?.tetherSync, '3');
	assert.deepEqual([...storage.files.keys()].sort(), ids);
	for (let i = 0; i < 7; i++) {
		const id = engine.stateManager.get('Note-' + i + '.md')!.driveId;
		assert.deepEqual(await cipher.open(id, storage.contents.get(id)!), bytes('note ' + i));
	}
	await convertDriveVault(storage.client(), root, 'decrypt', cipher, () => {}, () => {}, () => 3);
	assert.equal(storage.files.get(root)?.properties?.tetherSync, '2');
	for (let i = 0; i < 7; i++) assert.deepEqual(storage.contents.get(engine.stateManager.get('Note-' + i + '.md')!.driveId), bytes('note ' + i));
});

test('history reads revisions across lock and unlock without weakening current-file authentication', async t => {
	const cipher = await VaultCipher.create(passphrase), storage = new Transport();
	const local = await disposableVault(storage.client(), 'parent');
	t.after(() => local.cleanup());
	const engine = await local.restart(); engine.createNewVault = true;
	await local.adapter.write('Note.md', 'before encryption');
	await engine.sync();
	const root = engine.stateManager.get(ROOT)!.driveId;
	const id = engine.stateManager.get('Note.md')!.driveId;
	const original = storage.files.get(id)!.headRevisionId!;
	await convertDriveVault(storage.client(), root, 'encrypt', cipher, () => {});
	const locked = storage.files.get(id)!.headRevisionId!;
	engine.client = storage.client(cipher); engine.encryption = cipher.config;
	engine.stateManager.set(ROOT, {...engine.stateManager.get(ROOT)!, protocol:'3'});
	await engine.sync();
	await local.adapter.write('Note.md', 'while encrypted'); await engine.queueChange('Note.md',{kind:'write'}); await engine.sync();
	const encryptedEdit = storage.files.get(id)!.headRevisionId!;
	let protection = '';
	const snapshot = await engine.historySnapshot('Note.md');
	const revisions = (await engine.historyPage(snapshot)).revisions;
	const old = revisions.find(r=>r.id===original)!;
	const encrypted = revisions.find(r=>r.id===locked)!;
	assert.deepEqual(await engine.openHistoryVersion(snapshot,old,true,{onProtection:value=>{protection=value;}}),bytes('before encryption'));
	assert.equal(protection,'readable');
	assert.deepEqual(await engine.openHistoryVersion(snapshot,encrypted,true,{onProtection:value=>{protection=value;}}),bytes('before encryption'));
	assert.equal(protection,'encrypted');
	// The selected historical data never changes the current head.
	assert.equal(storage.files.get(id)!.headRevisionId,encryptedEdit);
	assert.equal(await local.adapter.read('Note.md'),'while encrypted');
	// A damaged encrypted historical payload still fails authenticated decoding,
	// even if the fixture supplies a matching Drive transport checksum.
	const correctHistoricalWire=storage.revisionData.get(locked)!;
	const corrupted=new Uint8Array(correctHistoricalWire.slice(0));
	corrupted[corrupted.length-1]^=1; storage.revisionData.set(locked,corrupted.buffer);
	await assert.rejects(engine.openHistoryVersion(snapshot,encrypted,false),/authentication/);
	storage.revisionData.set(locked,correctHistoricalWire);
	// Ordinary encrypted downloads cannot accept a plaintext substitution.
	const encryptedHead=storage.contents.get(id)!;
	storage.contents.set(id,bytes('plaintext substitution'));
	await assert.rejects(engine.client.downloadFile(id),/authentication/);
	storage.contents.set(id,encryptedHead);
	// Restore a readable historical note while the current cloud stays encrypted.
	const file=Object.assign(new TFile(),{path:'Note.md'});
	Object.assign(engine.app.vault,{getAbstractFileByPath:()=>file,process:async (_:unknown,fn:(current:string)=>string)=>local.adapter.write('Note.md',fn(await local.adapter.read('Note.md')))});
	assert.equal(snapshot.localHash,digest(bytes('while encrypted')),'encrypted head agreement should permit restore');
	await engine.restoreHistoryVersion(snapshot,old,false);
	await engine.sync();
	assert.equal(await local.adapter.read('Note.md'),'before encryption');
	assert.equal(storage.files.get(root)?.properties?.tetherSync,'3');
	assert.deepEqual(await cipher.open(id,storage.contents.get(id)!),bytes('before encryption'));
	// After unlocking, the current client must remain readable while a
	// separate historical cipher can unlock past encrypted revisions.
	await convertDriveVault(storage.client(),root,'decrypt',cipher,()=>{});
	engine.client=storage.client(); engine.encryption=undefined;
	engine.stateManager.set(ROOT,{...engine.stateManager.get(ROOT)!,protocol:'2'});
	await engine.sync();
	const readable=await engine.historySnapshot('Note.md');
	const oldEncrypted=(await engine.historyPage(readable)).revisions.find(r=>r.id===encryptedEdit)!;
	await assert.rejects(engine.openHistoryVersion(readable,oldEncrypted,true),/original vault password/);
	let requested=0;
	const opts={resolveCipher:async()=>{requested++;return cipher;},onProtection:(value:string)=>{protection=value;}};
	assert.deepEqual(await engine.openHistoryVersion(readable,oldEncrypted,true,opts),bytes('while encrypted'));
	assert.equal(protection,'encrypted'); assert.equal(requested,1);
	assert.equal(engine.client.vaultCipher,undefined);
	assert.equal(readable.localHash,digest(bytes('before encryption')),'decrypted head agreement should permit restore');
	await engine.restoreHistoryVersion(readable,oldEncrypted,false,opts);
	await engine.sync();
	assert.deepEqual(storage.contents.get(id),bytes('while encrypted'));
	assert.equal(storage.files.get(root)?.properties?.tetherSync,'2');
});


test('cloud-only plugin data removal keeps encrypted vault and history compatible through lock and unlock', async t => {
 const cipher=await VaultCipher.create(passphrase), storage=new Transport(), local=await disposableVault(storage.client(),'parent');
 t.after(()=>local.cleanup());
 const engine=await local.restart();engine.createNewVault=true;engine.syncOtherPluginData=true;
 const extra='.obsidian/plugins/example/data.json';
 await local.adapter.mkdir('.obsidian/plugins/example');await local.adapter.write(extra,'local plugin settings');
 await local.adapter.write('Note.md','normal note');await engine.sync();
 const root=engine.stateManager.get(ROOT)!.driveId,id=engine.stateManager.get(extra)!.driveId,note=engine.stateManager.get('Note.md')!.driveId;
 await convertDriveVault(storage.client(),root,'encrypt',cipher,()=>{});
 engine.encryption=cipher.config;engine.client=storage.client(cipher);
 await engine.sync();
 await engine.changeOtherPluginDataPolicy(false);await engine.sync();
 assert.equal(storage.files.get(root)?.properties?.tetherSync,'6');
 assert.equal(storage.files.get(root)?.properties?.tetherPluginData,'off');
 assert.deepEqual(encryptionConfig(storage.files.get(root)?.properties),cipher.config);
 assert.equal(storage.files.get(id)?.trashed,true);
 assert.equal(await local.adapter.read(extra),'local plugin settings');
 assert.deepEqual(await cipher.open(note,storage.contents.get(note)!),bytes('normal note'));
 const encryptedHistory=await engine.historySnapshot('Note.md');assert.equal(encryptedHistory.file.id,note);
 const copy=await disposableVault(storage.client(cipher),'parent');t.after(()=>copy.cleanup());
 const fresh=await copy.restart();fresh.encryption=cipher.config;fresh.selectedRootId=root;fresh.syncOtherPluginData=true;await fresh.sync();
 assert.equal(fresh.syncOtherPluginData,false);assert.equal(await copy.adapter.exists(extra),false);
 assert.equal(await copy.adapter.read('Note.md'),'normal note');
 await convertDriveVault(storage.client(),root,'decrypt',cipher,()=>{});
 assert.equal(storage.files.get(root)?.properties?.tetherSync,'5');
 assert.equal(storage.files.get(root)?.properties?.tetherPluginData,'off');
 engine.encryption=undefined;engine.client=storage.client();await engine.sync();
 const plainHistory=await engine.historySnapshot('Note.md');assert.equal(plainHistory.file.id,note);
 assert.deepEqual(storage.contents.get(note),bytes('normal note'));
 assert.equal(await local.adapter.read(extra),'local plugin settings');
 await engine.changeOtherPluginDataPolicy(true);await engine.sync();
 assert.equal(storage.files.get(root)?.properties?.tetherSync,'5','old clients remain blocked after enabling again');
 assert.equal(storage.files.get(root)?.properties?.tetherPluginData,'on');
 engine.protectConfiguration=false;engine.requestLocalInventory();await engine.sync();
 const newId=engine.stateManager.get(extra)?.driveId;
 assert.ok(newId && newId!==id);assert.equal(storage.files.get(newId)?.trashed,undefined);
});
