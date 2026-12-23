/**
 * SEO Intel — OAuth Manager
 *
 * Handles OAuth 2.0 flows for services that require user authorization:
 *   - Google Search Console (GSC)
 *   - Google Analytics (future)
 *   - Slack notifications (future)
 *
 * Architecture:
 *   - Tokens stored in ~/.seo-intel/tokens/<provider>.json (dir 0700, file
 *     0600). Home-scoped like install.json and the license/update caches:
 *     a global install puts the package root inside node_modules, where
 *     `npm update -g` would wipe the Google connection, and a refresh token
 *     must not be world-readable on a shared machine. Files written by older
 *     versions to <package root>/.tokens/ are moved over on first read.
 *   - One provider can hold several sign-ins. The default one lives in
 *     <provider>.json; a named account ("seo-intel auth google --account
 *     clients") lives beside it in <provider>-<account>.json, and a project
 *     picks it with gsc.account in its config. Each has its own refresh
 *     token, so connecting or disconnecting one never touches another. A
 *     named account can also have an OAuth client of its own in .env
 *     (GOOGLE_CLIENT_ID_CLIENTS); without one it uses the shared client.
 *   - Local callback server on configurable port for OAuth redirects
 *   - Refresh tokens auto-renewed before expiry
 *   - Works alongside API key auth (users can choose either)
 *
 * Flow:
 *   1. User runs `seo-intel auth google` or clicks "Connect" in web wizard
 *   2. Opens browser to Google consent screen
 *   3. Google redirects to localhost:PORT/oauth/callback
 *   4. We exchange code for tokens, store them
 *   5. Subsequent API calls use the stored access token (auto-refresh)
 */

import { existsSync, readFileSync, readdirSync, writeFileSync, mkdirSync, unlinkSync, chmodSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { homedir } from 'os';
import { createServer } from 'http';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..');

const TOKENS_DIR = join(homedir(), '.seo-intel', 'tokens');

// Where versions before the home-scoped store kept tokens. Kept ONLY so
// migrateLegacyTokens() can find and move them; nothing writes here anymore.
// SEO_INTEL_LEGACY_TOKENS_DIR overrides it so the test suite can exercise the
// migration without ever reading from (or deleting in) the real package root.
const LEGACY_TOKENS_DIR = process.env.SEO_INTEL_LEGACY_TOKENS_DIR || join(ROOT, '.tokens');

// ── Provider Configs ───────────────────────────────────────────────────────

const PROVIDERS = {
  google: {
    name: 'Google',
    authUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenUrl: 'https://oauth2.googleapis.com/token',
    scopes: [
      'https://www.googleapis.com/auth/webmasters.readonly',   // Search Console
      'https://www.googleapis.com/auth/analytics.readonly',     // Analytics (future)
    ],
    // Client ID/Secret come from .env or project config
    envClientId: 'GOOGLE_CLIENT_ID',
    envClientSecret: 'GOOGLE_CLIENT_SECRET',
  },
  // Future providers:
  // slack: { ... },
  // github: { ... },
};

// ── Token Storage ──────────────────────────────────────────────────────────

function ensureTokenDir() {
  if (!existsSync(TOKENS_DIR)) mkdirSync(TOKENS_DIR, { recursive: true, mode: 0o700 });
}

/**
 * Normalise an account label. Nothing, '' and 'default' all mean the default
 * sign-in (returned as null), so a config can say "default" out loud. A named
 * account becomes part of a file name, hence the narrow alphabet: lowercase
 * letters, digits, '-' and '_', starting with a letter or digit, 32 at most.
 * An address is refused on purpose: the label is a name you choose, and it is
 * written into project configs that may be shared.
 *
 * @param {string|null|undefined} account
 * @returns {string|null} the label, or null for the default sign-in
 */
export function normalizeAccount(account) {
  if (account === undefined || account === null) return null;
  const label = String(account).trim().toLowerCase();
  if (!label || label === 'default') return null;
  if (!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(label)) {
    throw new Error(
      `Invalid account name "${account}". Use a short label of lowercase letters, digits, "-" or "_" `
      + '(for example "clients"), not an email address.',
    );
  }
  return label;
}

function tokenPath(provider, account) {
  const label = normalizeAccount(account);
  return join(TOKENS_DIR, label ? `${provider}-${label}.json` : `${provider}.json`);
}

function legacyTokenPath(provider) {
  return join(LEGACY_TOKENS_DIR, `${provider}.json`);
}

/**
 * Write a token record owner-only. `mode` on writeFileSync only applies when
 * the file is created, so chmod afterwards to tighten one that already exists
 * (e.g. written loose by an older version). Windows has no POSIX modes and
 * may throw here; the write itself already succeeded, so ignore it.
 */
function writeTokenFile(path, record) {
  ensureTokenDir();
  writeFileSync(path, JSON.stringify(record, null, 2), { mode: 0o600 });
  try { chmodSync(path, 0o600); } catch { /* Windows ignores modes */ }
}

/**
 * One-time move of a token file from <package root>/.tokens/ into the home
 * store. Runs only when the home store has nothing for this provider. The
 * record is copied verbatim and returned so the caller can serve it straight
 * away; the legacy file is removed once the copy exists. If the home store
 * cannot be written (read-only HOME) the legacy file is left where it is and
 * still served, so a working connection does not turn into "not connected".
 *
 * @returns {object | null} the migrated record, or null when there is none
 */
function migrateLegacyTokens(provider) {
  const legacy = legacyTokenPath(provider);
  if (!existsSync(legacy)) return null;
  let record;
  try {
    record = JSON.parse(readFileSync(legacy, 'utf8'));
  } catch {
    return null; // unreadable or malformed: leave it, the caller reports "not connected"
  }
  try {
    writeTokenFile(tokenPath(provider), record);
  } catch {
    return record; // home store unwritable: keep serving the legacy file, retry next read
  }
  try { unlinkSync(legacy); } catch { /* leave it; the home copy wins from now on */ }
  return record;
}

/**
 * Read stored tokens for a provider.
 * @param {string} provider - e.g. 'google'
 * @param {string} [account] - a named account; omit for the default sign-in
 * @returns {{ accessToken, refreshToken, expiresAt, scopes } | null}
 */
export function getTokens(provider, account) {
  const label = normalizeAccount(account);
  try {
    const path = tokenPath(provider, label);
    if (existsSync(path)) return JSON.parse(readFileSync(path, 'utf8'));
    // Only the default sign-in ever lived in the package root.
    return label ? null : migrateLegacyTokens(provider);
  } catch {
    return null;
  }
}

/**
 * Save tokens for a provider (owner-only file under ~/.seo-intel/tokens/).
 */
export function saveTokens(provider, tokens, account) {
  writeTokenFile(tokenPath(provider, account), {
    ...tokens,
    savedAt: Date.now(),
  });
}

/**
 * Delete stored tokens (disconnect). For the default sign-in this also
 * removes a legacy package-root file if one is still around, so a disconnect
 * cannot be undone by the migration on the next read. Disconnecting a named
 * account removes that account's file and nothing else.
 */
export function clearTokens(provider, account) {
  const label = normalizeAccount(account);
  const paths = label ? [tokenPath(provider, label)] : [tokenPath(provider), legacyTokenPath(provider)];
  for (const p of paths) {
    try {
      if (existsSync(p)) unlinkSync(p);
    } catch { /* ok */ }
  }
}

/**
 * Check if a provider is connected (has valid-looking tokens).
 * @param {string} provider
 * @param {string} [account] - a named account; omit for the default sign-in
 */
export function isConnected(provider, account) {
  const tokens = getTokens(provider, account);
  return !!(tokens?.accessToken && tokens?.refreshToken);
}

/**
 * The named accounts that have a token file for this provider, sorted. The
 * default sign-in is not in the list: it has no name.
 * @param {string} provider
 * @returns {string[]}
 */
export function listAccounts(provider) {
  let files;
  try {
    files = readdirSync(TOKENS_DIR);
  } catch {
    return [];
  }
  const prefix = `${provider}-`;
  const accounts = [];
  for (const f of files) {
    if (!f.startsWith(prefix) || !f.endsWith('.json')) continue;
    const label = f.slice(prefix.length, -'.json'.length);
    try {
      if (normalizeAccount(label) === label) accounts.push(label);
    } catch { /* not a name this module would have written */ }
  }
  return accounts.sort();
}

/** `seo-intel auth google`, with the account flag when there is one. */
function authCommand(provider, account) {
  const label = normalizeAccount(account);
  return `seo-intel auth ${provider}${label ? ` --account ${label}` : ''}`;
}

// ── Client Credentials ─────────────────────────────────────────────────────

/**
 * The .env names that hold an account's own OAuth client: GOOGLE_CLIENT_ID
 * becomes GOOGLE_CLIENT_ID_CLIENTS for the account "clients" ("-" reads as
 * "_", since env names cannot hold a dash). The default sign-in has only the
 * plain names.
 */
function clientEnvNames(provider, account) {
  const config = PROVIDERS[provider];
  if (!config) throw new Error(`Unknown OAuth provider: ${provider}`);
  const label = normalizeAccount(account);
  const suffix = label ? `_${label.toUpperCase().replace(/-/g, '_')}` : '';
  return { id: `${config.envClientId}${suffix}`, secret: `${config.envClientSecret}${suffix}` };
}

/**
 * Get OAuth client credentials from .env.
 * For Google, users create a project at console.cloud.google.com
 * and paste client_id + client_secret.
 *
 * A named account uses its own client when .env has one, else the shared
 * client. Its own is needed when the shared one belongs to a Google Cloud app
 * limited to one organisation: Google then refuses every outside account
 * ("Error 403: org_internal"). Half a pair is an error, because an id from
 * one client with the secret of another fails at Google with a message that
 * does not say why.
 */
function getClientCredentials(provider, account) {
  const shared = clientEnvNames(provider);
  const own = clientEnvNames(provider, account);

  if (own.id !== shared.id) {
    const clientId = process.env[own.id];
    const clientSecret = process.env[own.secret];
    if (clientId && clientSecret) return { clientId, clientSecret };
    if (clientId || clientSecret) {
      throw new Error(`Missing ${clientId ? own.secret : own.id} in .env: ${own.id} and ${own.secret} must be set together.`);
    }
  }

  const clientId = process.env[shared.id];
  const clientSecret = process.env[shared.secret];
  if (!clientId || !clientSecret) return null;
  return { clientId, clientSecret };
}

// ── OAuth Flow ─────────────────────────────────────────────────────────────

const DEFAULT_CALLBACK_PORT = 9876;

/**
 * Build the OAuth authorization URL.
 * @param {string} provider
 * @param {object} [opts]
 * @param {number} [opts.port] - callback port (default 9876)
 * @param {string[]} [opts.scopes] - override default scopes
 * @param {string} [opts.account] - a named account: adds Google's account chooser
 * @returns {{ url: string, state: string }}
 */
export function getAuthUrl(provider, opts = {}) {
  const config = PROVIDERS[provider];
  if (!config) throw new Error(`Unknown OAuth provider: ${provider}`);

  const creds = getClientCredentials(provider, opts.account);
  if (!creds) {
    throw new Error(
      `Missing ${config.envClientId} and ${config.envClientSecret} in .env.\n` +
      `  → Set up OAuth credentials at https://console.cloud.google.com/apis/credentials`
    );
  }

  const port = opts.port || DEFAULT_CALLBACK_PORT;
  const redirectUri = `http://localhost:${port}/oauth/callback`;
  const scopes = opts.scopes || config.scopes;
  const state = Math.random().toString(36).slice(2, 14);

  const params = new URLSearchParams({
    client_id: creds.clientId,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: scopes.join(' '),
    access_type: 'offline',       // get refresh token
    // Always show consent to ensure a refresh token. A named account also
    // gets the account chooser: the browser is usually signed in to the
    // default account already, and without the chooser Google would connect
    // that one again under the new name.
    prompt: normalizeAccount(opts.account) ? 'select_account consent' : 'consent',
    state,
  });

  return {
    url: `${config.authUrl}?${params.toString()}`,
    state,
    redirectUri,
    port,
  };
}

/**
 * Exchange authorization code for tokens.
 * @param {string} provider
 * @param {string} code - authorization code from callback
 * @param {string} redirectUri
 * @param {string} [account] - store under this named account
 * @returns {Promise<{ accessToken, refreshToken, expiresAt, scopes }>}
 */
async function exchangeCode(provider, code, redirectUri, account) {
  const config = PROVIDERS[provider];
  const creds = getClientCredentials(provider, account);

  const body = new URLSearchParams({
    code,
    client_id: creds.clientId,
    client_secret: creds.clientSecret,
    redirect_uri: redirectUri,
    grant_type: 'authorization_code',
  });

  const res = await fetch(config.tokenUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  });

  if (!res.ok) {
    const err = await res.text();
    throw new Error(`Token exchange failed: ${res.status} ${err}`);
  }

  const data = await res.json();

  const tokens = {
    accessToken: data.access_token,
    refreshToken: data.refresh_token,
    expiresAt: Date.now() + (data.expires_in * 1000) - 60000, // 1min buffer
    scopes: data.scope?.split(' ') || [],
    tokenType: data.token_type,
  };

  saveTokens(provider, tokens, account);
  return tokens;
}

/**
 * Refresh an expired access token.
 * @param {string} provider
 * @param {string} [account] - a named account; omit for the default sign-in
 * @returns {Promise<string>} new access token
 */
export async function refreshAccessToken(provider, account) {
  const config = PROVIDERS[provider];
  const creds = getClientCredentials(provider, account);
  const stored = getTokens(provider, account);

  if (!stored?.refreshToken) {
    throw new Error(`No refresh token for ${provider}. Re-authenticate with: ${authCommand(provider, account)}`);
  }
  // A connected account whose token has expired still needs the client
  // credentials to refresh. Without them this used to fail deep inside the
  // request with a TypeError instead of naming what is missing.
  if (!creds) {
    throw new Error(`Cannot refresh the ${config.name} token: ${config.envClientId} and ${config.envClientSecret} are not set in .env.`);
  }

  const body = new URLSearchParams({
    refresh_token: stored.refreshToken,
    client_id: creds.clientId,
    client_secret: creds.clientSecret,
    grant_type: 'refresh_token',
  });

  const res = await fetch(config.tokenUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  });

  if (!res.ok) {
    const err = await res.text();
    // A refresh token only works with the client that issued it, so changing
    // the client in .env after connecting lands here as well.
    throw new Error(`Token refresh failed: ${res.status} ${err}. Re-authenticate with: ${authCommand(provider, account)}`);
  }

  const data = await res.json();

  const tokens = {
    ...stored,
    accessToken: data.access_token,
    expiresAt: Date.now() + (data.expires_in * 1000) - 60000,
  };

  // Google doesn't always return a new refresh token
  if (data.refresh_token) {
    tokens.refreshToken = data.refresh_token;
  }

  saveTokens(provider, tokens, account);
  return tokens.accessToken;
}

/**
 * Get a valid access token (auto-refreshes if expired).
 * @param {string} provider
 * @param {string} [account] - a named account; omit for the default sign-in
 * @returns {Promise<string>} access token ready to use
 */
export async function getAccessToken(provider, account) {
  const tokens = getTokens(provider, account);
  if (!tokens) {
    throw new Error(`Not connected to ${provider}. Run: ${authCommand(provider, account)}`);
  }

  // Refresh if expired (or within 1min of expiry)
  if (Date.now() >= tokens.expiresAt) {
    return refreshAccessToken(provider, account);
  }

  return tokens.accessToken;
}

// ── Local Callback Server ──────────────────────────────────────────────────

/**
 * Start a temporary local server to handle the OAuth callback.
 * Returns a promise that resolves with the auth code.
 *
 * @param {string} provider
 * @param {string} expectedState
 * @param {number} port
 * @returns {Promise<{ code: string }>}
 */
function startCallbackServer(provider, expectedState, port) {
  return new Promise((resolve, reject) => {
    const server = createServer((req, res) => {
      const url = new URL(req.url, `http://localhost:${port}`);

      if (url.pathname === '/oauth/callback') {
        const code = url.searchParams.get('code');
        const state = url.searchParams.get('state');
        const error = url.searchParams.get('error');

        if (error) {
          res.writeHead(200, { 'Content-Type': 'text/html' });
          res.end(`
            <html><body style="font-family:system-ui;text-align:center;padding:60px;">
              <h2 style="color:#e74c3c;">❌ Authorization failed</h2>
              <p>${error}</p>
              <p style="color:#888;">You can close this tab.</p>
            </body></html>
          `);
          server.close();
          reject(new Error(`OAuth denied: ${error}`));
          return;
        }

        if (state !== expectedState) {
          res.writeHead(400, { 'Content-Type': 'text/html' });
          res.end('<h2>State mismatch — possible CSRF. Try again.</h2>');
          server.close();
          reject(new Error('OAuth state mismatch'));
          return;
        }

        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end(`
          <html><body style="font-family:system-ui;text-align:center;padding:60px;">
            <h2 style="color:#2ecc71;">✅ Connected to ${PROVIDERS[provider]?.name || provider}!</h2>
            <p style="color:#888;">You can close this tab and return to the terminal.</p>
          </body></html>
        `);

        server.close();
        resolve({ code });
      } else {
        res.writeHead(404);
        res.end();
      }
    });

    server.listen(port, () => {
      // Server ready
    });

    // Auto-timeout after 3 minutes
    setTimeout(() => {
      server.close();
      reject(new Error('OAuth callback timed out (3 minutes). Try again.'));
    }, 180000);
  });
}

// ── Public API: Full OAuth Flow ────────────────────────────────────────────

/**
 * Run the full OAuth flow for a provider.
 * Opens browser → waits for callback → exchanges code → stores tokens.
 *
 * @param {string} provider - e.g. 'google'
 * @param {object} [opts]
 * @param {number} [opts.port] - callback port
 * @param {boolean} [opts.openBrowser] - auto-open browser (default true)
 * @param {string} [opts.account] - store the sign-in under this named account
 *   instead of the default one; the default sign-in is left as it is
 * @returns {Promise<{ success: boolean, provider: string, account: string|null, scopes: string[] }>}
 */
export async function startOAuthFlow(provider, opts = {}) {
  // Refuse a bad label before a browser opens, not after the consent screen.
  const account = normalizeAccount(opts.account);
  const { url, state, redirectUri, port } = getAuthUrl(provider, opts);

  // Start callback server BEFORE opening browser
  const callbackPromise = startCallbackServer(provider, state, port);

  // Open browser
  if (opts.openBrowser !== false) {
    const { exec } = await import('child_process');
    const cmd = process.platform === 'darwin' ? 'open' :
                process.platform === 'win32' ? 'start' : 'xdg-open';
    exec(`${cmd} "${url}"`);
  }

  // Wait for callback
  const { code } = await callbackPromise;

  // Exchange code for tokens
  const tokens = await exchangeCode(provider, code, redirectUri, account);

  return {
    success: true,
    provider,
    account,
    scopes: tokens.scopes,
  };
}

// ── Provider Status ────────────────────────────────────────────────────────

/**
 * Get connection status for all providers.
 * Useful for the web wizard and status command.
 */
export function getAllConnectionStatus() {
  const statuses = {};
  for (const [key, config] of Object.entries(PROVIDERS)) {
    const tokens = getTokens(key);
    const creds = getClientCredentials(key);
    statuses[key] = {
      name: config.name,
      connected: !!(tokens?.accessToken && tokens?.refreshToken),
      hasCredentials: !!creds,
      expiresAt: tokens?.expiresAt || null,
      scopes: tokens?.scopes || [],
      needsSetup: !creds,
      // Named accounts with a usable sign-in, beside the default one above.
      accounts: listAccounts(key).filter(account => isConnected(key, account)),
    };
  }
  return statuses;
}

/**
 * Available providers and their required env vars.
 * Shown in setup wizard to guide users.
 */
export function getProviderRequirements() {
  return Object.entries(PROVIDERS).map(([key, config]) => ({
    id: key,
    name: config.name,
    envVars: [config.envClientId, config.envClientSecret],
    scopes: config.scopes,
    setupUrl: key === 'google' ? 'https://console.cloud.google.com/apis/credentials' : null,
  }));
}
