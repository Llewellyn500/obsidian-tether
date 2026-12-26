import { DataAdapter, Platform, Stat } from 'obsidian';
import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';

export interface ChunkSource {
	byteLength: number;
	read(start: number, end: number): Promise<ArrayBuffer>;
}

export type Content = ArrayBuffer | string | ChunkSource;

export function digest(bytes: ArrayBuffer) {
	return bytesToHex(sha256(new Uint8Array(bytes)));
}

export async function localContent(adapter: DataAdapter, path: string, stat: Stat, check: () => void) {
	const source = await openRangeSource(adapter, path, stat.size) ?? await adapter.readBinary(path);
	if (source instanceof ArrayBuffer) {
		if (source.byteLength !== stat.size) throw new Error('File changed while reading. Retry sync.');
		if (source.byteLength <= 1024 * 1024) return { checksum: digest(source), content: source };
	}
	const hash = sha256.create();
	for (let start = 0; start < stat.size; start += 1024 * 1024) {
		check();
		const end = Math.min(start + 1024 * 1024, stat.size);
		hash.update(source instanceof ArrayBuffer ? new Uint8Array(source, start, end - start)
			: new Uint8Array(await source.read(start, end)));
		await new Promise(resolve => window.setTimeout(resolve, 0));
	}
	const checksum = bytesToHex(hash.digest());
	if (source instanceof ArrayBuffer) return { checksum, content: source };
	// Check the second pass before sending the final chunk. A changing source
	// must never commit a mixture of bytes from two different versions.
	const upload = sha256.create();
	let position = 0;
	const content: ChunkSource = {
		byteLength: stat.size,
		async read(start, end) {
			check();
			if (start !== position) throw new Error('Upload position changed. Retry sync.');
			const part = await source.read(start, end);
			upload.update(new Uint8Array(part));
			position = end;
			if (end === stat.size && bytesToHex(upload.digest()) !== checksum) throw new Error('File changed during upload.');
			return part;
		}
	};
	return { checksum, content };
}

export async function openRangeSource(adapter: DataAdapter, path: string, size: number): Promise<ChunkSource | undefined> {
	if (size <= 1024 * 1024) return;
	if (Platform.isDesktopApp && !Platform.isMobileApp && 'getFullPath' in adapter) {
		const absolute = (adapter as DataAdapter & { getFullPath(path: string): string }).getFullPath(path);
		return {
			byteLength: size,
			async read(start, end) {
				const handle = await require('fs').promises.open(absolute, 'r');
				try {
					const buffer = new Uint8Array(end - start);
					const { bytesRead } = await handle.read(buffer, 0, buffer.length, start);
					if (bytesRead !== buffer.length) throw new Error('Short local read. Retry sync.');
					return buffer.buffer;
				} finally {
					await handle.close();
				}
			}
		};
	}
	if (adapter.getResourcePath) {
		let url: string;
		const read = async (start: number, end: number) => {
			const response = await fetch(url, { cache: 'no-store', headers: { Range: `bytes=${start}-${end - 1}` } });
			if (response.status !== 206 || response.headers.get('Content-Range') !== `bytes ${start}-${end - 1}/${size}`) {
				await response.body?.cancel();
				throw new Error('Local resource does not support range reads.');
			}
			const bytes = await response.arrayBuffer();
			if (bytes.byteLength !== end - start) throw new Error('Short local read.');
			return bytes;
		};
		try {
			url = adapter.getResourcePath(path);
			await read(0, 1);
			return { byteLength: size, read };
		} catch {
			// Use the vault's binary reader when the webview cannot serve ranges.
			return;
		}
	}
}
