import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { buildSnapshot, startServer } from '../server.mjs';

const fixtureKey = (id) => 'oc_sk_' + id + '_test_fixture';
const authorization = (id) => 'Bearer ' + fixtureKey(id);

test('Go quota applies a confirmed inactive month only to that subscription and only for a 403', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-31T15:59:59Z') });
  const subscriptions = [
    { id: 'first', provider: 'route-a', keyRef: 'first', confirmedInactiveMonth: '2026-12' },
    { id: 'second', provider: 'route-b', keyRef: 'second' }
  ];
  const store = {
    load: async () => ({ providers: {
      codex: { enabled: false }, opencodeGo: { subscriptions }, deepseekPlatform: { enabled: false }, relays: []
    } }),
    getSecret: async (ref) => fixtureKey(ref)
  };
  let firstStatus = 200;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const status = options.headers.Authorization === authorization('first') ? firstStatus : 403;
    return Response.json({ monthly: { percent: 34 } }, { status });
  });
  async function quota(force = true) {
    const { providers } = await buildSnapshot(store, { force });
    return Object.fromEntries(providers.filter((p) => p.subscription).map((p) => [p.subscription, p]));
  }

  const active = await quota();
  assert.equal(active.first.status, 'ok');
  assert.equal(active.first.windows[0].usedPercent, 34);
  assert.equal(active.second.status, 'error');
  firstStatus = 403;
  const inactive = await quota();
  assert.equal(inactive.first.status, 'unsubscribed');
  assert.deepEqual(inactive.first.windows, []);
  assert.equal(inactive.second.status, 'error');
  firstStatus = 401;
  assert.equal((await quota()).first.status, 'error');
  firstStatus = 403;
  assert.equal((await quota()).first.status, 'unsubscribed');

  // One second later is already January in UTC+8, within the snapshot TTL.
  t.mock.timers.tick(1000);
  assert.equal((await quota(false)).first.status, 'error');
});

test('Go model-usage endpoint serves separate workspace totals and model details without a quota snapshot', async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'quota-go-sync-'));
  const loopbackFetch = globalThis.fetch;
  const upstreamCalls = [];
  t.mock.method(os, 'homedir', () => dataDir);
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const target = new URL(url);
    if (target.hostname === '127.0.0.1') return loopbackFetch(url, options);
    assert.equal(target.href, 'https://opencode.ai/console/api/v2/usage/export?range=90d');
    const bearer = options.headers.Authorization;
    upstreamCalls.push(bearer);
    const tokens = { [authorization('second')]: 10, [authorization('first')]: 40 }[bearer];
    assert.ok(tokens);
    const model = tokens === 10 ? 'deepseek-v4.1-flash' : 'glm-5.3';
    return new Response([
      'day,provider,model,cost_usd,user_id,input_tokens,output_tokens,cache_read_tokens,cache_write_5m_tokens,cache_write_1h_tokens',
      `2026-01-01,opencode-go,${model},1,fixture-member,${tokens},1,2,3,4`
    ].join('\n'), { headers: { 'Content-Type': 'text/csv' } });
  });
  const app = await startServer({ dataDir, env: { PORT: '0', QUOTA_BOARD_DISABLE_ARCHIVER: '1' } });
  t.after(async () => {
    await app.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  for (const [id, provider] of [['second', 'route-b'], ['first', 'route-a']]) {
    const response = await fetch(`${app.url}/api/opencode-go/subscriptions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id, provider, name: id, key: fixtureKey(id) })
    });
    assert.equal(response.status, 201);
  }

  const putMonth = (confirmedInactiveMonth) => fetch(`${app.url}/api/opencode-go/subscriptions/first`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ confirmedInactiveMonth })
  });
  const savedMonths = async () => (await app.store.load()).providers.opencodeGo.subscriptions.map(
    ({ confirmedInactiveMonth }) => confirmedInactiveMonth
  );
  assert.equal((await putMonth('2026-12')).status, 200);
  assert.equal((await putMonth('2026-13')).status, 400);
  assert.deepEqual(await savedMonths(), [undefined, '2026-12']);

  const response = await fetch(`${app.url}/api/opencode-go/model-usage`);
  assert.equal(response.status, 200);
  const report = await response.json();
  assert.deepEqual(report.subscriptions.map(({ id, provider, officialTokens, officialEstimate }) => ({
    id, provider, tokens: officialTokens.totalTokens, detail: officialTokens.detail, estimateStatus: officialEstimate.status
  })), [
    {
      id: 'second', provider: 'route-b', tokens: 20, estimateStatus: 'pending',
      detail: { from: '2026-01-01', through: '2026-01-01', totalTokens: 20, missingTokens: 0,
        models: [{ model: 'deepseek-v4.1-flash', input: 10, output: 1, cache: 9, total: 20 }] }
    },
    {
      id: 'first', provider: 'route-a', tokens: 50, estimateStatus: 'pending',
      detail: { from: '2026-01-01', through: '2026-01-01', totalTokens: 50, missingTokens: 0,
        models: [{ model: 'glm-5.3', input: 40, output: 1, cache: 9, total: 50 }] }
    }
  ]);
  assert.deepEqual(upstreamCalls.sort(), [authorization('first'), authorization('second')]);
  assert.doesNotMatch(JSON.stringify(report), /oc_sk_|fixture-member|cost_usd|cache_write_5m_tokens/);
  assert.equal((await putMonth(null)).status, 200);
  assert.deepEqual(await savedMonths(), [undefined, undefined]);
});
