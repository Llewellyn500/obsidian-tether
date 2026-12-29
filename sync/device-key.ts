import { VaultCipher, type EncryptionConfig } from './encryption';

// The app profile's IndexedDB is local to this device, outside Obsidian vault
// files. Structured cloning preserves non-extractable Web Crypto keys without
// exporting their raw bytes. Clearing app data removes trust on this device.
const DB_NAME = 'tether-device-encryption';
const STORE = 'keys';
const keyId = (folder: string, config: EncryptionConfig) => JSON.stringify([folder, config.salt, config.verifier]);

async function record<T>(mode: IDBTransactionMode, operation: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
	if (!globalThis.indexedDB) throw new Error('Device key storage unavailable.');
	return new Promise((resolve, reject) => {
		let db: IDBDatabase | undefined;
		let tx: IDBTransaction | undefined;
		let settled = false;
		const end = (result?: T, error?: Error) => {
			if (settled) return;
			settled = true; clearTimeout(timer); db?.close();
			if (error) reject(error); else resolve(result as T);
		};
		const timer = setTimeout(() => {
			try { tx?.abort(); } catch {}
			end(undefined, new Error('Device key storage timed out.'));
		}, 2500);
		try {
			const open = indexedDB.open(DB_NAME, 1);
			open.onupgradeneeded = () => {
				if (settled) { open.transaction?.abort(); return; }
				if (!open.result.objectStoreNames.contains(STORE)) open.result.createObjectStore(STORE);
			};
			open.onerror = () => end(undefined, new Error('Device key storage unavailable.'));
			open.onblocked = () => end(undefined, new Error('Device key storage blocked.'));
			open.onsuccess = () => {
				db = open.result;
				if (settled) { db.close(); return; }
				try {
					tx = db.transaction(STORE, mode);
					const req = operation(tx.objectStore(STORE));
					tx.oncomplete = () => end(req.result);
					tx.onabort = tx.onerror = () => end(undefined, new Error('Device key storage failed.'));
				} catch { end(undefined, new Error('Device key storage failed.')); }
			};
		} catch { end(undefined, new Error('Device key storage unavailable.')); }
	});
}

export async function rememberDeviceKey(folder: string, cipher: VaultCipher) {
	await record('readwrite', store => store.put(cipher.deviceKey(), keyId(folder, cipher.config)));
}

export async function restoreDeviceKey(folder: string, config: EncryptionConfig): Promise<VaultCipher | undefined> {
	const key = await record('readonly', store => store.get(keyId(folder, config)));
	return key ? VaultCipher.fromDeviceKey(config, key) : undefined;
}

export async function forgetDeviceKey(folder: string, config: EncryptionConfig) {
	await record('readwrite', store => store.delete(keyId(folder, config)));
}
