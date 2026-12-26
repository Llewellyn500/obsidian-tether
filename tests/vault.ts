import { appendFile, copyFile, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { StateManager } from '../sync/state';
import { SyncEngine } from '../sync/engine';
import type { GoogleDriveClient } from '../sync/gdrive';

export async function disposableVault(client: GoogleDriveClient, parent: string) {
	const root = await mkdtemp(join(tmpdir(), 'tether-test-'));
	const local = (path: string) => {
		const target = resolve(root, path);
		if (target !== root && !target.startsWith(root + sep)) throw new Error('Outside disposable vault');
		return target;
	};
	await mkdir(local('.obsidian'));
	const adapter = {
		getFullPath: local,
		exists: (path: string) => stat(local(path)).then(() => true, () => false),
		async stat(path: string) {
			const data = await stat(local(path)).catch((error) => {
				if (error.code !== 'ENOENT') throw error;
				return null;
			});
			return data && { type: data.isDirectory() ? 'folder' : 'file', ctime: data.birthtimeMs, mtime: data.mtimeMs, size: data.size };
		},
		async list(path: string) {
			const entries = await readdir(local(path), { withFileTypes: true });
			const names = (directory: boolean) => entries.filter(item => item.isDirectory() === directory)
				.map(item => path ? path + '/' + item.name : item.name);
			return { files: names(false), folders: names(true) };
		},
		read: (path: string) => readFile(local(path), 'utf8'),
		write: (path: string, value: string) => writeFile(local(path), value),
		append: (path: string, value: string) => appendFile(local(path), value),
		async readBinary(path: string) {
			const value = await readFile(local(path));
			return value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength);
		},
		writeBinary: (path: string, bytes: ArrayBuffer) => writeFile(local(path), new Uint8Array(bytes)),
		appendBinary: (path: string, bytes: ArrayBuffer) => appendFile(local(path), new Uint8Array(bytes)),
		mkdir: (path: string) => mkdir(local(path), { recursive: true }),
		remove: (path: string) => rm(local(path)),
		copy: (from: string, to: string) => copyFile(local(from), local(to)),
		rename: (from: string, to: string) => rename(local(from), local(to)),
		async trashLocal(path: string) {
			await mkdir(local('.trash'), { recursive: true });
			await rename(local(path), local('.trash/' + crypto.randomUUID()));
		},
	};
	const app = {
		vault: { adapter, configDir: '.obsidian', getName: () => 'Round trip' },
		workspace: { getLeavesOfType: () => [], getActiveFile: () => null, iterateAllLeaves: () => {} }
	};
	const restart = async () => {
		const state = new StateManager({ app });
		await state.load();
		return new SyncEngine(app as any, client, state, parent, { setText: () => {} } as any);
	};
	return { adapter, restart, cleanup: () => rm(root, { recursive: true, force: true }) };
}
