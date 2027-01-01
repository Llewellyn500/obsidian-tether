import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils';
import type { ChunkSource, Content } from './content';

import { ENCRYPTED_PROTOCOL, isEncryptedVaultProtocol } from './protocol';
export { ENCRYPTED_PROTOCOL } from './protocol';
export const ENCRYPTED_HEADER_PROPERTY = 'tetherCrypt';
export const ENCRYPTED_MIME = 'application/octet-stream';
export const ENCRYPTED_CHUNK_BYTES = 512 * 1024;
const TAG_BYTES = 16;
const HEADER_BYTES = 76;
const MAGIC = new Uint8Array([0x54, 0x45, 0x54, 0x31]); // TET1
const ITERATIONS = 600_000;
const utf8 = (text: string) => new TextEncoder().encode(text);
const buffer = (bytes: Uint8Array): ArrayBuffer => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
const random = (n: number) => crypto.getRandomValues(new Uint8Array(n));
const b64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
const unb64 = (value: string) => Uint8Array.from(atob(value), c => c.charCodeAt(0));
const equal = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((v, i) => v === b[i]);
const integrity = () => new Error('Encrypted file failed authentication. No file was replaced. Check the passphrase and Drive version.');
export type EncryptionConfig = { salt: string; verifier: string };

// Historical versions can predate encryption or a later decryption. The
// embedded format marker identifies candidates for authenticated decoding.
export function hasEncryptedHeader(bytes: ArrayBuffer) {
	return bytes.byteLength >= MAGIC.length && equal(new Uint8Array(bytes, 0, MAGIC.length), MAGIC);
}
type Header = { bytes: Uint8Array; key: CryptoKey; size: number; checksum: string; wireSize: number };

export function encryptionConfig(properties?: Record<string, string>): EncryptionConfig | undefined {
	if (!properties || !isEncryptedVaultProtocol(properties.tetherSync)) return;
	const salt = properties.tetherSalt, verifier = properties.tetherVerify;
	if (!salt || !verifier || !/^[a-f0-9]{32}$/.test(salt) || !/^[a-f0-9]{64}$/.test(verifier)) {
		throw new Error('This encrypted vault has an invalid encryption configuration.');
	}
	return { salt, verifier };
}

export function encryptionProperties(config: EncryptionConfig) {
	return { tetherSync: ENCRYPTED_PROTOCOL, tetherSalt: config.salt, tetherVerify: config.verifier };
}

export function sameEncryption(a: EncryptionConfig | undefined, b: EncryptionConfig | undefined) {
	return !!a && !!b && a.salt === b.salt && a.verifier === b.verifier;
}

function wireSize(size: number) {
	const result = HEADER_BYTES + size + Math.ceil(size / ENCRYPTED_CHUNK_BYTES) * TAG_BYTES;
	if (!Number.isSafeInteger(size) || size < 0 || !Number.isSafeInteger(result)) throw integrity();
	return result;
}

function nonce(index: number) {
	const iv = new Uint8Array(12);
	// Every revision uses a new random 128-bit HKDF salt and thus a new key.
	// Index zero is the header; each content record gets a distinct counter.
	new DataView(iv.buffer).setUint32(0, Math.floor(index / 0x100000000));
	new DataView(iv.buffer).setUint32(4, index >>> 0);
	return iv;
}

function aad(fileId: string, index: number) { return utf8('Tether/file/v1/' + fileId + '/' + index); }

async function verifyMaster(master: CryptoKey, salt: Uint8Array) {
	const verificationKey = await crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: buffer(salt), info: buffer(utf8('Tether/vault-verify/v1')) }, master, { name: 'HMAC', hash: 'SHA-256', length: 256 }, false, ['sign']);
	return bytesToHex(new Uint8Array(await crypto.subtle.sign('HMAC', verificationKey, buffer(utf8('Tether vault key')))));
}

async function derive(passphrase: string, salt: Uint8Array) {
	if (!globalThis.crypto?.subtle) throw new Error('This device does not support the required Web Crypto API.');
	const bytes = utf8(passphrase);
	try {
		const raw = await crypto.subtle.importKey('raw', buffer(bytes), 'PBKDF2', false, ['deriveBits']);
		const derived = new Uint8Array(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: buffer(salt), iterations: ITERATIONS }, raw, 256));
		try {
			const master = await crypto.subtle.importKey('raw', buffer(derived), 'HKDF', false, ['deriveKey']);
			return { master, verifier: await verifyMaster(master, salt) };
		} finally { derived.fill(0); }
	} finally { bytes.fill(0); }
}

export class VaultCipher {
	private constructor(readonly config: EncryptionConfig, private master: CryptoKey) {}

	static async create(passphrase: string) {
		if (passphrase.length < 12) throw new Error('Choose a passphrase of at least 12 characters. A longer random-word passphrase is recommended.');
		const salt = random(16);
		const { master, verifier } = await derive(passphrase, salt);
		return new VaultCipher({ salt: bytesToHex(salt), verifier }, master);
	}

	static async unlock(config: EncryptionConfig, passphrase: string) {
		if (!/^[a-f0-9]{32}$/.test(config.salt) || !/^[a-f0-9]{64}$/.test(config.verifier)) throw new Error('Invalid encrypted vault configuration.');
		const { master, verifier } = await derive(passphrase, hexToBytes(config.salt));
		if (verifier !== config.verifier) throw new Error('That passphrase does not unlock this vault.');
		return new VaultCipher(config, master);
	}

	// Persist only the non-extractable derived key, never the passphrase or raw key.
	// The device store must live outside the synchronized vault.
	deviceKey(): CryptoKey { return this.master; }

	static async fromDeviceKey(config: EncryptionConfig, master: CryptoKey) {
		if (!/^[a-f0-9]{32}$/.test(config.salt) || !/^[a-f0-9]{64}$/.test(config.verifier) ||
			master?.type !== 'secret' || master.extractable || master.algorithm.name !== 'HKDF' ||
			!master.usages.includes('deriveKey')) throw new Error('Invalid saved encryption key.');
		if (await verifyMaster(master, hexToBytes(config.salt)) !== config.verifier) throw new Error('Saved encryption key does not match this vault.');
		return new VaultCipher(config, master);
	}

	private fileKey(salt: Uint8Array) {
		return crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: buffer(salt), info: buffer(utf8('Tether/file-key/v1')) }, this.master, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
	}

	private async encrypt(key: CryptoKey, id: string, index: number, value: Uint8Array) {
		return new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: buffer(nonce(index)), additionalData: buffer(aad(id, index)), tagLength: 128 }, key, buffer(value)));
	}

	private async decrypt(key: CryptoKey, id: string, index: number, value: Uint8Array) {
		try {
			return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: buffer(nonce(index)), additionalData: buffer(aad(id, index)), tagLength: 128 }, key, buffer(value)));
		} catch { throw integrity(); }
	}

	async readHeader(id: string, value: string | Uint8Array): Promise<Header> {
		let bytes: Uint8Array;
		try { bytes = typeof value === 'string' ? unb64(value) : value; } catch { throw integrity(); }
		if (bytes.length !== HEADER_BYTES || !equal(bytes.subarray(0, 4), MAGIC)) throw integrity();
		const key = await this.fileKey(bytes.subarray(4, 20));
		const decoded = await this.decrypt(key, id, 0, bytes.subarray(20));
		if (decoded.length !== 40) throw integrity();
		const view = new DataView(decoded.buffer, decoded.byteOffset, decoded.byteLength);
		const size = view.getUint32(0) * 0x100000000 + view.getUint32(4);
		return { bytes, key, size, checksum: bytesToHex(decoded.subarray(8)), wireSize: wireSize(size) };
	}

	async seal(id: string, content: Content, checksum: string) {
		if (!/^[a-f0-9]{64}$/.test(checksum)) throw new Error('Missing verified plaintext checksum.');
		const plain = typeof content === 'string' ? utf8(content) : content instanceof ArrayBuffer ? new Uint8Array(content) : content;
		const size = plain.byteLength, total = wireSize(size);
		const salt = random(16), key = await this.fileKey(salt);
		const descriptor = new Uint8Array(40), view = new DataView(descriptor.buffer);
		view.setUint32(0, Math.floor(size / 0x100000000));
		view.setUint32(4, size >>> 0);
		descriptor.set(hexToBytes(checksum), 8);
		const header = new Uint8Array(HEADER_BYTES);
		header.set(MAGIC); header.set(salt, 4);
		header.set(await this.encrypt(key, id, 0, descriptor), 20);
		const plainHash = sha256.create(), cipherHash = sha256.create();
		let plainOffset = 0, wireOffset = 0, index = 1;
		let pending = header, pendingOffset = 0;
		const source: ChunkSource = {
			byteLength: total,
			read: async (start, end) => {
				if (start !== wireOffset || end <= start || end > total) throw new Error('Encrypted upload must be read in order. Retry with a new session.');
				const output = new Uint8Array(end - start);
				let written = 0;
				while (written < output.length) {
					if (pendingOffset === pending.length) {
						const next = Math.min(size, plainOffset + ENCRYPTED_CHUNK_BYTES);
						if (next <= plainOffset) throw integrity();
						const part = plain instanceof Uint8Array ? plain.subarray(plainOffset, next) : new Uint8Array(await plain.read(plainOffset, next));
						if (part.length !== next - plainOffset) throw new Error('File changed while encrypting.');
						plainHash.update(part);
						pending = await this.encrypt(key, id, index++, part);
						pendingOffset = 0; plainOffset = next;
					}
					const count = Math.min(output.length - written, pending.length - pendingOffset);
					output.set(pending.subarray(pendingOffset, pendingOffset + count), written);
					written += count; pendingOffset += count;
				}
				wireOffset = end;
				if (end === total && (plainOffset !== size || bytesToHex(plainHash.digest()) !== checksum)) throw new Error('File changed while encrypting. Retry sync.');
				cipherHash.update(output);
				return output.buffer;
			}
		};
		return { property: b64(header), source, size, wireChecksum: () => {
			if (wireOffset !== total) throw new Error('Encrypted upload incomplete.');
			return bytesToHex(cipherHash.digest());
		} };
	}

	async open(id: string, data: ArrayBuffer) {
		const bytes = new Uint8Array(data), header = await this.readHeader(id, bytes.subarray(0, HEADER_BYTES));
		if (bytes.length !== header.wireSize) throw integrity();
		const output = new Uint8Array(header.size);
		let offset = 0, position = HEADER_BYTES;
		for (let index = 1; offset < header.size; index++) {
			const length = Math.min(ENCRYPTED_CHUNK_BYTES, header.size - offset);
			const part = await this.decrypt(header.key, id, index, bytes.subarray(position, position + length + TAG_BYTES));
			output.set(part, offset); offset += length; position += length + TAG_BYTES;
		}
		if (bytesToHex(sha256(output)) !== header.checksum) throw integrity();
		return output.buffer;
	}

	// Convert a plaintext byte range into an aligned ciphertext range, authenticate
	// every record, then return only the requested bytes. No whole-file allocation.
	async openRange(id: string, header: Header, start: number, end: number, read: (start: number, end: number) => Promise<ArrayBuffer>) {
		if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start || end >= header.size) throw integrity();
		const first = Math.floor(start / ENCRYPTED_CHUNK_BYTES), last = Math.floor(end / ENCRYPTED_CHUNK_BYTES);
		const stride = ENCRYPTED_CHUNK_BYTES + TAG_BYTES;
		const from = HEADER_BYTES + first * stride;
		const to = Math.min(header.wireSize, HEADER_BYTES + (last + 1) * stride);
		const bytes = new Uint8Array(await read(from, to - 1));
		if (bytes.length !== to - from) throw integrity();
		const output = new Uint8Array(end - start + 1);
		for (let i = first; i <= last; i++) {
			const length = Math.min(ENCRYPTED_CHUNK_BYTES, header.size - i * ENCRYPTED_CHUNK_BYTES);
			const offset = (i - first) * stride;
			const part = await this.decrypt(header.key, id, i + 1, bytes.subarray(offset, offset + length + TAG_BYTES));
			const partStart = i * ENCRYPTED_CHUNK_BYTES;
			const lo = Math.max(start, partStart), hi = Math.min(end + 1, partStart + length);
			output.set(part.subarray(lo - partStart, hi - partStart), lo - start);
		}
		return output.buffer;
	}
}
