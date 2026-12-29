import { requestUrl, RequestUrlParam } from 'obsidian';
import { OAuthManager, OAuthTokenResponse } from '../auth/oauth';
import { syncDiagnostics } from './diagnostics';
import type { Content } from './content';
import { VaultCipher, ENCRYPTED_HEADER_PROPERTY, ENCRYPTED_MIME, hasEncryptedHeader } from './encryption';
import { md5 } from '@noble/hashes/legacy';
import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';

export interface DriveFile {
	id: string;
	name: string;
	mimeType: string;
	createdTime?: string;
	modifiedTime: string;
	md5Checksum?: string;
	sha256Checksum?: string;
	version?: string;
	headRevisionId?: string;
	appProperties?: Record<string, string>;
	properties?: Record<string, string>;
	size?: string;
	parents?: string[];
	trashed?: boolean;
}

export interface DriveFilePage {
	files: DriveFile[];
	nextPageToken?: string;
}

export interface DriveRevision {
	id: string;
	modifiedTime: string;
	keepForever?: boolean;
	size?: string;
	md5Checksum?: string;
}

export const HISTORY_DOWNLOAD_LIMIT = 8 * 1024 * 1024;
export type HistoryProtection = 'encrypted' | 'readable';
export type HistoryReadOptions = {
	resolveCipher?: () => Promise<VaultCipher | undefined>;
	onProtection?: (protection: HistoryProtection) => void;
};
const REVISION_FIELDS = 'id,modifiedTime,keepForever,size,md5Checksum';

export interface DriveDownloadChunk {
	content: ArrayBuffer;
	status: number;
}

const REQUEST_MIN_SPACING_MS = 35;
const REQUEST_MAX_SPACING_MS = 250;
const REQUEST_MAX_CONCURRENT = 3;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const UPLOAD_REQUEST_TIMEOUT_MS = 120_000;
const MAX_RETRIES = 6;
const CHUNK_SIZE = 512 * 1024;
const CHUNK_THRESHOLD = 256 * 1024;
const DRIVE_FILE_FIELDS = 'id,name,mimeType,createdTime,modifiedTime,md5Checksum,sha256Checksum,version,headRevisionId,appProperties,properties,size,parents,trashed';

export class SessionExpiredError extends Error {
	constructor(message = 'Session expired. Please log in again.') {
		super(message);
		this.name = 'SessionExpiredError';
	}
}

export class RequestTimeoutError extends Error {
	constructor(message = 'Google Drive request timed out.') {
		super(message);
		this.name = 'RequestTimeoutError';
	}
}

export class GoogleDriveApiError extends Error {
	status: number;
	reason?: string;
	hint?: string;

	constructor(status: number, message: string, reason?: string, hint?: string) {
		super(message);
		this.name = 'GoogleDriveApiError';
		this.status = status;
		this.reason = reason;
		this.hint = hint;
	}
}

export function isSessionExpiredError(error: unknown): boolean {
	return error instanceof SessionExpiredError ||
		(error instanceof Error && error.name === 'SessionExpiredError');
}

class RequestQueue {
	private active = 0;
	private pending: Array<() => void> = [];
	private lastRequestAt = 0;
	private spacingMs = REQUEST_MIN_SPACING_MS;
	private rateLimitedUntil = 0;
	get rateLimited() { return Date.now() < this.rateLimitedUntil; }
	private paceTail: Promise<void> = Promise.resolve();

	schedule<T>(fn: () => Promise<T>): Promise<T> {
		return new Promise<T>((resolve, reject) => {
			const start = () => {
				this.active++;
				void this.run(fn).then(resolve, reject).finally(() => {
					this.active--;
					this.pump();
				});
			};

			this.pending.push(start);
			this.pump();
		});
	}

	private pump() {
		while (this.active < (this.rateLimited ? 1 : REQUEST_MAX_CONCURRENT) && this.pending.length > 0) {
			const next = this.pending.shift();
			if (next) next();
		}
	}

	private async run<T>(fn: () => Promise<T>): Promise<T> {
		await this.pace();
		return fn();
	}

	private pace(): Promise<void> {
		this.paceTail = this.paceTail.then(async () => {
			const elapsed = Date.now() - this.lastRequestAt;
			const waitMs = Math.max(0, this.spacingMs - elapsed);
			if (waitMs > 0) {
				await sleep(waitMs);
			}
			this.lastRequestAt = Date.now();
		});
		return this.paceTail;
	}

	/** Speeds up after successful calls; slows down when Google rate-limits. */
	adaptAfterSuccess() {
		this.spacingMs = Math.max(REQUEST_MIN_SPACING_MS, Math.floor(this.spacingMs * 0.9));
	}

	adaptAfterRateLimit() {
		this.rateLimitedUntil = Date.now() + 15_000;
		this.spacingMs = Math.min(REQUEST_MAX_SPACING_MS, Math.ceil(this.spacingMs * 1.75) + 20);
	}
}

function sleep(ms: number): Promise<void> {
	return new Promise(resolve => window.setTimeout(resolve, ms));
}

export type UploadProgressCallback = (uploadedBytes: number, totalBytes: number) => void;

// Session URLs are sensitive and stay in the device-local sync journal.
export interface UploadCheckpoint {
	url?: string;
	save(url?: string): Promise<void>;
}


export class GoogleDriveClient {
	accessToken: string;
	onTokenRefresh?: (tokens: any) => Promise<void>;
	refreshParams?: { refreshToken: string, clientId: string, clientSecret: string };
	private refreshPromise?: Promise<void>;
	private requestQueue = new RequestQueue();
	// The unlocked key is never persisted in Drive credentials or sync state.
	vaultCipher?: VaultCipher;
	private decoded = new WeakSet<DriveFile>();
	private headers = new Map<string, Awaited<ReturnType<VaultCipher['readHeader']>>>();

	async decodeVaultFile(file: DriveFile): Promise<DriveFile> {
		if (file.mimeType === 'application/vnd.google-apps.folder' || this.decoded.has(file)) return file;
		const property = file.properties?.[ENCRYPTED_HEADER_PROPERTY];
		if (!this.vaultCipher) {
			if (property) throw new Error('Encrypted Drive file. Unlock its Tether vault before syncing.');
			return file;
		}
		// Drive can infer a blob's MIME type from its filename (e.g. text/markdown)
		// even when the resumable request explicitly uses application/octet-stream.
		// The authenticated header and exact wire length, not a MIME label, define
		// encrypted content. Never accept native Google Docs or Drive shortcuts.
		if (!property) throw new Error(`Unexpected unencrypted file in an encrypted vault: ${file.name}. Move it outside the vault before syncing.`);
		if (!file.mimeType || file.mimeType.startsWith('application/vnd.google-apps.')) throw new Error(`Unsupported Drive item in an encrypted vault: ${file.name}. Only encrypted binary files can sync.`);
		const header = await this.vaultCipher.readHeader(file.id, property);
		if (!file.size || Number(file.size) !== header.wireSize) throw new Error('Encrypted file metadata does not match its content length.');
		// Never expose the plaintext digest to Google. The core compares only
		// authenticated plaintext metadata after this boundary.
		const result = { ...file, size: String(header.size), sha256Checksum: header.checksum, md5Checksum: undefined };
		this.decoded.add(result);
		this.headers.delete(file.id);
		this.headers.set(file.id, header);
		if (this.headers.size > 128) this.headers.delete(this.headers.keys().next().value!);
		return result;
	}

	protected async decodeRevisionContent(fileId: string, bytes: ArrayBuffer, history?: HistoryReadOptions): Promise<ArrayBuffer> {
		// Ordinary current-file downloads MUST follow the current vault mode.
		// Only the separately verified historical revision API accepts mixed modes.
		if (!history) return this.vaultCipher ? this.vaultCipher.open(fileId, bytes) : bytes;
		if (!hasEncryptedHeader(bytes)) {
			history.onProtection?.('readable');
			return bytes; // Legacy plaintext has Drive's checksum, not an AEAD tag.
		}
		const cipher = this.vaultCipher ?? await history.resolveCipher?.();
		if (!cipher) throw new Error('This version was encrypted. Enter its original vault password to preview it.');
		// Never fall back to plaintext after a failed authentication.
		const plaintext = await cipher.open(fileId, bytes);
		history.onProtection?.('encrypted');
		return plaintext;
	}
	get recentRateLimit() { return this.requestQueue.rateLimited; }
	private folderIdReservations: Map<string, Promise<string>>;

	constructor(
		accessToken: string,
		onTokenRefresh?: (tokens: any) => Promise<void>,
		refreshParams?: { refreshToken: string, clientId: string, clientSecret: string },
		folderIdReservations: Map<string, Promise<string>> = new Map()
	) {
		this.accessToken = accessToken;
		this.onTokenRefresh = onTokenRefresh;
		this.refreshParams = refreshParams;
		this.folderIdReservations = folderIdReservations;
	}

	private async request(options: RequestUrlParam, retryAuth = true, retryNetwork = true): Promise<any> {
		return this.requestQueue.schedule(async () => {
			if (retryNetwork) return this.requestWithRetries(options, retryAuth);
			// Resumable chunks may probe rather than blindly retry, but still contribute
			// to server-pressure feedback just like other Drive requests.
			try {
				const result = await this.executeRequest(options, retryAuth);
				this.requestQueue.adaptAfterSuccess();
				return result;
			} catch (error) {
				if (error instanceof GoogleDriveApiError && this.isRateLimitError(error.status, error.reason, error.message)) this.requestQueue.adaptAfterRateLimit();
				throw error;
			}
		});
	}

	private async requestWithRetries(options: RequestUrlParam, retryAuth: boolean): Promise<any> {
		let attempt = 0;

		while (true) {
			try {
				const response = await this.executeRequest(options, retryAuth);
				this.requestQueue.adaptAfterSuccess();
				return response;
			} catch (error) {
				if (error instanceof SessionExpiredError) throw error;
				if (error instanceof RequestTimeoutError) {
					if (attempt < MAX_RETRIES) {
						attempt++;
						const delayMs = this.getRetryDelayMs(attempt);
						syncDiagnostics.warn(`Request timed out, retrying in ${delayMs}ms`, undefined, undefined, 'timeout');
						await sleep(delayMs);
						continue;
					}
					throw new GoogleDriveApiError(0, 'Google Drive request timed out after multiple retries.', 'timeout', 'Check your network connection and try again.');
				}

				if (error instanceof GoogleDriveApiError && this.isRetryable(error.status, error.reason, error.message)) {
					if (this.isRateLimitError(error.status, error.reason, error.message)) {
						this.requestQueue.adaptAfterRateLimit();
					}
					if (attempt < MAX_RETRIES) {
						attempt++;
						const delayMs = this.getRetryDelayMs(attempt, error);
						syncDiagnostics.warn(
							`Drive API retry ${attempt}/${MAX_RETRIES} in ${delayMs}ms: ${error.message}`,
							undefined,
							error.status,
							error.reason
						);
						await sleep(delayMs);
						continue;
					}
				}

				throw error;
			}
		}
	}

	private async executeRequest(options: RequestUrlParam, retryAuth: boolean): Promise<any> {
		const requestOptions: RequestUrlParam = {
			...options,
			throw: false,
			headers: {
				...options.headers,
				'Authorization': `Bearer ${this.accessToken}`
			}
		};

		const timeoutMs = this.getTimeoutForRequest(options);
		let response;

		try {
			response = await this.requestWithTimeout(requestOptions, timeoutMs);
		} catch (error: unknown) {
			if (error instanceof RequestTimeoutError) throw error;
			const status = typeof error === 'object' && error !== null && 'status' in error
				? (error as { status?: number }).status
				: undefined;
			if (status === 401 && retryAuth && this.refreshParams && this.onTokenRefresh) {
				return await this.handleRefresh(options);
			}
			throw this.toApiError(error);
		}

		if (response.status === 401 && retryAuth && this.refreshParams && this.onTokenRefresh) {
			return await this.handleRefresh(options);
		}

		if (response.status === 308) {
			return response;
		}

		if (response.status >= 400) {
			throw this.toApiError(response);
		}

		return response;
	}

	private async requestWithTimeout(options: RequestUrlParam, timeoutMs: number): Promise<any> {
		let timeoutId: number | undefined;
		const timeoutPromise = new Promise<never>((_, reject) => {
			timeoutId = window.setTimeout(() => reject(new RequestTimeoutError()), timeoutMs);
		});

		try {
			return await Promise.race([requestUrl(options), timeoutPromise]);
		} finally {
			if (timeoutId !== undefined) {
				window.clearTimeout(timeoutId);
			}
		}
	}

	private async handleRefresh(options: RequestUrlParam): Promise<any> {
		await this.refreshAccessToken();
		return this.executeRequest(options, false);
	}

	async refreshAccessToken(): Promise<void> {
		if (this.refreshPromise) {
			return this.refreshPromise;
		}

		this.refreshPromise = this.performTokenRefresh()
			.finally(() => {
				this.refreshPromise = undefined;
			});

		return this.refreshPromise;
	}

	private async performTokenRefresh(): Promise<void> {
		console.log('Access token expired. Attempting refresh...');
		if (!this.refreshParams) {
			throw new SessionExpiredError();
		}

		let tokens: OAuthTokenResponse;
		try {
			tokens = await OAuthManager.refreshToken(
				this.refreshParams.refreshToken,
				this.refreshParams.clientId,
				this.refreshParams.clientSecret
			);
		} catch (refreshError) {
			console.error('Token refresh failed', refreshError);
			if (OAuthManager.isExpiredOrRevoked(refreshError)) {
				throw new SessionExpiredError();
			}
			throw refreshError;
		}

		this.applyTokenResponse(tokens);
		if (this.onTokenRefresh) {
			await this.onTokenRefresh(tokens);
		}
	}

	private applyTokenResponse(tokens: OAuthTokenResponse) {
		this.accessToken = tokens.access_token;
		if (tokens.refresh_token && this.refreshParams) {
			this.refreshParams.refreshToken = tokens.refresh_token;
		}
	}

	private toApiError(errorOrResponse: unknown): GoogleDriveApiError {
		const input = typeof errorOrResponse === 'object' && errorOrResponse !== null
			? errorOrResponse as Record<string, any>
			: {};
		const status = typeof input.status === 'number' ? input.status : 0;
		const text = typeof input.text === 'string' ? input.text : '';
		const json = this.parseJson(text) || (text ? undefined : input.json);
		const googleError = json?.error;
		const detail = Array.isArray(googleError?.errors) ? googleError.errors[0] : undefined;
		const reason = detail?.reason || googleError?.status || googleError?.code;
		const message = googleError?.message ||
			detail?.message ||
			(errorOrResponse instanceof Error ? errorOrResponse.message : '') ||
			text ||
			`Request failed, status ${status || 'unknown'}`;
		const hint = this.getApiErrorHint(status, reason, message);

		const safeMessage = String(message).replace(/([?&]upload_id=)[^\s&"']+/gi, '$1[redacted]');
		return new GoogleDriveApiError(status, `Google Drive API Error: ${safeMessage}`, reason, hint);
	}

	private parseJson(text: string): any {
		if (!text) return null;
		try {
			return JSON.parse(text);
		} catch (e) {
			return null;
		}
	}

	private getApiErrorHint(status: number, reason: string | undefined, message: string): string | undefined {
		const normalizedReason = (reason || '').toLowerCase();
		const normalizedMessage = message.toLowerCase();

		if (normalizedReason === 'storagequotaexceeded' || status === 507) {
			return 'Free up space in Drive, then retry sync.';
		}
		if (status === 429 || this.isRateLimitError(status, reason, message)) {
			return 'Google Drive rate limit reached. Tether will retry automatically; large vaults may take longer to finish.';
		}

		if (status === 0 && normalizedReason === 'timeout') {
			return 'A Drive request timed out. Check your network connection and retry sync.';
		}

		if (status === 403 && (
			normalizedReason.includes('accessnotconfigured') ||
			normalizedMessage.includes('api has not been used') ||
			normalizedMessage.includes('it is disabled')
		)) {
			return 'Enable the Google Drive API in the same Google Cloud project used for this OAuth client, then wait a few minutes and try again.';
		}

		if (status === 403 && (
			normalizedReason.includes('insufficientpermissions') ||
			normalizedMessage.includes('insufficient authentication scopes') ||
			normalizedMessage.includes('insufficient permission')
		)) {
			return 'Add the required Drive scopes in Google Cloud Data Access, then log out of Tether and log in again so Google grants a new token.';
		}

		if (status === 403) {
			return 'Check that the Drive API is enabled, the required Drive scopes are added, this Google account is allowed to test the app if it is still in Testing, and then log in to Tether again.';
		}

		return undefined;
	}

	private isRateLimitError(status: number, reason?: string, message?: string): boolean {
		if (status === 429) return true;
		if (status !== 403) return false;

		const normalizedReason = (reason || '').toLowerCase();
		const normalizedMessage = (message || '').toLowerCase();
		return normalizedReason.includes('ratelimit') ||
			normalizedReason.includes('userlimit') ||
			normalizedReason.includes('sharingratelimit') ||
			normalizedMessage.includes('rate limit') ||
			normalizedMessage.includes('quota');
	}

	private isRetryable(status: number, reason?: string, message?: string): boolean {
		if (reason === 'storageQuotaExceeded' || status === 507) return false;
		return this.isRateLimitError(status, reason, message) || status >= 500;
	}

	private getRetryDelayMs(attempt: number, error?: GoogleDriveApiError): number {
		if (error?.status === 429 || this.isRateLimitError(error?.status || 0, error?.reason, error?.message)) {
			return Math.min(30_000, 2_000 * Math.pow(2, attempt)) + Math.floor(Math.random() * 500);
		}
		return Math.min(60_000, 1_000 * Math.pow(2, attempt)) + Math.floor(Math.random() * 500);
	}

	private getTimeoutForRequest(options: RequestUrlParam): number {
		const method = (options.method || 'GET').toUpperCase();
		if (method === 'PUT' || method === 'POST' || method === 'PATCH') {
			return UPLOAD_REQUEST_TIMEOUT_MS;
		}
		return DEFAULT_REQUEST_TIMEOUT_MS;
	}

	private getContentLength(content: Content): number {
		if (typeof content === 'string') {
			return new TextEncoder().encode(content).byteLength;
		}
		if (content instanceof Uint8Array) {
			return content.byteLength;
		}
		return content.byteLength;
	}

	private toByteArray(content: ArrayBuffer | string): Uint8Array {
		if (typeof content === 'string') {
			return new TextEncoder().encode(content);
		}
		return new Uint8Array(content);
	}

	/** Reuse the underlying buffer when possible to avoid doubling RAM on every upload. */
	private toRequestBody(bytes: Uint8Array): ArrayBuffer {
		if (
			bytes.byteOffset === 0 &&
			bytes.byteLength === bytes.buffer.byteLength &&
			bytes.buffer instanceof ArrayBuffer
		) {
			return bytes.buffer;
		}
		const copy = new Uint8Array(bytes.byteLength);
		copy.set(bytes);
		return copy.buffer;
	}

	async listFiles(folderId: string): Promise<DriveFile[]> {
		const files: DriveFile[] = [];
		let pageToken: string | undefined;
		do {
			const page = await this.listFilesPage(folderId, pageToken);
			files.push(...page.files);
			pageToken = page.nextPageToken;
		} while (pageToken);
		return files;
	}

	async listFilesPage(folderId: string, pageToken?: string): Promise<DriveFilePage> {
		const page = await this.listChildrenPage(folderId, false, pageToken);
		const files: DriveFile[] = [];
		// Bound crypto work even when Drive returns a 1,000-item page.
		for (let start = 0; start < page.files.length; start += 8) {
			files.push(...await Promise.all(page.files.slice(start, start + 8).map(file => this.decodeVaultFile(file))));
		}
		return { ...page, files };
	}

	async downloadFile(fileId: string): Promise<ArrayBuffer> {
		const url = `https://www.googleapis.com/drive/v3/files/${fileId}?alt=media`;
		const response = await this.request({ url, method: 'GET' });
		return this.decodeRevisionContent(fileId, response.arrayBuffer);
	}

	// Version history is read only until the user explicitly elects to keep a
	// revision. Drive requires keepForever to download older blob revisions.
	private revisionUrl(fileId: string, revisionId?: string) {
		return 'https://www.googleapis.com/drive/v3/files/' + encodeURIComponent(fileId) + '/revisions' +
			(revisionId === undefined ? '' : '/' + encodeURIComponent(revisionId));
	}

	async listRevisionsPage(fileId: string, pageToken?: string): Promise<{ revisions: DriveRevision[]; nextPageToken?: string }> {
		const params = new URLSearchParams({ fields: 'nextPageToken,revisions(' + REVISION_FIELDS + ')', pageSize: '1000' });
		if (pageToken) params.set('pageToken', pageToken);
		const response = await this.request({ url: this.revisionUrl(fileId) + '?' + params, method: 'GET' });
		const data = response.json;
		if (!Array.isArray(data?.revisions) || data.revisions.some((r: DriveRevision) => !r || typeof r.id !== 'string' || typeof r.modifiedTime !== 'string')) {
			throw new Error('Drive returned incomplete version history. Retry.');
		}
		return data;
	}

	async getRevision(fileId: string, revisionId: string): Promise<DriveRevision> {
		const response = await this.request({
			url: this.revisionUrl(fileId, revisionId) + '?fields=' + REVISION_FIELDS,
			method: 'GET'
		});
		const data = response.json;
		if (data?.id !== revisionId) throw new Error('Drive returned a different version than requested.');
		return data;
	}

	async pinRevision(fileId: string, revisionId: string): Promise<void> {
		const existing = await this.getRevision(fileId, revisionId);
		if (existing.keepForever) return;
		const response = await this.request({
			url: this.revisionUrl(fileId, revisionId) + '?fields=id,keepForever',
			method: 'PATCH', headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ keepForever: true })
		});
		if (response.json?.id !== revisionId || !response.json?.keepForever) throw new Error('Drive could not keep this version.');
	}

	async downloadRevision(fileId: string, revisionId: string, history: HistoryReadOptions = {}): Promise<ArrayBuffer> {
		const revision = await this.getRevision(fileId, revisionId);
		const length = revision.size === undefined ? NaN : Number(revision.size);
		if (!revision.keepForever) throw new Error('Keep this version before opening it.');
		if (!Number.isSafeInteger(length) || length < 0 || length > HISTORY_DOWNLOAD_LIMIT || !revision.md5Checksum) {
			throw new Error('This version is too large or has incomplete integrity information. Open Manage versions in Google Drive.');
		}
		const response = await this.request({ url: this.revisionUrl(fileId, revisionId) + '?alt=media', method: 'GET' });
		const bytes: ArrayBuffer = response.arrayBuffer;
		// Drive exposes MD5 for blob revisions; use this for accidental transport
		// corruption detection, not as cryptographic authenticity. Encryption
		// independently authenticates the payload before it can be returned.
		if (bytes.byteLength !== length || bytesToHex(md5(new Uint8Array(bytes))) !== revision.md5Checksum.toLowerCase()) {
			throw new Error('Downloaded version failed integrity verification.');
		}
		return this.decodeRevisionContent(fileId, bytes, history);
	}


	async getFile(fileId: string): Promise<DriveFile> {
		return this.decodeVaultFile(await this.getRawFile(fileId));
	}

	async getRawFile(fileId: string): Promise<DriveFile> {
		const params = new URLSearchParams({ fields: DRIVE_FILE_FIELDS });
		const response = await this.request({
			url: `https://www.googleapis.com/drive/v3/files/${fileId}?${params.toString()}`,
			method: 'GET'
		});
		return response.json;
	}

	async getStartPageToken(): Promise<string> {
		const response = await this.request({
			url: 'https://www.googleapis.com/drive/v3/changes/startPageToken',
			method: 'GET'
		});
		if (!response.json.startPageToken) throw new Error('Drive returned no starting change token.');
		return response.json.startPageToken;
	}

	async listChangesPage(pageToken: string): Promise<{
		changes: { fileId: string; removed?: boolean; file?: DriveFile }[];
		nextPageToken?: string;
		newStartPageToken?: string;
	}> {
		const params = new URLSearchParams({
			pageToken, spaces: 'drive', pageSize: '100',
			fields: `nextPageToken,newStartPageToken,changes(fileId,removed,file(${DRIVE_FILE_FIELDS}))`
		});
		const response = await this.request({
			url: `https://www.googleapis.com/drive/v3/changes?${params}`,
			method: 'GET'
		});
		if (!Array.isArray(response.json.changes)) throw new Error('Drive returned an incomplete change page.');
		return response.json;
	}

	async downloadFileRange(fileId: string, start: number, end: number): Promise<DriveDownloadChunk> {
		if (this.vaultCipher) {
			if (!this.headers.has(fileId)) await this.getFile(fileId);
			const header = this.headers.get(fileId);
			if (!header) throw new Error('Encrypted file header unavailable.');
			const content = await this.vaultCipher.openRange(fileId, header, start, end, async (lo, hi) => {
				const response = await this.downloadRawRange(fileId, lo, hi);
				if (response.status !== 206) throw new Error('Drive did not honor the encrypted byte range.');
				return response.content;
			});
			return { content, status: 206 };
		}
		return this.downloadRawRange(fileId, start, end);
	}

	private async downloadRawRange(fileId: string, start: number, end: number): Promise<DriveDownloadChunk> {
		const url = `https://www.googleapis.com/drive/v3/files/${fileId}?alt=media`;
		const response = await this.request({
			url,
			method: 'GET',
			headers: { 'Range': `bytes=${start}-${end}` }
		});
		return { content: response.arrayBuffer, status: response.status };
	}

	async listFolders(parentId: string = 'root'): Promise<DriveFile[]> {
		const files: DriveFile[] = [];
		let pageToken: string | undefined;
		do {
			const page = await this.listFoldersPage(parentId, pageToken);
			files.push(...page.files);
			pageToken = page.nextPageToken;
		} while (pageToken);
		return files;
	}

	async listFoldersPage(parentId: string = 'root', pageToken?: string): Promise<DriveFilePage> {
		return this.listChildrenPage(parentId, true, pageToken);
	}

	async listRawFilesPage(folderId: string, pageToken?: string): Promise<DriveFilePage> {
		return this.listChildrenPage(folderId, false, pageToken);
	}

	private async listChildrenPage(parentId: string, foldersOnly: boolean, pageToken?: string): Promise<DriveFilePage> {
		const folderMimeType = 'application/vnd.google-apps.folder';
		const qParts = [`'${parentId}' in parents`, 'trashed = false'];
		if (foldersOnly) {
			qParts.push(`mimeType = '${folderMimeType}'`);
		}

		const params = new URLSearchParams({
			q: qParts.join(' and '),
			fields: `nextPageToken,incompleteSearch,files(${DRIVE_FILE_FIELDS})`,
			pageSize: foldersOnly ? '100' : '1000',
			corpora: 'user',
			spaces: 'drive'
		});

		if (pageToken) {
			params.set('pageToken', pageToken);
		}

		const response = await this.request({
			url: `https://www.googleapis.com/drive/v3/files?${params.toString()}`,
			method: 'GET'
		});

		if (response.json.incompleteSearch || !Array.isArray(response.json.files)) {
			throw new Error('Drive returned an incomplete folder listing.');
		}
		return {
			files: response.json.files,
			nextPageToken: response.json.nextPageToken
		};
	}

	async createFolder(name: string, parentId?: string, reservedId?: string, properties?: Record<string, string>): Promise<DriveFile> {
		const reservationKey = JSON.stringify([parentId || '', name.toLowerCase()]);
		const reservation = reservedId ? Promise.resolve(reservedId) : this.reserveFolderId(reservationKey);
		const id = await reservation;
		const metadata = {
			id,
			name,
			mimeType: 'application/vnd.google-apps.folder',
			parents: parentId ? [parentId] : [],
			...(properties ? { properties } : {})
		};
		const params = new URLSearchParams({ fields: DRIVE_FILE_FIELDS });

		try {
			const response = await this.request({
				url: `https://www.googleapis.com/drive/v3/files?${params.toString()}`,
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify(metadata)
			});
			this.releaseFolderId(reservationKey, reservation);
			return response.json;
		} catch (error) {
			const shouldReconcile = error instanceof GoogleDriveApiError &&
				(error.status === 409 || error.status === 0 || this.isRetryable(error.status, error.reason, error.message));
			if (!shouldReconcile) throw error;

			let existing: DriveFile;
			try {
				existing = await this.getFile(id);
			} catch {
				// Keep this ID reserved: a timed-out create can still finish after this call returns.
				throw error;
			}
			const hasExpectedParent = !parentId || existing.parents?.includes(parentId) === true;
			if (existing.trashed ||
				existing.mimeType !== 'application/vnd.google-apps.folder' ||
				existing.name.toLowerCase() !== name.toLowerCase() ||
				!hasExpectedParent) {
				throw error;
			}
			this.releaseFolderId(reservationKey, reservation);
			return existing;
		}
	}

	private reserveFolderId(key: string): Promise<string> {
		const existing = this.folderIdReservations.get(key);
		if (existing) return existing;

		const reservation = this.generateFileId().catch(error => {
			this.releaseFolderId(key, reservation);
			throw error;
		});
		this.folderIdReservations.set(key, reservation);
		return reservation;
	}

	private releaseFolderId(key: string, reservation: Promise<string>) {
		if (this.folderIdReservations.get(key) === reservation) {
			this.folderIdReservations.delete(key);
		}
	}

	async generateFileId(): Promise<string> {
		const params = new URLSearchParams({ count: '1', space: 'drive', type: 'files' });
		const response = await this.request({
			url: `https://www.googleapis.com/drive/v3/files/generateIds?${params.toString()}`,
			method: 'GET'
		});
		const id = response.json.ids?.[0];
		if (!id) throw new Error('Google Drive did not return a generated file ID.');
		return id;
	}

	async moveFile(fileId: string, fromParentId: string, toParentId: string, name?: string): Promise<DriveFile> {
		const params = new URLSearchParams({
			addParents: toParentId,
			removeParents: fromParentId,
			fields: DRIVE_FILE_FIELDS
		});
		const response = await this.request({
			url: `https://www.googleapis.com/drive/v3/files/${fileId}?${params.toString()}`,
			method: 'PATCH',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(name ? { name } : {})
		});
		return this.decodeVaultFile(response.json);
	}

	async renameFile(fileId: string, name: string): Promise<DriveFile> {
		const params = new URLSearchParams({ fields: DRIVE_FILE_FIELDS });
		const response = await this.request({
			url: `https://www.googleapis.com/drive/v3/files/${fileId}?${params.toString()}`,
			method: 'PATCH',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ name })
		});
		return this.decodeVaultFile(response.json);
	}

	async uploadFile(name: string, folderId: string, content: Content, mimeType = 'text/markdown', onProgress?: UploadProgressCallback, reservedId?: string, checkpoint?: UploadCheckpoint, plaintextHash?: string): Promise<DriveFile> {
		if (!this.vaultCipher) {
			const resumed = await this.resumeSavedUpload(checkpoint, content, mimeType, onProgress);
			if (resumed) return resumed;
		}
		const id = reservedId ?? await this.generateFileId();
		const sealed = this.vaultCipher ? await this.vaultCipher.seal(id, content, plaintextHash || '') : undefined;
		if (sealed) {
			content = sealed.source; mimeType = ENCRYPTED_MIME;
			// Retrying a persisted encrypted session would risk nonce reuse if
			// the local file changed. Start a new revision with a fresh key.
			checkpoint = undefined;
			const callback = onProgress;
			onProgress = (done, total) => callback?.(Math.floor(done / total * sealed.size), sealed.size);
		}
		const metadata = {
			id,
			name,
			parents: [folderId],
			mimeType,
			...(sealed ? { properties: { [ENCRYPTED_HEADER_PROPERTY]: sealed.property } } : {})
		};
		const contentLength = this.getContentLength(content);

		const fields = encodeURIComponent(DRIVE_FILE_FIELDS);
		const initUrl = `https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&fields=${fields}`;
		const initResponse = await this.request({
			url: initUrl,
			method: 'POST',
			headers: {
				'Content-Type': 'application/json; charset=UTF-8',
				'X-Upload-Content-Type': mimeType,
				'X-Upload-Content-Length': String(contentLength),
			},
			body: JSON.stringify(metadata)
		});

		const uploadUrl = initResponse.headers['location'] || initResponse.headers['Location'];
		if (!uploadUrl) throw new Error('Failed to get resumable upload URL');

		if (checkpoint) await checkpoint.save(this.validSessionUrl(uploadUrl));
		const result = await this.uploadResumableContent(uploadUrl, content, mimeType, onProgress, 0, checkpoint);
		if (sealed && (result.properties?.[ENCRYPTED_HEADER_PROPERTY] !== sealed.property || result.sha256Checksum !== sealed.wireChecksum())) throw new Error('Drive did not confirm the encrypted upload.');
		return this.decodeVaultFile(result);
	}

	async updateFile(fileId: string, content: Content, mimeType = 'text/markdown', onProgress?: UploadProgressCallback, baseRevision?: string, checkpoint?: UploadCheckpoint, plaintextHash?: string): Promise<DriveFile> {
		const sealed = this.vaultCipher ? await this.vaultCipher.seal(fileId, content, plaintextHash || '') : undefined;
		if (sealed) {
			content = sealed.source; mimeType = ENCRYPTED_MIME; checkpoint = undefined;
			const callback = onProgress;
			onProgress = (done, total) => callback?.(Math.floor(done / total * sealed.size), sealed.size);
		}
		const resumed = await this.resumeSavedUpload(checkpoint, content, mimeType, onProgress);
		if (resumed) return resumed;
		const contentLength = this.getContentLength(content);
		const fields = encodeURIComponent(DRIVE_FILE_FIELDS);
		const initUrl = `https://www.googleapis.com/upload/drive/v3/files/${fileId}?uploadType=resumable&fields=${fields}`;
		const initResponse = await this.request({
			url: initUrl,
			method: 'PATCH',
			headers: {
				'Content-Type': 'application/json; charset=UTF-8',
				'X-Upload-Content-Type': mimeType,
				'X-Upload-Content-Length': String(contentLength),
			},
			body: JSON.stringify(baseRevision || sealed ? { properties: { ...(baseRevision ? { tetherBaseRevision: baseRevision } : {}), ...(sealed ? { [ENCRYPTED_HEADER_PROPERTY]: sealed.property } : {}) } } : {})
		});

		const uploadUrl = initResponse.headers['location'] || initResponse.headers['Location'];
		if (!uploadUrl) throw new Error('Failed to get resumable update URL');

		if (checkpoint) await checkpoint.save(this.validSessionUrl(uploadUrl));
		const result = await this.uploadResumableContent(uploadUrl, content, mimeType, onProgress, 0, checkpoint);
		if (sealed && (result.properties?.[ENCRYPTED_HEADER_PROPERTY] !== sealed.property || result.sha256Checksum !== sealed.wireChecksum())) throw new Error('Drive did not confirm the encrypted upload.');
		return this.decodeVaultFile(result);
	}


	/** Convert an existing Drive blob without allocating an entire large file. */
	async convertFileContents(file: DriveFile, cipher: VaultCipher, encrypt: boolean, check: () => void, checkMarker: () => Promise<void>, onProgress?: UploadProgressCallback): Promise<DriveFile> {
		const property = file.properties?.[ENCRYPTED_HEADER_PROPERTY];
		if (Boolean(property) === encrypt) throw new Error('File already uses the requested encryption mode.');
		const header = property ? await cipher.readHeader(file.id, property) : undefined;
		const size = header ? header.size : Number(file.size);
		const checksum = header ? header.checksum : file.sha256Checksum?.toLowerCase();
		if (!file.headRevisionId || !Number.isSafeInteger(size) || size < 0 || !checksum || !/^[0-9a-f]{64}$/.test(checksum) ||
			(header && header.wireSize !== Number(file.size))) throw new Error('Missing verified Drive file metadata: ' + file.name);
		const assertHead = async () => {
			check();
			const current = await this.getRawFile(file.id);
			if (current.trashed || current.headRevisionId !== file.headRevisionId ||
				JSON.stringify(current.parents) !== JSON.stringify(file.parents) || current.properties?.[ENCRYPTED_HEADER_PROPERTY] !== property) {
				throw new Error('Drive file changed during conversion: ' + file.name);
			}
		};
		await assertHead();
		const rawRead = async (start: number, end: number) => {
			check();
			const reply = await this.downloadRawRange(file.id, start, end);
			if (reply.status !== 206 || reply.content.byteLength !== end - start + 1) throw new Error('Drive did not return the requested file range.');
			return reply.content;
		};
		const hash = sha256.create();
		let position = 0;
		const source: Content = size === 0 ? new ArrayBuffer(0) : {
			byteLength: size,
			async read(start: number, end: number) {
				if (start !== position) throw new Error('Conversion upload position changed. Resume conversion.');
				const chunk = header ? await cipher.openRange(file.id, header, start, end - 1, rawRead) : await rawRead(start, end - 1);
				hash.update(new Uint8Array(chunk)); position = end;
				if (end === size) {
					if (bytesToHex(hash.digest()) !== checksum) throw new Error('File bytes changed during conversion: ' + file.name);
					await assertHead();
					await checkMarker();
				}
				return chunk;
			}
		};
		if (size === 0) {
			if (checksum !== bytesToHex(sha256(new Uint8Array(0)))) throw new Error('Invalid empty file digest.');
			// An encrypted empty file still contains an authenticated header.
			if (header) {
				const raw = await rawRead(0, header.wireSize - 1);
				await cipher.open(file.id, raw);
			}
		}
		const sealed = encrypt ? await cipher.seal(file.id, source, checksum) : undefined;
		const payload = sealed ? sealed.source : source;
		const mimeType = encrypt ? ENCRYPTED_MIME : (file.properties?.tetherOriginalMime || 'application/octet-stream');
		const metadata = {
			mimeType,
			properties: {
				[ENCRYPTED_HEADER_PROPERTY]: sealed ? sealed.property : null,
				tetherOriginalMime: encrypt ? (file.mimeType.length < 95 ? file.mimeType : 'application/octet-stream') : null,
				tetherBaseRevision: file.headRevisionId,
			}
		};
		await checkMarker();
		const init = await this.request({
			method: 'PATCH',
			url: 'https://www.googleapis.com/upload/drive/v3/files/' + encodeURIComponent(file.id) + '?uploadType=resumable&fields=' + encodeURIComponent(DRIVE_FILE_FIELDS),
			headers: { 'Content-Type': 'application/json; charset=UTF-8', 'X-Upload-Content-Type': mimeType, 'X-Upload-Content-Length': String(this.getContentLength(payload)) },
			body: JSON.stringify(metadata)
		});
		const url = this.validSessionUrl(init.headers.location || init.headers.Location);
		if (size === 0) { await assertHead(); await checkMarker(); }
		const uploaded = await this.uploadResumableContent(url, payload, mimeType, onProgress);
		const expectedWireHash = sealed ? sealed.wireChecksum() : checksum;
		if (uploaded.id !== file.id || !uploaded.headRevisionId || uploaded.sha256Checksum?.toLowerCase() !== expectedWireHash ||
			Number(uploaded.size) !== this.getContentLength(payload) ||
			(sealed ? uploaded.properties?.[ENCRYPTED_HEADER_PROPERTY] !== sealed.property : !!uploaded.properties?.[ENCRYPTED_HEADER_PROPERTY])) {
			throw new Error('Drive did not verify converted contents: ' + file.name);
		}
		// Drive resumable updates do not reliably offer compare-and-swap. Preserve
		// an intervening edit rather than let a concurrent writer silently lose it.
		const intervening = await this.preserveIntervening(file.id, file.headRevisionId, uploaded.headRevisionId);
		if (intervening.length) throw new Error('A concurrent Drive edit was preserved in version history. Review it before resuming conversion: ' + file.name);
		return uploaded;
	}

	// Drive accepts stale If-Match values on resumable updates. Check the
	// history on commit and when a sibling write appears in the change feed.
	// A Drive keepForever flag cannot be reversed. Pin only the edits at risk.
	async preserveIntervening(fileId: string, base: string, head: string) {
		if (base === head) return [];
		const url = `https://www.googleapis.com/drive/v3/files/${fileId}/revisions`;
		const entries: { id: string; keepForever?: boolean }[] = [];
		const params = new URLSearchParams({ fields: 'nextPageToken,revisions(id,keepForever)', pageSize: '1000' });
		do {
			const page = (await this.request({ method: 'GET', url: `${url}?${params}` })).json;
			entries.push(...page.revisions);
			if (!page.nextPageToken) break;
			params.set('pageToken', page.nextPageToken);
		} while (true);
		const start = entries.findIndex(item => item.id === base);
		const end = entries.findIndex(item => item.id === head);
		if (start < 0 || end <= start) throw new Error('Drive has not confirmed the revision history. Retry sync or check Manage versions.');
		const intervening = entries.slice(start + 1, end);
		for (const item of intervening) {
			if (item.keepForever) continue;
			const saved = await this.request({
				method: 'PATCH', url: `${url}/${item.id}?fields=id,keepForever`,
				headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ keepForever: true })
			});
			if (!saved.json.keepForever) throw new Error('Could not preserve an intervening edit. Check Drive version history.');
		}
		return intervening.map(item => item.id);
	}

	private validSessionUrl(value: string) {
		const url = new URL(value);
		if (url.protocol !== 'https:' || !['www.googleapis.com', 'content.googleapis.com'].includes(url.hostname) ||
			url.username || url.password || url.port || !url.pathname.startsWith('/upload/drive/v3/files')) {
			throw new Error('Drive returned an invalid upload session.');
		}
		return url.toString();
	}

	private async resumeSavedUpload(checkpoint: UploadCheckpoint | undefined, content: Content, mimeType: string, progress?: UploadProgressCallback): Promise<DriveFile | undefined> {
		if (!checkpoint?.url) return;
		const url = this.validSessionUrl(checkpoint.url);
		const total = this.getContentLength(content);
		let response;
		try {
			response = await this.request({ url, method: 'PUT', headers: { 'Content-Range': 'bytes */' + total }, body: new ArrayBuffer(0) });
		} catch (error) {
			if (error instanceof GoogleDriveApiError && [404, 410].includes(error.status)) {
				await checkpoint.save(undefined);
				return;
			}
			throw error;
		}
		if (response.status === 200 || response.status === 201) return response.json;
		if (response.status !== 308) throw new Error('Drive did not confirm the upload position.');
		const range = response.headers.range || response.headers.Range;
		const match = range && /^bytes=0-(\d+)$/.exec(range);
		const offset = match ? Number(match[1]) + 1 : range ? NaN : 0;
		if (!Number.isSafeInteger(offset) || offset < 0 || offset >= total) throw new Error('Drive returned an invalid upload position.');
		// A ranged source verifies the complete second-pass hash. Re-read the
		// acknowledged prefix locally, without transmitting it again.
		if (typeof content !== 'string' && !(content instanceof ArrayBuffer)) {
			for (let start = 0; start < offset; start += CHUNK_SIZE) {
				await content.read(start, Math.min(start + CHUNK_SIZE, offset));
				await sleep(0);
			}
		}
		return this.uploadResumableContent(url, content, mimeType, progress, offset, checkpoint);
	}

	private async uploadResumableContent(uploadUrl: string, content: Content, mimeType: string, onProgress?: UploadProgressCallback, initialOffset = 0, checkpoint?: UploadCheckpoint): Promise<DriveFile> {
		const total = this.getContentLength(content);
		onProgress?.(initialOffset, total);

		// Do not set Content-Length: Obsidian/Chromium requestUrl rejects it with net::ERR_INVALID_ARGUMENT.
		if (initialOffset === 0 && total <= CHUNK_THRESHOLD && (typeof content === 'string' || content instanceof ArrayBuffer)) {
			const body = typeof content === 'string'
				? this.toRequestBody(this.toByteArray(content))
				: content;
			const uploadResponse = await this.request({
				url: uploadUrl,
				method: 'PUT',
				headers: {
					'Content-Type': mimeType,
				},
				body
			});
			onProgress?.(total, total);
			return uploadResponse.json;
		}

		// Large files: keep one Uint8Array view (no full copy), copy only each chunk for the request.
		const bytes = typeof content === 'string' || content instanceof ArrayBuffer ? this.toByteArray(content) : content;
		let offset = initialOffset;
		while (offset < total) {
			const end = Math.min(offset + CHUNK_SIZE, total);
			const chunk = bytes instanceof Uint8Array ? this.toRequestBody(bytes.subarray(offset, end)) : await bytes.read(offset, end);
			const isLast = end === total;
			const headers: Record<string, string> = {
				'Content-Range': `bytes ${offset}-${end - 1}/${total}`,
			};

			if (isLast) {
				headers['Content-Type'] = mimeType;
			}

			onProgress?.(offset, total);

			let uploadResponse;
			try {
				// An uncertain PUT may already have advanced the server offset.
				// For saved sessions, return to reconciliation and probe before retransmitting.
				uploadResponse = await this.request({ url: uploadUrl, method: 'PUT', headers, body: chunk }, true, !checkpoint);
			} catch (error) {
				if (checkpoint && error instanceof GoogleDriveApiError && [404, 410].includes(error.status)) await checkpoint.save(undefined);
				throw error;
			}

			offset = end;
			onProgress?.(offset, total);

			if (isLast && uploadResponse.status !== 308) {
				return uploadResponse.json;
			}

			const range = uploadResponse.headers.range || uploadResponse.headers.Range;
			if (uploadResponse.status !== 308 || range !== `bytes=0-${end - 1}`) {
				throw new Error('Drive did not acknowledge the complete chunk. Retry sync.');
			}
		}

		throw new Error('Resumable upload completed without final response.');
	}

	async getUserInfo(): Promise<{ email: string }> {
		const response = await this.request({
			url: 'https://www.googleapis.com/oauth2/v3/userinfo',
			method: 'GET'
		});
		return response.json;
	}

	async patchFile(id: string, metadata: Partial<DriveFile>): Promise<DriveFile> {
		const response = await this.request({
			url: `https://www.googleapis.com/drive/v3/files/${id}?fields=${encodeURIComponent(DRIVE_FILE_FIELDS)}`,
			method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(metadata)
		});
		return this.decodeVaultFile(response.json);
	}

	async trashFile(fileId: string): Promise<void> {
		const url = `https://www.googleapis.com/drive/v3/files/${fileId}`;
		await this.request({
			url,
			method: 'PATCH',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ trashed: true })
		});
	}
}
