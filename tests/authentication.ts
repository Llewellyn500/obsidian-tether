import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import GoogleDriveSyncPlugin from '../main';
import { OAuthManager } from '../auth/oauth';
import { GoogleDriveClient } from '../sync/gdrive';
import { importCredentials, parseLoginResponse, validateCredentials, checkLoginTokens, TETHER_REDIRECT_URI, LOGIN_ATTEMPT_TTL_MS } from '../auth/setup';

const credentials = { clientId: '123-fixture.apps.googleusercontent.com', clientSecret: 'fixture-only' };
const oauthJson = (web: Record<string, unknown> = {}) => JSON.stringify({
  web: { client_id: credentials.clientId, client_secret: credentials.clientSecret, redirect_uris: [TETHER_REDIRECT_URI], ...web },
  access_token: 'must-not-import', refresh_token: 'must-not-import'
});
const attempt = () => ({ authState: 'current-attempt-unique-state', codeVerifier: 'fixture-verifier', authStartedAt: Date.now() });
const callback = (state: string, code = 'fixture-code') => TETHER_REDIRECT_URI + '?' + new URLSearchParams({ code, state });

test('Google OAuth JSON is imported locally, excluding sign-in tokens', () => {
  assert.deepEqual(importCredentials(oauthJson()), credentials);
  assert.deepEqual(importCredentials('Client ID: '+credentials.clientId+'\r\nClient Secret: '+credentials.clientSecret), credentials);
  assert.deepEqual(validateCredentials(' '+credentials.clientId+' ', ' '+credentials.clientSecret+' '), credentials);
});

test('reject wrong OAuth client type, wrong redirect, malformed credentials and non-OAuth JSON', () => {
  assert.throws(() => importCredentials(JSON.stringify({ installed: {} })), /Web application/);
  assert.throws(() => importCredentials(oauthJson({ redirect_uris: ['https://example.com/'] })), /exact Tether redirect URI/);
  assert.throws(() => importCredentials('{"type":"service_account"}'), /Google Cloud/);
  assert.throws(() => importCredentials('{"web":'), /valid credentials JSON/);
  assert.throws(() => validateCredentials('wrong', 'x'), /Client ID/);
  assert.throws(() => validateCredentials(credentials.clientId, '   '), /Client Secret/);
});

test('only matching fresh callback state is accepted and authorization code is decoded once', () => {
  const a = attempt();
  assert.equal(parseLoginResponse(callback(a.authState, 'code%2f+&'), a), 'code%2f+&');
  assert.equal(parseLoginResponse(new URLSearchParams({code: 'fixture', state: a.authState}), a), 'fixture');
  assert.throws(() => parseLoginResponse(callback('wrong-state'), a), /different or previous/);
  assert.throws(() => parseLoginResponse(TETHER_REDIRECT_URI+'?code=abc',a), /different or previous/);
  assert.throws(() => parseLoginResponse('abc',a), /full Tether callback URL/);
  assert.throws(() => parseLoginResponse('https://example.com/?code=abc&state='+a.authState,a), /callback URL/);
  assert.throws(() => parseLoginResponse(callback(a.authState)+'&state='+a.authState,a), /different or previous/);
  assert.throws(() => parseLoginResponse(callback(a.authState), {...a, authStartedAt: 0}), /expired/);
  assert.throws(() => parseLoginResponse(callback(a.authState), a, a.authStartedAt + LOGIN_ATTEMPT_TTL_MS + 1), /expired/);
});

test('a fresh login must grant Drive write scope and return its own refresh token', () => {
  assert.throws(() => checkLoginTokens({}), /offline access/);
  assert.throws(() => checkLoginTokens({ refresh_token:'fixture-refresh', scope:'openid email' }), /Drive access/);
  assert.doesNotThrow(() => checkLoginTokens({ refresh_token:'fixture-refresh', scope:'openid email https://www.googleapis.com/auth/drive' }));
});

function pluginFixture() {
  const plugin = new (GoogleDriveSyncPlugin as any)() as GoogleDriveSyncPlugin;
  plugin.settings = {
    ...credentials, ...attempt(), folderId: '', vaultRootId: '', accessToken: '', refreshToken: '',
    accessTokenExpiresAt: 0, userEmail: ''
  } as any;
  (plugin as any).stateManager = { get: () => undefined };
  let saved = 0;
  plugin.saveSettings = async () => { saved++; };
  return { plugin, saves: () => saved };
}

test('wrong vault or unsolicited callback does not call Google or change local settings', async t => {
  const fixture = pluginFixture();
  const exchange = t.mock.method(OAuthManager, 'exchangeCodeForToken', async () => { throw new Error('unexpected'); });
  assert.equal(await fixture.plugin.finalizeLogin(callback('not-this-vault')), false);
  assert.equal(exchange.mock.calls.length, 0);
  assert.equal(fixture.saves(), 0);
  assert.equal(fixture.plugin.settings.accessToken, '');
});

test('successful login verifies Drive before saving, then refuses duplicate browser callbacks', async t => {
  const fixture = pluginFixture();
  const exchange = t.mock.method(OAuthManager, 'exchangeCodeForToken', async () => ({
    access_token: 'fixture-access', refresh_token: 'fixture-refresh', expires_in: 3600, scope: 'https://www.googleapis.com/auth/drive'
  }));
  t.mock.method(GoogleDriveClient.prototype, 'getUserInfo', async () => ({ email: 'fixture@example.invalid' }));
  const check = t.mock.method(GoogleDriveClient.prototype, 'getStartPageToken', async () => {
    assert.equal(fixture.plugin.settings.accessToken, '');
    return 'fixture-cursor';
  });
  const url = callback(fixture.plugin.settings.authState);
  assert.equal(await fixture.plugin.finalizeLogin(url), true);
  assert.equal(fixture.plugin.settings.accessToken, 'fixture-access');
  assert.equal(fixture.plugin.settings.authState, '');
  assert.equal(fixture.saves(), 1);
  assert.equal(check.mock.calls.length, 1);
  assert.equal(await fixture.plugin.finalizeLogin(url), false);
  assert.equal(exchange.mock.calls.length, 1);
});

test('Drive permission failure leaves stored settings and vault untouched', async t => {
  const fixture = pluginFixture();
  t.mock.method(OAuthManager, 'exchangeCodeForToken', async () => ({
    access_token: 'fixture-access', refresh_token: 'fixture-refresh'
  }));
  t.mock.method(GoogleDriveClient.prototype, 'getUserInfo', async () => ({ email: 'fixture@example.invalid' }));
  t.mock.method(GoogleDriveClient.prototype, 'getStartPageToken', async () => { throw new Error('Drive disabled'); });
  assert.equal(await fixture.plugin.finalizeLogin(callback(fixture.plugin.settings.authState)), false);
  assert.equal(fixture.saves(), 0);
  assert.equal(fixture.plugin.settings.accessToken, '');
  assert.equal(fixture.plugin.settings.refreshToken, '');
});

test('re-authentication cannot silently connect an inaccessible linked vault', async t => {
  const fixture = pluginFixture();
  fixture.plugin.settings.folderId = 'parent';
  fixture.plugin.settings.vaultRootId = 'linked-root';
  t.mock.method(OAuthManager, 'exchangeCodeForToken', async () => ({ access_token: 'fixture-access', refresh_token: 'fixture-refresh' }));
  t.mock.method(GoogleDriveClient.prototype, 'getUserInfo', async () => ({ email: 'other@example.invalid' }));
  t.mock.method(GoogleDriveClient.prototype, 'getStartPageToken', async () => 'cursor');
  t.mock.method(GoogleDriveClient.prototype, 'getFile', async () => { throw new Error('forbidden'); });
  assert.equal(await fixture.plugin.finalizeLogin(callback(fixture.plugin.settings.authState)), false);
  assert.equal(fixture.saves(), 0);
  assert.equal(fixture.plugin.settings.vaultRootId, 'linked-root');
});

test('changing credentials cancels pending callback; editing a signed-in session is refused', async () => {
  const fixture = pluginFixture();
  await fixture.plugin.setGoogleCredentials(credentials.clientId, credentials.clientSecret);
  assert.equal(fixture.plugin.settings.authState, '');
  assert.equal(fixture.plugin.settings.codeVerifier, '');
  assert.equal(fixture.saves(), 1);
  fixture.plugin.settings.accessToken = 'signed-in';
  await assert.rejects(() => fixture.plugin.setGoogleCredentials(credentials.clientId, 'another'), /Log out/);
  assert.equal(fixture.plugin.settings.clientSecret, credentials.clientSecret);
});

test('browser callback produces Obsidian link and retains the manual URL fallback', async () => {
  const html = await readFile('docs/oauth/callback.html','utf8');
  const script = html.match(/<script>([\s\S]*?)<\/script>/)?.[1];
  assert.ok(script);
  const url = callback(attempt().authState, 'encoded+%');
  const elements: Record<string, any> = {};
  const replaced: string[] = [];
  const context = {
    document: { getElementById: (id: string) => elements[id] ??= { hidden: true, addEventListener: () => {} } },
    window: { location: { href: url } }, URL, URLSearchParams,
    history: { replaceState: (_a: any, _b: any, value: string) => replaced.push(value) }
  };
  runInNewContext(script, context);
  const deepLink = new URL(elements['open-button'].href);
  assert.equal(deepLink.protocol, 'obsidian:');
  assert.equal(deepLink.hostname, 'tether-oauth');
  assert.equal(deepLink.searchParams.get('code'), 'encoded+%');
  assert.equal(elements['open-button'].hidden, false);
  assert.equal(elements['callback-url'].value, url);
  assert.deepEqual(replaced, [TETHER_REDIRECT_URI]);
  assert.match(html, /name="referrer" content="no-referrer"/);
});
