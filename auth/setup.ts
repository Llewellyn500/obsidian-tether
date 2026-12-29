export const TETHER_REDIRECT_URI = 'https://llewellyn500.github.io/obsidian-tether/oauth/callback.html';
export const PERSONAL_MODE_SETUP_URL = 'https://console.cloud.google.com/auth/overview/personal';
export const DRIVE_API_SETUP_URL = 'https://console.cloud.google.com/apis/library/drive.googleapis.com';
export const LOGIN_ATTEMPT_TTL_MS = 20 * 60 * 1000;

export interface GoogleCredentials {
	clientId: string;
	clientSecret: string;
}

export function validateCredentials(clientId: string, clientSecret: string): GoogleCredentials {
	const id = clientId.trim();
	const secret = clientSecret.trim();
	if (!/^[a-zA-Z0-9_-]+\.apps\.googleusercontent\.com$/.test(id)) {
		throw new Error('Enter the Google OAuth Client ID ending in .apps.googleusercontent.com.');
	}
	if (!secret || secret.length > 1024 || /\s/.test(secret)) {
		throw new Error('Enter your Google OAuth Client Secret, without spaces.');
	}
	return { clientId: id, clientSecret: secret };
}

/** Import only the OAuth client credentials, never tokens, vault settings or unrelated JSON. */
export function importCredentials(input: string): GoogleCredentials {
	if (input.length > 64 * 1024) throw new Error('Choose a Google OAuth credentials JSON file.');
	const trimmed = input.trim();
	if (trimmed.startsWith('{')) {
		let document: any;
		try { document = JSON.parse(trimmed); } catch { throw new Error('This is not valid credentials JSON.'); }
		if (document.installed) throw new Error('Create a Web application OAuth client, not a Desktop app client.');
		const web = document.web;
		if (!web || typeof web.client_id !== 'string' || typeof web.client_secret !== 'string') {
			throw new Error('Choose the OAuth Web application JSON downloaded from Google Cloud.');
		}
		if (!Array.isArray(web.redirect_uris) || !web.redirect_uris.includes(TETHER_REDIRECT_URI)) {
			throw new Error('Add the exact Tether redirect URI to this Web application in Google Cloud, then download its JSON again.');
		}
		return validateCredentials(web.client_id, web.client_secret);
	}
	const id = trimmed.match(/^Client ID:\s*([^\r\n]+)/im)?.[1];
	const secret = trimmed.match(/^Client Secret:\s*([^\r\n]+)/im)?.[1];
	if (!id || !secret) throw new Error('Paste the credentials copied from Tether or import the Google OAuth JSON.');
	return validateCredentials(id, secret);
}

export interface LoginAttempt {
	codeVerifier: string;
	authState: string;
	authStartedAt: number;
}

/** Accept the browser callback only at the registered URL, or params from our protocol handler. */
export function parseLoginResponse(input: string | URLSearchParams, attempt: LoginAttempt, now = Date.now()): string {
	if (!attempt.codeVerifier || !attempt.authState || !attempt.authStartedAt ||
		now < attempt.authStartedAt || now - attempt.authStartedAt > LOGIN_ATTEMPT_TTL_MS) {
		throw new Error('This login attempt has expired. Select Sign in with Google again.');
	}
	let params: URLSearchParams;
	if (typeof input === 'string') {
		let url: URL;
		try { url = new URL(input.trim()); } catch { throw new Error('Paste the full Tether callback URL, not just the code.'); }
		const expected = new URL(TETHER_REDIRECT_URI);
		if (url.origin !== expected.origin || url.pathname !== expected.pathname || url.username || url.password || url.hash) {
			throw new Error('Use the callback URL from the Tether sign-in page.');
		}
		params = url.searchParams;
	} else {
		params = input;
	}
	if (params.getAll('state').length !== 1 || params.get('state') !== attempt.authState) {
		throw new Error('This response belongs to a different or previous login. Return to the vault where you started sign-in.');
	}
	if (params.has('error')) {
		if (params.get('error') === 'access_denied') throw new Error('Google sign-in was cancelled or permission was denied. Try again.');
		if (params.get('error') === 'client_user_mismatch') throw new Error('Use the Google account that created your Personal mode project.');
		throw new Error('Google could not complete sign-in. Check your Google Cloud setup and try again.');
	}
	const code = params.get('code');
	if (!code || params.getAll('code').length !== 1) throw new Error('Google did not return a valid authorization code.');
	// URLSearchParams has already decoded the browser's escaping exactly once.
	return code;
}

export function checkLoginTokens(tokens: { scope?: string; refresh_token?: string }) {
	if (!tokens.refresh_token) throw new Error('Google did not grant offline access. Sign in again and approve access.');
	if (tokens.scope && !tokens.scope.split(/\s+/).includes('https://www.googleapis.com/auth/drive')) {
		throw new Error('Allow Google Drive access when signing in. Tether needs it to sync your vault.');
	}
}
