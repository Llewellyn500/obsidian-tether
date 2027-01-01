import { GoogleDriveClient, type DriveFile } from './gdrive';
import { VaultCipher, ENCRYPTED_HEADER_PROPERTY, ENCRYPTED_PROTOCOL, encryptionConfig, encryptionProperties, sameEncryption, type EncryptionConfig } from './encryption';

import { isPlainVaultProtocol, isEncryptedVaultProtocol, isGuardedVaultProtocol, stableVaultProtocol } from './protocol';

export const CONVERSION_PROTOCOL = '4';
const FOLDER = 'application/vnd.google-apps.folder';
export type ConversionDirection = 'encrypt' | 'decrypt';
export type ConversionPlan = { direction: ConversionDirection; config: EncryptionConfig };
export type ConversionProgress = {
	phase: 'inventory' | 'convert' | 'verify';
	done: number; total: number; workers: number;
	active: { id: string; name: string; transferred?: number; total?: number }[];
};

export function conversionPlan(root: DriveFile): ConversionPlan | undefined {
	if (root.properties?.tetherSync !== CONVERSION_PROTOCOL) return;
	const direction = root.properties.tetherMigration;
	if (direction !== 'encrypt' && direction !== 'decrypt') throw new Error('Invalid Drive conversion marker. No sync changes were made.');
	const config = encryptionConfig({ ...root.properties, tetherSync: ENCRYPTED_PROTOCOL });
	if (!config) throw new Error('Invalid Drive conversion key.');
	return { direction, config };
}

export function retainedEncryptionConfig(root: DriveFile): EncryptionConfig | undefined {
	if (!root.properties?.tetherSalt && !root.properties?.tetherVerify) return;
	return encryptionConfig({ ...root.properties, tetherSync: ENCRYPTED_PROTOCOL });
}

async function inventory(client: GoogleDriveClient, rootId: string, check: () => void) {
	const folders = [rootId], visited = new Set(folders), files: DriveFile[] = [];
	for (let i = 0; i < folders.length; i++) {
		let token: string | undefined;
		do {
			check();
			const page = await client.listRawFilesPage(folders[i], token);
			for (const item of page.files) {
				if (!item.id || item.trashed || !item.parents?.includes(folders[i])) throw new Error('Drive folder contents changed during conversion.');
				if (visited.has(item.id)) throw new Error('Drive returned a duplicate item during conversion.');
				visited.add(item.id);
				if (item.mimeType === FOLDER) folders.push(item.id);
				else {
					if (!item.mimeType || item.mimeType.startsWith('application/vnd.google-apps.') || !item.headRevisionId || !Number.isSafeInteger(Number(item.size)) || Number(item.size) < 0 || item.size === undefined || !/^[0-9a-f]{64}$/i.test(item.sha256Checksum || '')) {
						throw new Error('Unsupported or unverifiable Drive file: ' + item.name + '. Move it outside the vault before converting.');
					}
					files.push(item);
				}
			}
			token = page.nextPageToken;
		} while (token);
	}
	return files;
}

/**
 * Convert current Drive revisions in place. The root marker blocks ordinary
 * sync clients and is the recovery checkpoint. Completed file headers identify
 * work that already committed. Never delete revisions or local vault files.
 */
export async function convertDriveVault(client: GoogleDriveClient, rootId: string, direction: ConversionDirection, cipher: VaultCipher,
	progress: (done: number, total: number, file: string | undefined, state: ConversionProgress) => void,
	check: () => void = () => {}, workerLimit: () => number = () => 1) {
	const encrypted = direction === 'encrypt';
	const before = await client.getRawFile(rootId);
	if (before.trashed || before.mimeType !== FOLDER) throw new Error('The linked Drive vault is unavailable.');
	const previous = conversionPlan(before);
	if (previous && (previous.direction !== direction || !sameEncryption(previous.config, cipher.config))) throw new Error('Finish the current conversion using its original password.');
	if (!previous) {
		if (!(encrypted ? isPlainVaultProtocol(before.properties?.tetherSync) : isEncryptedVaultProtocol(before.properties?.tetherSync))) throw new Error('Drive encryption mode changed. Refresh the settings and try again.');
		const existingConfig = retainedEncryptionConfig(before);
		if (existingConfig && !sameEncryption(existingConfig, cipher.config)) throw new Error('Use the existing vault encryption password.');
	}
	const limit = () => Math.max(1, Math.min(3, Math.floor(workerLimit()) || 1));
	progress(0, 0, undefined, { phase: 'inventory', done: 0, total: 0, workers: limit(), active: [] });
	const initial = await inventory(client, rootId, check);
	// Preflight every file before marking the vault, including authenticated
	// header/length checks on already encrypted data.
	for (const file of initial) {
		const property = file.properties?.[ENCRYPTED_HEADER_PROPERTY];
		if (property) {
			const header = await cipher.readHeader(file.id, property);
			if (header.wireSize !== Number(file.size)) throw new Error('Encrypted file has invalid length: ' + file.name);
		}
		if (!previous && Boolean(property) === encrypted) throw new Error('Unexpected mixed encryption state: ' + file.name);
	}
	check();
	const guarded = isGuardedVaultProtocol(before.properties?.tetherSync) || before.properties?.tetherPluginDataGuard === '1';
	const markerProperties = { ...before.properties, ...encryptionProperties(cipher.config), tetherSync: CONVERSION_PROTOCOL, tetherMigration: direction, ...(guarded ? { tetherPluginDataGuard: '1' } : {}) };
	if (!previous) {
		const latest = await client.getRawFile(rootId);
		if (latest.version !== before.version || latest.properties?.tetherSync !== before.properties?.tetherSync) throw new Error('Drive encryption settings changed. Refresh and retry.');
		await client.patchFile(rootId, { properties: markerProperties });
	}
	const checkMarker = async () => {
		check();
		const live = await client.getRawFile(rootId);
		const plan = conversionPlan(live);
		if (live.trashed || !plan || plan.direction !== direction || !sameEncryption(plan.config, cipher.config)) throw new Error('Drive conversion marker changed. Stop and check other devices.');
	};
	await checkMarker();
	// A committed conversion is its own durable checkpoint. Authenticating the
	// headers during preflight means already-converted files need no re-upload.
	// Never reuse a partially uploaded encrypted revision (nonce safety).
	const expectedHeads = new Map<string, string>();
	const remaining = initial.filter(file => {
		if (Boolean(file.properties?.[ENCRYPTED_HEADER_PROPERTY]) !== encrypted) return true;
		expectedHeads.set(file.id, file.headRevisionId!);
		return false;
	});
	let done = initial.length - remaining.length;
	const active = new Map<string, ConversionProgress['active'][number]>();
	const report = (file?: string) => progress(done, initial.length, file, {
		phase: 'convert', done, total: initial.length, workers: limit(), active: [...active.values()].map(item => ({ ...item })),
	});
	report();
	let next = 0;
	let failure: { error: unknown } | undefined;
	const worker = async (slot: number) => {
		while (!failure && next < remaining.length && slot < limit()) {
			const listed = remaining[next++];
			try {
				check();
				const item = { id: listed.id, name: listed.name } as ConversionProgress['active'][number];
				active.set(listed.id, item);
				report(listed.name);
				const current = await client.getRawFile(listed.id);
				if (current.trashed || current.headRevisionId !== listed.headRevisionId || JSON.stringify(current.parents) !== JSON.stringify(listed.parents) ||
					current.properties?.[ENCRYPTED_HEADER_PROPERTY] !== listed.properties?.[ENCRYPTED_HEADER_PROPERTY]) {
					throw new Error('A Drive file changed while converting: ' + listed.name + '. Close other devices and resume.');
				}
				const converted = await client.convertFileContents(current, cipher, encrypted, check, checkMarker, (transferred, total) => {
					item.transferred = transferred; item.total = total;
					report();
				});
				expectedHeads.set(current.id, converted.headRevisionId!);
				done++;
			} catch (error) { failure ??= { error }; }
			finally {
				active.delete(listed.id);
				try { report(); } catch (error) { failure ??= { error }; }
			}
		}
	};
	// Do not publish the root or release the sync gate while another worker
	// might still be writing. Stop assigning work on error; drain active jobs.
	await Promise.all(Array.from({ length: Math.min(limit(), remaining.length) }, (_, slot) => worker(slot)));
	if (failure) throw failure.error;
	if (done !== initial.length) throw new Error('Conversion paused. Resume to finish the remaining files.');
	progress(done, initial.length, undefined, { phase: 'verify', done, total: initial.length, workers: limit(), active: [] });
	// A newly created or moved item is a reason to stop with the migration
	// marker intact, never to publish a mixed-mode vault.
	const verified = await inventory(client, rootId, check);
	const ids = new Set(initial.map(file => file.id));
	if (verified.length !== ids.size || verified.some(file => !ids.has(file.id))) throw new Error('Drive files changed during conversion. Resume to include the latest inventory.');
	for (const file of verified) {
		if (expectedHeads.get(file.id) !== file.headRevisionId) throw new Error('Drive file changed after conversion: ' + file.name);
		const property = file.properties?.[ENCRYPTED_HEADER_PROPERTY];
		if (Boolean(property) !== encrypted) throw new Error('A Drive file still needs conversion: ' + file.name);
		if (property) {
			const header = await cipher.readHeader(file.id, property);
			if (Number(file.size) !== header.wireSize) throw new Error('Invalid encrypted file length: ' + file.name);
		}
	}
	await checkMarker();
	// Retain the original password verifier even when decrypting so future
	// encryption can use the same key and existing encrypted revisions survive.
	const protocol = stableVaultProtocol(encrypted, guarded);
	const final = await client.patchFile(rootId, { properties: { ...markerProperties, tetherSync: protocol, tetherMigration: null as unknown as string } });
	if (final.properties?.tetherSync !== protocol || conversionPlan(final)) throw new Error('Drive did not confirm the new encryption mode.');
	return final;
}

