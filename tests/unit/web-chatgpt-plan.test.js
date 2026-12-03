import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const issuer = 'https://auth.openai.com';
const resource = 'https://api.openai.com/v1';
const origin = 'http://127.0.0.1:3000';
const client = 'oaiapp_fixture';
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });

function jwt(claims) {
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const body = `${encode({ alg: 'RS256', kid: 'fixture' })}.${encode(claims)}`;
  return `${body}.${sign('RSA-SHA256', Buffer.from(body), privateKey).toString('base64url')}`;
}

async function fixture(t, options = {}) {
  const { createChatGptPlan } = await import('../../web/lib/chatgpt-plan.mjs');
  const dir = await mkdtemp(path.join(os.tmpdir(), 'babok-plan-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let nonce;
  const requests = [];
  let now = Date.now();
  const fetcher = async (url, init) => {
    requests.push({ url, init });
    if (url === `${issuer}/.well-known/jwks.json`) {
      return Response.json({ keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'fixture' }] });
    }
    if (url === `${issuer}/api/accounts/oauth/token`) {
      if (init.body.get('grant_type') === 'refresh_token' && options.omitRefreshFields) {
        return Response.json({ token_type: 'Bearer', expires_in: 3600, access_token: 'renewed-access' });
      }
      return Response.json({ token_type: 'Bearer', expires_in: 3600,
        access_token: init.body.get('grant_type') === 'refresh_token' ? 'renewed-access' : 'fixture-access',
        refresh_token: 'fixture-refresh',
        scope: options.scope ?? 'openid offline_access resource.invoke chatgpt.tokens.use.direct',
        id_token: jwt({ iss: issuer, aud: options.audience ?? init.body.get('client_id'), sub: 'example-subject',
          email: 'example@example.test', exp: Math.floor(now / 1000) + 3600, nonce }),
      });
    }
    if (url === `${resource}/models`) return Response.json({ models: [
      { slug: 'available-model', display_name: 'Available model', visibility: 'list' },
      { slug: 'hidden-model', display_name: 'Hidden', visibility: 'hide' },
    ] });
    if (url === `${resource}/responses`) return options.response?.(init) ?? new Response([
      'data: {"type":"response.output_text.delta","delta":"Draft"}',
      'data: {"type":"response.completed"}',
    ].join('\r\n\r\n') + '\r\n\r\n');
    if (url === `${issuer}/api/accounts/oauth/revoke`) return options.revoke?.() ?? new Response();
    throw new Error('Unexpected request');
  };
  const create = () => createChatGptPlan({ origin, dir, fetcher, now: () => now });
  const plan = create();
  async function begin(account, issued = client) {
    const { url, state } = await plan.begin(account);
    const params = new URL(url).searchParams;
    nonce = params.get('nonce');
    const callback = new URL(params.get('redirect_uri'));
    for (const [k, v] of Object.entries({ code: 'fixture-code', state, client_id: issued })) callback.searchParams.set(k, v);
    return { params, callback, state };
  }
  async function connect(account, issued) {
    const { callback, state } = await begin(account, issued);
    await plan.callback(callback, state);
  }
  return { plan, create, begin, connect, requests, dir, advance: (ms) => { now += ms; } };
}

test('exchanges the issued client with PKCE and persists only a validated account', async (t) => {
  const { plan, create, begin, requests } = await fixture(t);
  const { params, callback, state } = await begin();
  assert.equal(params.get('client_id'), 'dynamic_agent_client');
  assert.equal(params.get('resource'), resource);
  assert.equal(params.get('redirect_uri'), `${origin}/api/settings/ai/chatgpt/callback`);
  await assert.rejects(plan.callback(callback, 'wrong-browser'), /sign-in attempt/i);
  assert.equal(requests.length, 0);
  await plan.callback(callback, state);
  const form = requests[0].init.body;
  assert.equal(form.get('client_id'), client);
  assert.equal(form.get('redirect_uri'), params.get('redirect_uri'));
  assert.equal(params.get('code_challenge'), createHash('sha256').update(form.get('code_verifier')).digest('base64url'));
  const status = await create().status();
  assert.equal(status.accounts[0].email, 'example@example.test');
  assert.equal(status.accounts[0].plan, true);
  assert.equal(status.model, null);
  assert.doesNotMatch(JSON.stringify(status), /fixture-(access|refresh)|idToken/);
  await assert.rejects(plan.callback(callback, state), /sign-in attempt/i);
  const returning = await begin(client);
  assert.equal(returning.params.get('client_id'), client);
  assert.equal(returning.params.get('ext_agent_host_id'), params.get('ext_agent_host_id'));
});

test('does not activate an ID token issued for another OAuth client', async (t) => {
  const { plan, connect } = await fixture(t, { audience: 'another-client' });
  await assert.rejects(connect(), /identity/i);
  assert.deepEqual((await plan.status()).accounts, []);
});

test('only an explicitly selected catalog model routes an interview to the Responses wire contract', async (t) => {
  const seen = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    seen.push({ path: req.url, method: req.method, auth: req.headers.authorization, body: JSON.parse(body) });
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('data: {"type":"response.output_text.delta","delta":"Draft"}\r\n');
    res.end('\r\ndata: {"type":"response.completed"}\r\n\r\n');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const { plan, connect } = await fixture(t, {
    response: (init) => fetch(`http://127.0.0.1:${server.address().port}/v1/responses`, init),
  });
  await connect();
  assert.equal(await plan.stageRunner(), undefined);
  assert.deepEqual(await plan.models(client), [{ slug: 'available-model', name: 'Available model' }]);
  await assert.rejects(plan.selectModel('hidden-model', client), /available/i);
  await plan.selectModel('available-model', client);
  assert.equal(await plan.stageRunner('openai'), undefined);
  const run = await plan.stageRunner();
  assert.equal((await run('Stage policy', 'Interview evidence')).text, 'Draft');
  assert.deepEqual(seen, [{ path: '/v1/responses', method: 'POST', auth: 'Bearer fixture-access', body: {
    model: 'available-model', instructions: 'Stage policy', input: [{ role: 'user', content: 'Interview evidence' }],
    store: false, stream: true,
  } }]);
});

test('does not list or select plan models without the usage grant', async (t) => {
  const { plan, connect, requests } = await fixture(t, { scope: 'openid offline_access resource.invoke' });
  await connect();
  assert.equal((await plan.status()).accounts[0].plan, false);
  await assert.rejects(plan.selectModel('available-model', client), /permission/i);
  assert.ok(requests.every(({ url }) => !url.startsWith(resource)));
});

test('refreshes only once for concurrent requests, and revokes before clearing the session', async (t) => {
  const { plan, connect, advance, requests } = await fixture(t);
  await connect();
  await plan.selectModel('available-model', client);
  advance(3_600_000);
  await Promise.all([plan.models(client), plan.models(client)]);
  assert.equal(requests.filter(({ init }) => init.body instanceof URLSearchParams && init.body.get('grant_type') === 'refresh_token').length, 1);
  assert.equal(requests.at(-1).init.headers.Authorization, 'Bearer renewed-access');
  assert.equal(await plan.signOut(client), true);
  assert.equal(requests.at(-1).init.body.get('token_type_hint'), 'refresh_token');
  assert.equal((await plan.status()).accounts[0].connected, false);
  assert.equal(await plan.stageRunner(), undefined);
});

test('rejects partial output and never retries on a subscription error', async (t) => {
  const { plan, connect, requests } = await fixture(t, { response: () => new Response(
    'data: {"type":"response.output_text.delta","delta":"Partial"}\n\n'
    + 'data: {"type":"response.failed","response":{"error":{"code":"subscription_sharing_usage_limit_exceeded"}}}\n\n',
  ) });
  await connect();
  await plan.selectModel('available-model', client);
  const run = await plan.stageRunner();
  await assert.rejects(run('policy', 'evidence'), { status: 429, message: /usage limit/i });
  assert.equal(requests.filter(({ url }) => url.endsWith('/responses')).length, 1);
});

test('switching ChatGPT registrations never silently switches a plan route to API keys', async (t) => {
  const { plan, connect } = await fixture(t, { scope: 'openid offline_access resource.invoke chatgpt.tokens.use.direct' });
  await connect();
  await plan.selectModel('available-model', client);
  await connect(undefined, 'oaiapp_second_workspace');
  assert.equal((await plan.status()).active, 'oaiapp_second_workspace');
  await assert.rejects(plan.stageRunner(), /choose.*model/i);
  await plan.selectModel(null, 'oaiapp_second_workspace');
  assert.equal(await plan.stageRunner(), undefined);
});

test('rejects stale account settings before making a provider request', async (t) => {
  const { plan, connect, requests } = await fixture(t);
  await connect();
  await connect(undefined, 'oaiapp_second_workspace');
  const count = requests.length;
  await assert.rejects(plan.models(client), { status: 409 });
  await assert.rejects(plan.selectModel('available-model', client), { status: 409 });
  await assert.rejects(plan.signOut(client), { status: 409 });
  assert.equal(requests.length, count);
  assert.equal((await plan.status()).active, 'oaiapp_second_workspace');
});

test('another store instance cannot mutate while revocation is in flight', async (t) => {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const { plan, create, connect } = await fixture(t, { revoke: async () => {
    entered.resolve();
    await release.promise;
    return new Response();
  } });
  await connect();
  const pending = plan.signOut(client);
  try {
    await entered.promise;
    await assert.rejects(create().selectModel('available-model', client), { status: 409 });
  } finally {
    release.resolve();
    await pending;
  }
  assert.equal((await create().status()).active, null);
});

test('retains the grant and refresh token when renewal omits both fields', async (t) => {
  const { plan, connect, advance, requests } = await fixture(t, { omitRefreshFields: true });
  await connect();
  for (let i = 0; i < 2; i++) {
    advance(3_600_000);
    assert.equal((await plan.models(client))[0].slug, 'available-model');
  }
  const refreshes = requests.filter(({ init }) => init.body instanceof URLSearchParams && init.body.get('grant_type') === 'refresh_token');
  assert.equal(refreshes.length, 2);
  assert.ok(refreshes.every(({ init }) => init.body.get('refresh_token') === 'fixture-refresh'));
});

test('Windows persists a protected session, not plaintext credentials', { skip: process.platform !== 'win32' }, async (t) => {
  const { connect, create, dir } = await fixture(t);
  await connect();
  const disk = await readFile(path.join(dir, 'session.dpapi'), 'utf8');
  assert.doesNotMatch(disk, /fixture-access|fixture-refresh|example@example.test/);
  assert.equal((await create().status()).active, client);
  await assert.rejects(readFile(path.join(dir, 'session.json')), { code: 'ENOENT' });
});

test('Windows refuses legacy plaintext rather than reading or overwriting it', { skip: process.platform !== 'win32' }, async (t) => {
  const { plan, dir } = await fixture(t);
  const legacy = path.join(dir, 'session.json');
  await writeFile(legacy, '{"accounts":[]}');
  await assert.rejects(plan.status(), /legacy|plaintext/i);
  assert.equal(await readFile(legacy, 'utf8'), '{"accounts":[]}');
});
