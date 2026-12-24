/**
 * OAuth token storage — home-scoped location, owner-only permissions, the
 * connect/disconnect round trip, and the one-time move of a legacy
 * <package root>/.tokens/ file. Everything runs against a throwaway HOME and a
 * throwaway legacy dir so the test can never read, move or delete a real token:
 * a developer who connected Google before the home store existed has a live
 * refresh token at <root>/.tokens/google.json, and the migration would
 * otherwise carry it into the temp HOME that gets deleted at the end.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, statSync, chmodSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

// homedir() reads HOME on POSIX and USERPROFILE on Windows, and the legacy dir
// is fixed from SEO_INTEL_LEGACY_TOKENS_DIR. All of them must be set BEFORE
// lib/oauth.js resolves its constants, hence the dynamic import below.
const home = mkdtempSync(join(tmpdir(), 'seo-intel-oauth-'));
const legacyDir = join(home, 'legacy-tokens');
process.env.HOME = home;
process.env.USERPROFILE = home;
process.env.SEO_INTEL_LEGACY_TOKENS_DIR = legacyDir;

// The real legacy location. Never written here; recorded so the end of the
// test can prove the module did not touch it.
const realLegacy = join(dirname(fileURLToPath(import.meta.url)), '..', '.tokens', 'google.json');
const realLegacyBefore = existsSync(realLegacy) ? statSync(realLegacy).mtimeMs : null;

const { getTokens, saveTokens, clearTokens, isConnected, listAccounts, normalizeAccount, getAccessToken, getAllConnectionStatus, getAuthUrl } = await import('../lib/oauth.js');

const tokensDir = join(home, '.seo-intel', 'tokens');
const file = join(tokensDir, 'google.json');
const legacyFile = join(legacyDir, 'google.json');
const posix = process.platform !== 'win32';
const tokens = { accessToken: 'a', refreshToken: 'r', expiresAt: 1, scopes: [] };

function writeLegacy(record = { ...tokens, savedAt: 123 }) {
  mkdirSync(legacyDir, { recursive: true });
  writeFileSync(legacyFile, typeof record === 'string' ? record : JSON.stringify(record, null, 2));
  if (posix) chmodSync(legacyFile, 0o644); // how older versions left it
}

try {
  // ── Fresh home ─────────────────────────────────────────────────────────────
  assert.equal(getTokens('google'), null, 'a fresh home has no tokens');
  assert.equal(isConnected('google'), false, 'not connected before saving');
  assert.ok(!existsSync(file), 'reading does not create the token file');
  assert.ok(!existsSync(legacyDir), 'reading does not create the legacy dir either');

  // ── Save → read back ───────────────────────────────────────────────────────
  saveTokens('google', tokens);
  const stored = getTokens('google');
  assert.equal(stored.accessToken, 'a');
  assert.equal(stored.refreshToken, 'r');
  assert.equal(stored.expiresAt, 1);
  assert.deepEqual(stored.scopes, []);
  assert.equal(typeof stored.savedAt, 'number', 'save stamps the record');
  assert.ok(existsSync(file), 'the token file lives under ~/.seo-intel/tokens/');
  assert.equal(isConnected('google'), true, 'connected once tokens are saved');

  // ── Permissions (POSIX only: Windows ignores modes) ───────────────────────
  if (posix) {
    assert.equal(statSync(file).mode & 0o777, 0o600, 'token file is owner-only');
    assert.equal(statSync(tokensDir).mode & 0o777, 0o700, 'tokens dir is owner-only');

    // A file left loose by an older version is tightened on the next save,
    // not just files created fresh.
    chmodSync(file, 0o644);
    saveTokens('google', tokens);
    assert.equal(statSync(file).mode & 0o777, 0o600, 're-saving tightens a pre-existing file');
  }

  // ── Disconnect ─────────────────────────────────────────────────────────────
  clearTokens('google');
  assert.ok(!existsSync(file), 'clearTokens removes the file');
  assert.equal(getTokens('google'), null, 'nothing to read after clearing');
  assert.equal(isConnected('google'), false, 'disconnected after clearing');
  assert.doesNotThrow(() => clearTokens('google'), 'clearing twice is harmless');

  // ── Legacy migration: <root>/.tokens/google.json → home store ─────────────
  const legacyRecord = { ...tokens, savedAt: 123 };
  writeLegacy(legacyRecord);
  assert.deepEqual(getTokens('google'), legacyRecord, 'first read serves the legacy record verbatim');
  assert.ok(existsSync(file), 'the record now lives in the home store');
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), legacyRecord, 'copied without changes (savedAt kept)');
  assert.ok(!existsSync(legacyFile), 'the legacy file is removed once the copy exists');
  if (posix) assert.equal(statSync(file).mode & 0o777, 0o600, 'the migrated copy is owner-only');
  assert.equal(isConnected('google'), true, 'connected through the migrated copy');
  clearTokens('google');

  // A malformed legacy file is left alone and reported as "not connected".
  writeLegacy('not json');
  assert.equal(getTokens('google'), null, 'malformed legacy file is not served');
  assert.ok(existsSync(legacyFile), 'malformed legacy file is left in place');
  assert.ok(!existsSync(file), 'nothing is written to the home store for it');
  rmSync(legacyFile);

  // Disconnecting removes a lingering legacy file too, so the migration cannot
  // resurrect the connection on the next read.
  saveTokens('google', tokens);
  writeLegacy(legacyRecord);
  clearTokens('google');
  assert.ok(!existsSync(file) && !existsSync(legacyFile), 'clearTokens removes both the home and the legacy file');
  assert.equal(getTokens('google'), null, 'nothing comes back after a full disconnect');

  // ── Unwritable home store: keep serving the legacy file ───────────────────
  // A plain file where the tokens dir should be makes every write fail with
  // ENOTDIR — unlike chmod this also works when the test runs as root.
  writeLegacy(legacyRecord);
  rmSync(tokensDir, { recursive: true, force: true });
  writeFileSync(tokensDir, '');
  assert.deepEqual(getTokens('google'), legacyRecord, 'legacy record is served when the home store cannot be written');
  assert.ok(existsSync(legacyFile), 'the legacy file is kept when the copy failed');
  assert.equal(isConnected('google'), true, 'still connected with a read-only home');
  rmSync(tokensDir);
  assert.deepEqual(getTokens('google'), legacyRecord, 'the migration is retried once the store is writable');
  assert.ok(existsSync(file) && !existsSync(legacyFile), 'and completes: home copy present, legacy file gone');
  clearTokens('google');

  // ── Named accounts: a second sign-in beside the default one ───────────────
  // The default sign-in stays in google.json; a named account gets a file of
  // its own, so neither can overwrite, refresh into or disconnect the other.
  const clientsFile = join(tokensDir, 'google-clients.json');
  const main = { accessToken: 'main-a', refreshToken: 'main-r', expiresAt: Date.now() + 3_600_000, scopes: [] };
  const clients = { accessToken: 'clients-a', refreshToken: 'clients-r', expiresAt: Date.now() + 3_600_000, scopes: [] };

  assert.equal(normalizeAccount(undefined), null);
  assert.equal(normalizeAccount(''), null);
  assert.equal(normalizeAccount('default'), null, '"default" names the default sign-in');
  assert.equal(normalizeAccount(' Clients '), 'clients', 'labels are trimmed and lowercased');
  for (const bad of ['someone@example.com', '../google', 'a b', '-x', 'x'.repeat(33)]) {
    assert.throws(() => normalizeAccount(bad), /Invalid account name/, `"${bad}" is refused`);
  }

  saveTokens('google', main);
  assert.equal(isConnected('google', 'clients'), false, 'a named account is not connected just because the default is');
  assert.equal(getTokens('google', 'clients'), null);
  assert.deepEqual(listAccounts('google'), [], 'the default sign-in is not a named account');

  saveTokens('google', clients, 'clients');
  assert.ok(existsSync(clientsFile), 'a named account lives in google-<account>.json');
  if (posix) assert.equal(statSync(clientsFile).mode & 0o777, 0o600, 'and is owner-only like the default');
  assert.equal(getTokens('google', 'clients').refreshToken, 'clients-r');
  assert.equal(getTokens('google').refreshToken, 'main-r', 'saving a named account leaves the default sign-in alone');
  assert.equal(getTokens('google', 'default').refreshToken, 'main-r', '"default" reads the default sign-in');
  assert.equal(await getAccessToken('google', 'clients'), 'clients-a', 'each account serves its own access token');
  assert.equal(await getAccessToken('google'), 'main-a');
  assert.deepEqual(listAccounts('google'), ['clients']);
  assert.deepEqual(getAllConnectionStatus().google.accounts, ['clients'], 'status lists the connected named accounts');
  assert.equal(getAllConnectionStatus().google.connected, true, 'and still reports the default sign-in by itself');

  // A named account never falls back to the legacy package-root file: only
  // the default sign-in ever lived there.
  writeLegacy(legacyRecord);
  assert.equal(getTokens('google', 'other'), null, 'the legacy file is not served as a named account');
  assert.ok(existsSync(legacyFile), 'and is not migrated by a named-account read');
  rmSync(legacyFile);

  // Disconnecting one leaves the other connected, in both directions.
  clearTokens('google', 'clients');
  assert.ok(!existsSync(clientsFile), 'clearTokens removes the named account');
  assert.equal(isConnected('google'), true, 'the default sign-in survives it');
  saveTokens('google', clients, 'clients');
  clearTokens('google');
  assert.equal(isConnected('google'), false);
  assert.equal(isConnected('google', 'clients'), true, 'the named account survives disconnecting the default');
  assert.deepEqual(getAllConnectionStatus().google.accounts, ['clients']);
  await assert.rejects(getAccessToken('google'), /seo-intel auth google$/, 'the default says how to reconnect itself');
  clearTokens('google', 'clients');
  await assert.rejects(getAccessToken('google', 'clients'), /seo-intel auth google --account clients$/, 'a named account names its own flag');

  // The consent URL asks for the account chooser only for a named account:
  // the browser is usually signed in to the default one already.
  const savedClient = [process.env.GOOGLE_CLIENT_ID, process.env.GOOGLE_CLIENT_SECRET];
  process.env.GOOGLE_CLIENT_ID = 'test-client-id';
  process.env.GOOGLE_CLIENT_SECRET = 'test-client-secret';
  try {
    assert.equal(new URL(getAuthUrl('google').url).searchParams.get('prompt'), 'consent');
    assert.equal(new URL(getAuthUrl('google', { account: 'clients' }).url).searchParams.get('prompt'), 'select_account consent');
  } finally {
    for (const [i, key] of ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET'].entries()) {
      if (savedClient[i] === undefined) delete process.env[key];
      else process.env[key] = savedClient[i];
    }
  }

  // ── A named account can bring its own OAuth client ────────────────────────
  // Needed when the shared client belongs to an app limited to one Google
  // organisation. Sign-in and refresh must both use it: a refresh token only
  // works with the client that issued it.
  const clientKeys = ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'GOOGLE_CLIENT_ID_MY_SITES', 'GOOGLE_CLIENT_SECRET_MY_SITES'];
  const savedKeys = clientKeys.map(k => process.env[k]);
  const realFetch = globalThis.fetch;
  try {
    process.env.GOOGLE_CLIENT_ID = 'shared-id';
    process.env.GOOGLE_CLIENT_SECRET = 'shared-secret';
    delete process.env.GOOGLE_CLIENT_ID_MY_SITES;
    delete process.env.GOOGLE_CLIENT_SECRET_MY_SITES;
    const clientIdOf = account => new URL(getAuthUrl('google', { account }).url).searchParams.get('client_id');
    assert.equal(clientIdOf('my-sites'), 'shared-id', 'without a client of its own a named account uses the shared one');

    process.env.GOOGLE_CLIENT_ID_MY_SITES = 'own-id';
    assert.throws(() => clientIdOf('my-sites'), /GOOGLE_CLIENT_SECRET_MY_SITES/, 'half a pair is refused, naming the missing half');
    process.env.GOOGLE_CLIENT_SECRET_MY_SITES = 'own-secret';
    assert.equal(clientIdOf('my-sites'), 'own-id', 'its own client wins once both halves are set');
    assert.equal(clientIdOf(undefined), 'shared-id', 'the default sign-in keeps the shared client');
    assert.equal(clientIdOf('other'), 'shared-id', 'and so does every other account');

    const sent = [];
    let answer = () => new Response(JSON.stringify({ access_token: 'fresh', expires_in: 3600 }), { status: 200 });
    globalThis.fetch = async (url, init) => { sent.push(new URLSearchParams(init.body)); return answer(); };
    const expired = { accessToken: 'old', refreshToken: 'my-r', expiresAt: 1, scopes: [] };
    saveTokens('google', expired, 'my-sites');
    saveTokens('google', { ...expired, refreshToken: 'shared-r' });
    assert.equal(await getAccessToken('google', 'my-sites'), 'fresh');
    assert.deepEqual(['client_id', 'client_secret', 'refresh_token'].map(k => sent[0].get(k)), ['own-id', 'own-secret', 'my-r'], 'refreshes with its own client');
    assert.equal(await getAccessToken('google'), 'fresh');
    assert.deepEqual(['client_id', 'client_secret', 'refresh_token'].map(k => sent[1].get(k)), ['shared-id', 'shared-secret', 'shared-r'], 'the default refreshes with the shared client');

    saveTokens('google', expired, 'my-sites');
    answer = () => new Response('{"error":"unauthorized_client"}', { status: 401 });
    await assert.rejects(getAccessToken('google', 'my-sites'), /seo-intel auth google --account my-sites$/, 'a refused refresh says how to reconnect');
    clearTokens('google', 'my-sites');
    clearTokens('google');
  } finally {
    globalThis.fetch = realFetch;
    clientKeys.forEach((k, i) => { if (savedKeys[i] === undefined) delete process.env[k]; else process.env[k] = savedKeys[i]; });
  }

  // ── Hermetic: the real package root was never touched ─────────────────────
  const realLegacyAfter = existsSync(realLegacy) ? statSync(realLegacy).mtimeMs : null;
  assert.equal(realLegacyAfter, realLegacyBefore, `the test must not read from or write to ${realLegacy}`);
} finally {
  rmSync(home, { recursive: true, force: true });
}

console.log('oauth token storage: PASS');
