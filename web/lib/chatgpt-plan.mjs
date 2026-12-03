import { createHash, createPublicKey, randomBytes, randomUUID, verify } from 'node:crypto';
import { lstat, mkdir, readFile, rename, rm, rmdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { assertOpenAiOk, ChatGptPlanError, completedText } from './chatgpt-responses.mjs';
import { protectWindowsSession } from './chatgpt-windows-protection.mjs';

const ISSUER = 'https://auth.openai.com';
const RESOURCE = 'https://api.openai.com/v1';
const SCOPES = 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct';
const DYNAMIC_CLIENT = 'dynamic_agent_client';
const ATTEMPT_TTL = 10 * 60 * 1000;
export const CALLBACK_PATH = '/api/settings/ai/chatgpt/callback';

const UNUSABLE_REFRESH = new Set(['invalid_grant', 'invalid_refresh_token', 'token_expired',
  'refresh_token_expired', 'refresh_token_invalidated', 'refresh_token_reused']);

const random = () => randomBytes(32).toString('base64url');
const hasPlan = (record) => ['resource.invoke', 'chatgpt.tokens.use.direct'].every((scope) => record?.scopes.includes(scope));
const string = (value) => typeof value === 'string' && value.length > 0;

async function validateIdentity(idToken, jwks, { clientId, nonce, now }) {
  try {
    const [header, payload, signature, extra] = idToken.split('.');
    const decode = (part) => JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
    const { alg, kid } = decode(header);
    if (!signature || extra !== undefined || alg !== 'RS256' || !string(kid)) throw new Error();
    const key = jwks.keys.find((entry) => entry.kid === kid && entry.kty === 'RSA'
      && (!entry.alg || entry.alg === alg) && (!entry.use || entry.use === 'sig'));
    if (!key || !verify('RSA-SHA256', Buffer.from(`${header}.${payload}`), createPublicKey({ key, format: 'jwk' }),
      Buffer.from(signature, 'base64url'))) throw new Error();
    const claims = decode(payload);
    const audience = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (claims.iss !== ISSUER || !audience.includes(clientId)
      || ((audience.length > 1 || claims.azp !== undefined) && claims.azp !== clientId)
      || !Number.isFinite(claims.exp) || claims.exp <= now / 1000
      || (claims.nbf !== undefined && (!Number.isFinite(claims.nbf) || claims.nbf > now / 1000))
      || claims.nonce !== nonce || !string(claims.sub)) throw new Error();
    return { subject: claims.sub, email: string(claims.email) ? claims.email : null };
  } catch {
    throw new ChatGptPlanError('OpenAI account identity could not be validated. Start a new sign-in.', 401);
  }
}

function credentials(data, now) {
  if (!string(data.access_token) || !string(data.token_type) || data.token_type.toLowerCase() !== 'bearer'
    || !Number.isFinite(data.expires_in) || data.expires_in <= 0 || typeof data.scope !== 'string') {
    throw new ChatGptPlanError('OpenAI returned an invalid token response.', 502);
  }
  return {
    accessToken: data.access_token,
    refreshToken: string(data.refresh_token) ? data.refresh_token : null,
    scopes: data.scope.split(/\s+/).filter(Boolean),
    expiresAt: now + data.expires_in * 1000,
  };
}

/** @param {{origin: string, dir: string, fetcher?: typeof fetch, now?: () => number}} options */
export function createChatGptPlan({ origin, dir, fetcher = fetch, now = Date.now }) {
  const redirectUri = `${origin}${CALLBACK_PATH}`;
  const windows = process.platform === 'win32';
  const file = path.join(dir, windows ? 'session.dpapi' : 'session.json');
  const lock = path.join(dir, 'session.lock');
  let protectedCache;
  const attempts = new Map();
  /** @type {Promise<void>} */
  let queue = Promise.resolve();

  /** @template T @param {() => Promise<T>} task @param {boolean} [writes] */
  function exclusive(task, writes = true) {
    const next = queue.then(async () => {
      if (!writes) return task();
      await mkdir(dir, { recursive: true, mode: 0o700 });
      await assertPrivateDirectory();
      try {
        await mkdir(lock, { mode: 0o700 });
      } catch (error) {
        if (error.code === 'EEXIST') throw new ChatGptPlanError('Another BABOK process is updating the ChatGPT session. Retry shortly.', 409);
        throw error;
      }
      try {
        return await task();
      } finally {
        await rmdir(lock);
      }
    });
    queue = next.then(() => {}, () => {});
    return next;
  }

  async function load() {
    try {
      await assertPrivateDirectory();
      const info = await lstat(file);
      if (!info.isFile() || (process.platform !== 'win32' && ((info.mode & 0o077) || info.uid !== process.getuid()))) {
        throw new ChatGptPlanError('ChatGPT plan credentials must be a private, owner-only file.', 503);
      }
      const disk = await readFile(file, 'utf8');
      if (!windows) return JSON.parse(disk);
      if (protectedCache?.disk !== disk) protectedCache = { disk, json: await protectWindowsSession(disk, true) };
      return JSON.parse(protectedCache.json);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      if (windows) {
        const legacy = await lstat(path.join(dir, 'session.json'), { throwIfNoEntry: false }).catch((failure) => {
          if (failure.code !== 'ENOENT') throw failure;
          return undefined;
        });
        if (legacy) throw new ChatGptPlanError('Legacy plaintext ChatGPT storage found. Disconnect BABOK in ChatGPT Settings and remove session.json before signing in again.', 503);
      }
      return { hostId: null, active: null, model: null, planEnabled: false, accounts: [] };
    }
  }

  async function assertPrivateDirectory() {
    const info = await lstat(dir);
    if (!info.isDirectory() || (process.platform !== 'win32' && ((info.mode & 0o077) || info.uid !== process.getuid()))) {
      throw new ChatGptPlanError('ChatGPT plan storage must be a private, owner-only directory.', 503);
    }
  }

  async function save(data) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await assertPrivateDirectory();
    const tmp = `${file}.${randomUUID()}.tmp`;
    const json = JSON.stringify(data);
    const disk = windows ? await protectWindowsSession(json) : json;
    try {
      await writeFile(tmp, disk, { flag: 'wx', mode: 0o600 });
      await rename(tmp, file);
      if (windows) protectedCache = { disk, json };
    } finally {
      await rm(tmp, { force: true });
    }
  }

  const accountFor = (data, id = data.active) => data.accounts.find((account) => account.clientId === id);
  function assertActive(data, clientId) {
    if (clientId !== data.active) throw new ChatGptPlanError('The active ChatGPT account changed. Reload AI settings and try again.', 409);
  }
  const oauthPost = (endpoint, fields) => request(`${ISSUER}/api/accounts/oauth/${endpoint}`, {
    method: 'POST', body: new URLSearchParams(fields),
  });

  async function request(url, init = {}, ms = 15_000) {
    try {
      return await fetcher(url, { ...init, signal: AbortSignal.timeout(ms), redirect: 'error', cache: 'no-store' });
    } catch {
      throw new ChatGptPlanError('Could not reach OpenAI for ChatGPT plan usage. Try again later.', 502);
    }
  }

  async function json(response) {
    return response.json().catch(() => { throw new ChatGptPlanError('OpenAI returned an invalid response.', 502); });
  }

  function clearCredentials(account) {
    Object.assign(account, { accessToken: null, refreshToken: null, idToken: null, scopes: [], expiresAt: 0 });
  }

  async function access(data) {
    const account = accountFor(data);
    if (!account?.accessToken) throw new ChatGptPlanError('Sign in with ChatGPT in AI settings first.', 401);
    if (!hasPlan(account)) throw new ChatGptPlanError('ChatGPT plan usage permission was not granted. Enable it in AI settings.', 403);
    if (account.expiresAt > now() + 60_000 || (!account.refreshToken && account.expiresAt > now())) return account.accessToken;
    if (!account.refreshToken) throw new ChatGptPlanError('ChatGPT plan access has expired. Sign in again.', 401);
    const response = await oauthPost('token', { grant_type: 'refresh_token', client_id: account.clientId,
      refresh_token: account.refreshToken, resource: RESOURCE });
    const body = await response.json().catch(() => null);
    if (!response.ok) {
      if (UNUSABLE_REFRESH.has(body?.error) || UNUSABLE_REFRESH.has(body?.error?.code)) {
        clearCredentials(account);
        await save(data);
        throw new ChatGptPlanError('ChatGPT plan access has expired or was revoked. Sign in again.', 401);
      }
      throw new ChatGptPlanError(`ChatGPT plan access could not be renewed (HTTP ${response.status}).`, 502);
    }
    Object.assign(account, credentials({
      scope: account.scopes.join(' '), refresh_token: account.refreshToken, ...body,
    }, now()));
    await save(data);
    if (!hasPlan(account)) throw new ChatGptPlanError('ChatGPT plan usage permission is no longer available.', 403);
    return account.accessToken;
  }

  async function models(data) {
    const token = await access(data);
    const response = await request(`${RESOURCE}/models`, { headers: { Authorization: `Bearer ${token}` } });
    await assertOpenAiOk(response);
    const catalog = await json(response);
    if (!Array.isArray(catalog?.models)) throw new ChatGptPlanError('OpenAI did not return a ChatGPT plan model catalog.', 502);
    return catalog.models.filter((model) => model?.visibility === 'list' && string(model.slug) && string(model.display_name))
      .map((model) => ({ slug: model.slug, name: model.display_name }));
  }

  return {
    origin,
    status: () => exclusive(async () => {
      const data = await load();
      return {
        active: data.active,
        model: data.model,
        planEnabled: Boolean(data.planEnabled ?? data.model),
        accounts: data.accounts.map(({ clientId, email, accessToken, scopes }) => ({
          clientId, email, connected: Boolean(accessToken), plan: Boolean(accessToken) && hasPlan({ scopes }),
        })),
      };
    }, false),
    /** @param {string | null} [clientId] @param {boolean} [consent] */
    begin: (clientId = null, consent = false) => exclusive(async () => {
      const data = await load();
      const account = clientId ? accountFor(data, clientId) : null;
      if (clientId && !account) throw new ChatGptPlanError('Unknown ChatGPT account registration.');
      if (!data.hostId) {
        data.hostId = `urn:uuid:${randomUUID()}`;
        await save(data);
      }
      for (const [key, attempt] of attempts) if (attempt.expires <= now()) attempts.delete(key);
      if (attempts.size >= 16) throw new ChatGptPlanError('Too many pending sign-ins. Wait a few minutes.', 429);
      const state = random();
      const nonce = random();
      const verifier = random();
      attempts.set(state, { nonce, verifier, clientId, expires: now() + ATTEMPT_TTL });
      const url = new URL(`${ISSUER}/api/accounts/authorize`);
      url.search = new URLSearchParams({
        client_id: clientId ?? DYNAMIC_CLIENT, ext_agent_host_id: data.hostId,
        response_type: 'code', redirect_uri: redirectUri, resource: RESOURCE, scope: SCOPES,
        state, nonce, code_challenge_method: 'S256',
        code_challenge: createHash('sha256').update(verifier).digest('base64url'),
        ...(!account ? { agent_name_hint: 'BABOK Analyst' } : {}),
        ...(account?.email ? { login_hint: account.email } : {}),
        ...(account && consent ? { prompt: 'consent' } : {}),
      }).toString();
      return { url: url.href, state };
    }),
    /** @param {URL} url @param {string | undefined} browserState */
    callback: (url, browserState) => exclusive(async () => {
      const state = url.searchParams.get('state');
      const attempt = attempts.get(state);
      if (!state || state !== browserState || !attempt || attempt.expires <= now()) {
        throw new ChatGptPlanError('This ChatGPT sign-in attempt is missing or expired. Start again.');
      }
      attempts.delete(state);
      if (url.searchParams.has('error')) throw new ChatGptPlanError('ChatGPT authorization was not granted.', 403);
      const code = url.searchParams.get('code');
      const issued = url.searchParams.get('client_id');
      const clientId = attempt.clientId ?? issued;
      if (!code || !clientId || !/^[a-zA-Z0-9_-]{1,256}$/.test(clientId) || clientId === DYNAMIC_CLIENT
        || (issued !== null && issued !== clientId)) throw new ChatGptPlanError('OpenAI did not return the expected OAuth registration.');
      const response = await oauthPost('token', { grant_type: 'authorization_code', client_id: clientId, code,
        code_verifier: attempt.verifier, redirect_uri: redirectUri, resource: RESOURCE });
      if (!response.ok) throw new ChatGptPlanError(`OpenAI could not exchange the authorization code (HTTP ${response.status}). Start sign-in again.`, 502);
      const tokenData = await json(response);
      const keys = await request(`${ISSUER}/.well-known/jwks.json`);
      if (!keys.ok) throw new ChatGptPlanError('Could not verify the OpenAI signing key.', 502);
      const identity = await validateIdentity(tokenData.id_token, await json(keys), { clientId, nonce: attempt.nonce, now: now() });
      const data = await load();
      const previous = accountFor(data, clientId);
      if ((attempt.clientId && !previous) || (previous && previous.subject !== identity.subject)) {
        throw new ChatGptPlanError('The verified identity does not match the saved ChatGPT registration.', 401);
      }
      const account = { clientId, ...identity, ...credentials(tokenData, now()), idToken: tokenData.id_token };
      data.accounts = [...data.accounts.filter((entry) => entry.clientId !== clientId), account];
      if (data.active !== clientId) {
        data.planEnabled ??= Boolean(data.model);
        data.model = null;
      }
      data.active = clientId;
      await save(data);
    }),
    /** @param {string} clientId */
    models: (clientId) => exclusive(async () => {
      const data = await load();
      assertActive(data, clientId);
      return models(data);
    }),
    /** @param {string | null} model @param {string | null} clientId */
    selectModel: (model, clientId) => exclusive(async () => {
      const data = await load();
      assertActive(data, clientId);
      if (model !== null && !(await models(data)).some((entry) => entry.slug === model)) {
        throw new ChatGptPlanError('That model is not available in the active ChatGPT account catalog.');
      }
      data.planEnabled = model !== null;
      data.model = model;
      await save(data);
    }),
    /** @param {string} clientId */
    signOut: (clientId) => exclusive(async () => {
      const data = await load();
      assertActive(data, clientId);
      const account = accountFor(data);
      attempts.clear();
      if (!account) return true;
      let revoked = !account.accessToken && !account.refreshToken;
      if (account.refreshToken) {
        for (let i = 0; i < 2; i++) {
          if (i) await new Promise((resolve) => setTimeout(resolve, 300));
          const response = await oauthPost('revoke', { token: account.refreshToken, token_type_hint: 'refresh_token',
            client_id: account.clientId }).catch(() => null);
          revoked = response?.status === 200;
          if (revoked || (response && response.status < 500)) break;
        }
      }
      clearCredentials(account);
      data.active = null;
      data.model = null;
      data.planEnabled = false;
      await save(data);
      return revoked;
    }),
    /** @param {string} [provider] */
    stageRunner: async (provider) => {
      if (provider) return undefined;
      const selected = await exclusive(load, false);
      if (!(selected.planEnabled ?? selected.model)) return undefined;
      if (!selected.model) throw new ChatGptPlanError('Choose a model for the active ChatGPT account in AI settings.', 409);
      /** @param {string} systemPrompt @param {string} userPrompt */
      return async (systemPrompt, userPrompt) => {
        const response = await exclusive(async () => {
          const data = await load();
          if (data.active !== selected.active || data.model !== selected.model) {
            throw new ChatGptPlanError('The ChatGPT plan selection changed. Retry from the stage page.', 409);
          }
          const token = await access(data);
          return request(`${RESOURCE}/responses`, {
            method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ model: data.model, instructions: systemPrompt,
              input: [{ role: 'user', content: userPrompt }], store: false, stream: true }),
          }, 10 * 60_000);
        });
        return { text: await completedText(response), provider: `ChatGPT plan · ${selected.model}`,
          providerId: 'chatgpt-plan', model: selected.model };
      };
    },
  };
}

export function localChatGptPlan() {
  const origin = process.env.BABOK_CHATGPT_PLAN_ORIGIN;
  if (!origin || !/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/.test(origin)) return null;
  try { if (new URL(origin).origin !== origin) return null; } catch { return null; }
  // Route bundles and dev reloads share pending OAuth attempts and the refresh queue in one Node process.
  const key = Symbol.for('babok.chatgpt-plan');
  const registry = /** @type {Record<symbol, ReturnType<typeof createChatGptPlan> | undefined>} */ (globalThis);
  return registry[key] ??= createChatGptPlan({ origin, dir: path.join(homedir(), '.babok-chatgpt') });
}
