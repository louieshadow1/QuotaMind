import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  recordGeminiWebUsage,
  collectGeminiWebUsage,
  fetchGeminiWebQuota,
  buildGeminiWebUserscript,
  normalizeGeminiWebAccounts,
  resolveGeminiWebAccountId
} from '../lib/gemini-web.mjs';
import {
  readGeminiOfficial,
  readAllGeminiOfficial,
  saveGeminiOfficial
} from '../lib/gemini-official.mjs';
import { fetchGeminiOfficialViaCdp } from '../lib/gemini-cdp.mjs';
import { startServer } from '../server.mjs';

test('Gemini 网页端: 本地计数、幂等去重、套餐参考限额与重置', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qb-gw-unit-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const now = Date.parse('2026-12-22T08:00:00Z'); // UTC+8 -> 2026-12-22

  const r1 = await recordGeminiWebUsage(dir, {
    prompts: 3,
    deepResearch: 1,
    images: 2,
    tokens: 12000,
    source: 'userscript',
    eventId: 'evt-1',
    now
  });
  assert.equal(r1.duplicate, false);
  assert.deepEqual(r1.day, { prompts: 3, deepResearch: 1, images: 2, tokens: 12000 });

  // 相同 eventId 幂等去重，不重复计数
  const dup = await recordGeminiWebUsage(dir, {
    prompts: 3,
    tokens: 12000,
    source: 'userscript',
    eventId: 'evt-1',
    now
  });
  assert.equal(dup.duplicate, true);
  assert.deepEqual(dup.day, { prompts: 3, deepResearch: 1, images: 2, tokens: 12000 });

  const quota = await fetchGeminiWebQuota({ dataDir: dir, plan: 'pro', now });
  assert.equal(quota.kind, 'gemini-web');
  assert.equal(quota.plan, 'pro');
  assert.equal(quota.planMeta.name, 'Google AI Pro');
  assert.equal(quota.windows.length, 3);
  assert.deepEqual(
    quota.windows.map((w) => [w.bucket, w.usedCount, w.limitCount, w.usedPercent]),
    [
      ['prompts', 3, 100, 3],
      ['deepResearch', 1, 20, 5],
      ['images', 2, 100, 2]
    ]
  );

  const usage = await collectGeminiWebUsage(dir);
  assert.equal(usage.tokens.total, 12000);
  assert.equal(usage.requests, 6);
  assert.equal(usage.daily.get('2026-12-22'), 12000);

  // 重置当日计数
  const reset = await recordGeminiWebUsage(dir, { mode: 'reset', now });
  assert.deepEqual(reset.day, { prompts: 0, deepResearch: 0, images: 0, tokens: 0 });
});

test('Gemini 网页端: 油猴脚本包含端口与令牌且仅匹配 gemini.google.com', () => {
  const script = buildGeminiWebUserscript({ port: 8799, syncToken: 'gw_test_token_123456' });
  assert.match(script, /@match\s+https:\/\/gemini\.google\.com\/\*/);
  assert.match(script, /http:\/\/127\.0\.0\.1:8799\/api\/gemini-web\/sync/);
  assert.match(script, /gw_test_token_123456/);
});

test('服务端：Gemini 网页端配置、油猴令牌隔离与安全同步闭环', async (t) => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qb-gw-srv-'));
  t.after(() => fs.rm(dataDir, { recursive: true, force: true }));
  await fs.writeFile(
    path.join(dataDir, 'config.json'),
    JSON.stringify({
      port: 0,
      providers: {
        codex: { enabled: false },
        opencodeGo: { enabled: false },
        deepseekPlatform: { enabled: false },
        antigravity: { enabled: false },
        geminiWeb: { enabled: false, plan: 'pro', limits: null },
        relays: []
      }
    })
  );
  const app = await startServer({ dataDir, env: { PORT: '0', QUOTA_BOARD_DISABLE_ARCHIVER: '1' } });
  t.after(() => app.close());

  // 1. 启用并修改套餐与自定义限额
  const putRes = await fetch(`${app.url}/api/gemini-web`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ enabled: true, plan: 'pro', limits: { prompts: 80 } })
  });
  assert.equal(putRes.status, 200);
  const putBody = await putRes.json();
  assert.equal(putBody.enabled, true);
  assert.equal(putBody.limits.prompts, 80);

  // 2. 获取油猴脚本并提取本机专属同步令牌；同时确认 /api/config 不泄露令牌
  const scriptRes = await fetch(`${app.url}/api/gemini-web/userscript.user.js`);
  assert.equal(scriptRes.status, 200);
  const scriptText = await scriptRes.text();
  const tokenMatch = scriptText.match(/const SYNC_TOKEN = "(gw_[0-9a-f]+)"/);
  assert.ok(tokenMatch, '油猴脚本应内嵌本机同步令牌');
  const syncToken = tokenMatch[1];

  const cfgText = await (await fetch(`${app.url}/api/config`)).text();
  assert.ok(!cfgText.includes(syncToken), '/api/config 绝不能泄露油猴同步令牌');

  // 3. 安全边界：恶意网站即使伪造令牌也 403；gemini.google.com 无令牌也 403
  const evilRes = await fetch(`${app.url}/api/gemini-web/sync`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Origin: 'https://evil.example',
      'X-Gemini-Sync-Token': syncToken
    },
    body: JSON.stringify({ prompts: 1 })
  });
  assert.equal(evilRes.status, 403);

  const noTokRes = await fetch(`${app.url}/api/gemini-web/sync`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Origin: 'https://gemini.google.com'
    },
    body: JSON.stringify({ prompts: 1 })
  });
  assert.equal(noTokRes.status, 403);

  // 4. gemini.google.com 携带合法令牌同步成功，并在 quota / usage / daily 中可见
  const okSync = await fetch(`${app.url}/api/gemini-web/sync`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Origin: 'https://gemini.google.com',
      'X-Gemini-Sync-Token': syncToken
    },
    body: JSON.stringify({ prompts: 2, deepResearch: 1, tokens: 9500, eventId: 'evt-srv-1' })
  });
  assert.equal(okSync.status, 200);

  const quota = await (await fetch(`${app.url}/api/quota?refresh=1`)).json();
  const card = quota.providers.find((p) => p.kind === 'gemini-web');
  assert.ok(card);
  assert.equal(card.windows[0].usedCount, 2);
  assert.equal(card.windows[0].limitCount, 80);

  const usage = await (await fetch(`${app.url}/api/usage?refresh=1`)).json();
  const channel = usage.channels.find((c) => c.id === 'gemini-web');
  assert.ok(channel);
  assert.equal(channel.tokens.total, 9500);

  const daily = await (await fetch(`${app.url}/api/daily?days=7&refresh=1`)).json();
  assert.equal(daily.totals.geminiWebTokens, 9500);
});

test('Gemini 官方快照：多账号隔离与旧版扁平文件兼容', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qb-gw-off-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const now = Date.parse('2026-12-22T08:00:00Z');
  const legacy = {
    source: 'paste',
    observedAt: new Date(now - 60_000).toISOString(),
    validUntil: new Date(now + 29 * 60_000).toISOString(),
    fiveHour: { usedPercent: 15, remainingPercent: 85, resetAt: new Date(now + 3600_000).toISOString() }
  };
  await fs.writeFile(path.join(dir, 'gemini-web-official.json'), JSON.stringify(legacy));
  const readLegacy = await readGeminiOfficial(dir, now, 'default');
  assert.equal(readLegacy.fiveHour.usedPercent, 15);
  assert.equal(await readGeminiOfficial(dir, now, 'gw-second'), null);

  await saveGeminiOfficial(
    dir,
    { observedAt: new Date(now).toISOString(), fiveHour: { usedPercent: 42, resetAt: new Date(now + 3600_000).toISOString() } },
    'userscript',
    now,
    'gw-second'
  );
  const all = await readAllGeminiOfficial(dir, now);
  assert.equal(all.default.fiveHour.usedPercent, 15);
  assert.equal(all['gw-second'].fiveHour.usedPercent, 42);
  const raw = JSON.parse(await fs.readFile(path.join(dir, 'gemini-web-official.json'), 'utf8'));
  assert.equal(raw.fiveHour.usedPercent, 15);
  assert.equal(raw.accounts['gw-second'].fiveHour.usedPercent, 42);
});

test('Gemini 网页端：多账号账本隔离、跨账号汇总与油猴 v2.1 authIndex', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qb-gw-multi-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const now = Date.parse('2026-12-22T08:00:00Z');
  const cfg = {
    plan: 'pro',
    accounts: [{ id: 'gw-alt', name: '副账号', authIndex: 1, plan: 'ultra' }]
  };
  const normalized = normalizeGeminiWebAccounts(cfg);
  assert.equal(normalized.length, 2);
  assert.equal(resolveGeminiWebAccountId(cfg, { authIndex: 1 }), 'gw-alt');
  assert.equal(resolveGeminiWebAccountId(cfg, { authIndex: 0 }), 'default');
  assert.equal(resolveGeminiWebAccountId(cfg, { accountId: 'gw-alt' }), 'gw-alt');

  await recordGeminiWebUsage(dir, { accountId: 'default', prompts: 2, tokens: 3000, now });
  await recordGeminiWebUsage(dir, { accountId: 'gw-alt', prompts: 5, tokens: 7000, now });
  const usage = await collectGeminiWebUsage(dir, cfg);
  assert.equal(usage.tokens.total, 10000);
  assert.equal(usage.prompts, 7);
  assert.equal(usage.daily.get('2026-12-22'), 10000);
  assert.equal(usage.accounts.length, 2);
  assert.equal(usage.accounts[0].tokens.total, 3000);
  assert.equal(usage.accounts[1].tokens.total, 7000);

  const quota = await fetchGeminiWebQuota({ dataDir: dir, ...cfg, now });
  assert.equal(quota.today.prompts, 2);
  assert.equal(quota.accounts.length, 2);
  assert.equal(quota.accounts[1].id, 'gw-alt');
  assert.equal(quota.accounts[1].plan, 'ultra');
  assert.equal(quota.accounts[1].today.prompts, 5);

  const script = buildGeminiWebUserscript({ port: 8799, syncToken: 'gw_test_v21_123456' });
  assert.match(script, /@version\s+2\.1\.0/);
  assert.match(script, /getAuthIndex/);
  assert.match(script, /postSync\(\{\s*official,\s*authIndex\s*\}/);
  assert.match(script, /authIndex/);
  assert.ok(!script.includes('if (/^\\/u\\/(?!0\\/)'));
});

test('服务端：Gemini 网页端多账号 CRUD、冲突校验与按 authIndex/accountId 同步', async (t) => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qb-gw-multi-srv-'));
  t.after(() => fs.rm(dataDir, { recursive: true, force: true }));
  await fs.writeFile(
    path.join(dataDir, 'config.json'),
    JSON.stringify({
      port: 0,
      providers: {
        codex: { enabled: false },
        opencodeGo: { enabled: false },
        deepseekPlatform: { enabled: false },
        antigravity: { enabled: false },
        geminiWeb: { enabled: true, plan: 'pro', limits: null, accounts: [] },
        relays: []
      }
    })
  );
  const app = await startServer({ dataDir, env: { PORT: '0', QUOTA_BOARD_DISABLE_ARCHIVER: '1' } });
  t.after(() => app.close());

  const createRes = await fetch(`${app.url}/api/gemini-web/accounts`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: '副号 1', authIndex: 1, plan: 'ultra' })
  });
  assert.equal(createRes.status, 201);
  const created = await createRes.json();

  const dupIdx = await fetch(`${app.url}/api/gemini-web/accounts`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: '冲突号', authIndex: 1 })
  });
  assert.equal(dupIdx.status, 409);

  const delDef = await fetch(`${app.url}/api/gemini-web/accounts/default`, { method: 'DELETE' });
  assert.equal(delDef.status, 400);

  const syncDef = await fetch(`${app.url}/api/gemini-web/sync`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ prompts: 1, tokens: 2000, authIndex: 0 })
  });
  assert.equal(syncDef.status, 200);

  const syncAlt = await fetch(`${app.url}/api/gemini-web/sync`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ prompts: 3, tokens: 5000, authIndex: 1 })
  });
  assert.equal(syncAlt.status, 200);
  const altBody = await syncAlt.json();
  assert.equal(altBody.accountId, created.id);

  const quota = await (await fetch(`${app.url}/api/quota?refresh=1`)).json();
  const card = quota.providers.find((p) => p.kind === 'gemini-web');
  assert.equal(card.accounts.length, 2);
  assert.equal(card.accounts[0].today.tokens, 2000);
  assert.equal(card.accounts[1].today.tokens, 5000);

  const daily = await (await fetch(`${app.url}/api/daily?days=7&refresh=1`)).json();
  assert.equal(daily.totals.geminiWebTokens, 7000);

  const delAlt = await fetch(`${app.url}/api/gemini-web/accounts/${created.id}`, { method: 'DELETE' });
  assert.equal(delAlt.status, 200);
  for (const endpoint of ['sync', 'sync-cdp']) {
    for (const target of [{ accountId: created.id }, { authIndex: 1 }, { accountId: 'default', authIndex: 2 }]) {
      const response = await fetch(`${app.url}/api/gemini-web/${endpoint}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...target, prompts: 1 })
      });
      assert.equal(response.status, 400);
    }
  }
  const disable = await fetch(`${app.url}/api/gemini-web`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled: false })
  });
  assert.equal(disable.status, 200);
  const disabled = await fetch(`${app.url}/api/gemini-web/sync`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ prompts: 1 })
  });
  assert.equal(disabled.status, 409);
});

test('Gemini concurrent tabs preserve both accounts and deduplicate within each account', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qb-gw-tabs-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const rows = ['default', 'extra'].flatMap(accountId =>
    ['first', 'second', 'first'].map(eventId => ({ accountId, eventId, tokens: 30, prompts: 1 })));
  const results = await Promise.all(rows.map(row => recordGeminiWebUsage(dir, row)));
  assert.equal(results.filter(r => r.duplicate).length, 2);
  const usage = await collectGeminiWebUsage(dir);
  assert.equal(usage.tokens.total, 120);
  assert.deepEqual(usage.accounts.map(a => a.tokens.total), [60, 60]);
});

test('Gemini CDP degrades gracefully without a WebSocket implementation', async () => {
  const result = await fetchGeminiOfficialViaCdp({ WebSocketImpl: null });
  assert.equal(result.reason, 'cdp_unavailable');
});

function createMockWebSocketClass(onCommand) {
  const instances = [];
  class MockWebSocket {
    constructor(url) {
      this.url = url;
      this.readyState = 0;
      this.sent = [];
      this.closed = false;
      this._listeners = new Map();
      instances.push(this);
      queueMicrotask(() => {
        if (this.closed) return;
        this.readyState = 1;
        this._emit('open', {});
      });
    }
    addEventListener(type, fn) {
      const list = this._listeners.get(type) || [];
      list.push(fn);
      this._listeners.set(type, list);
    }
    removeEventListener(type, fn) {
      const list = this._listeners.get(type) || [];
      this._listeners.set(
        type,
        list.filter((item) => item !== fn)
      );
    }
    _emit(type, event) {
      for (const fn of [...(this._listeners.get(type) || [])]) fn(event);
    }
    send(raw) {
      const msg = JSON.parse(raw);
      this.sent.push(msg);
      queueMicrotask(() => {
        if (this.closed) return;
        const reply = onCommand(msg, this);
        if (reply !== undefined) {
          this._emit('message', { data: JSON.stringify({ id: msg.id, ...reply }) });
        }
      });
    }
    close() {
      if (this.closed) return;
      this.closed = true;
      this.readyState = 3;
      this._emit('close', {});
    }
  }
  return { MockWebSocket, instances };
}

test('Gemini CDP: 成功解析后台标签页、登录跳转、连接失败与非回环拒绝', async () => {
  const fixedNow = Date.parse('2026-12-22T08:00:00Z');
  const okFetch = async (url) => {
    assert.equal(url, 'http://127.0.0.1:9223/json/version');
    return {
      ok: true,
      json: async () => ({ webSocketDebuggerUrl: 'ws://127.0.0.1:9223/devtools/browser/test-id' })
    };
  };

  // 1. 成功路径
  let evalCount = 0;
  const okMock = createMockWebSocketClass((msg) => {
    if (msg.method === 'Target.createTarget') {
      assert.equal(msg.params.background, true);
      assert.equal(msg.params.url, 'https://gemini.google.com/u/1/usage');
      return { result: { targetId: 'tab-ok-1' } };
    }
    if (msg.method === 'Target.attachToTarget') {
      assert.deepEqual(msg.params, { targetId: 'tab-ok-1', flatten: true });
      return { result: { sessionId: 'sess-ok-1' } };
    }
    if (msg.method === 'Runtime.evaluate') {
      evalCount += 1;
      assert.equal(msg.sessionId, 'sess-ok-1');
      assert.equal(msg.params.returnByValue, true);
      return {
        result: {
          result: {
            value: JSON.stringify({
              href: 'https://gemini.google.com/u/1/usage',
              text:
                evalCount === 1
                  ? '加载中...'
                  : '当前用量\n已使用 28%\n将于 2 小时后重置\n每周用量\n已使用 45%\n将于 3 天后重置'
            })
          }
        }
      };
    }
    if (msg.method === 'Target.closeTarget') {
      assert.deepEqual(msg.params, { targetId: 'tab-ok-1' });
      return { result: { success: true } };
    }
    return { result: {} };
  });

  const okResult = await fetchGeminiOfficialViaCdp({
    port: 9223,
    authIndex: 1,
    timeoutMs: 2000,
    pollIntervalMs: 10,
    fetchImpl: okFetch,
    WebSocketImpl: okMock.MockWebSocket,
    now: () => fixedNow
  });
  assert.equal(okResult.ok, true);
  assert.equal(okResult.official.fiveHour.usedPercent, 28);
  assert.equal(okResult.official.weekly.usedPercent, 45);
  assert.equal(okMock.instances.length, 1);
  assert.equal(okMock.instances[0].closed, true);
  assert.ok(okMock.instances[0].sent.some((m) => m.method === 'Target.closeTarget' && m.params.targetId === 'tab-ok-1'));

  const wrongUser = createMockWebSocketClass((msg) => {
    if (msg.method === 'Target.createTarget') return { result: { targetId: 'different-user' } };
    if (msg.method === 'Target.attachToTarget') return { result: { sessionId: 'test' } };
    if (msg.method === 'Runtime.evaluate') {
      const page = { href: 'https://gemini.google.com/u/2/usage', text: '当前用量 已使用 28%' };
      return { result: { result: { value: JSON.stringify(page) } } };
    }
    return { result: {} };
  });
  const mismatch = await fetchGeminiOfficialViaCdp({
    authIndex: 1, fetchImpl: okFetch, WebSocketImpl: wrongUser.MockWebSocket
  });
  assert.equal(mismatch.reason, 'account_mismatch');
  assert.ok(wrongUser.instances[0].closed);

  // 2. 登录跳转路径（仍关闭后台标签页）
  const loginMock = createMockWebSocketClass((msg) => {
    if (msg.method === 'Target.createTarget') return { result: { targetId: 'tab-login-1' } };
    if (msg.method === 'Target.attachToTarget') return { result: { sessionId: 'sess-login-1' } };
    if (msg.method === 'Runtime.evaluate') {
      return {
        result: {
          result: {
            value: JSON.stringify({ href: 'https://accounts.google.com/v3/signin/identifier', text: 'Sign in' })
          }
        }
      };
    }
    if (msg.method === 'Target.closeTarget') return { result: { success: true } };
    return { result: {} };
  });

  const loginResult = await fetchGeminiOfficialViaCdp({
    port: 9223,
    authIndex: 0,
    timeoutMs: 2000,
    pollIntervalMs: 10,
    fetchImpl: okFetch,
    WebSocketImpl: loginMock.MockWebSocket,
    now: () => fixedNow
  });
  assert.equal(loginResult.ok, false);
  assert.equal(loginResult.reason, 'login_required');
  assert.equal(loginMock.instances[0].closed, true);
  assert.ok(
    loginMock.instances[0].sent.some((m) => m.method === 'Target.closeTarget' && m.params.targetId === 'tab-login-1')
  );

  // 3. CDP 不可用
  const unavailableResult = await fetchGeminiOfficialViaCdp({
    port: 9223,
    authIndex: 0,
    fetchImpl: async () => {
      throw new Error('ECONNREFUSED');
    },
    WebSocketImpl: okMock.MockWebSocket
  });
  assert.equal(unavailableResult.ok, false);
  assert.equal(unavailableResult.reason, 'cdp_unavailable');

  // 4. 非回环 webSocketDebuggerUrl 拒绝
  let wsConstructed = false;
  class ForbiddenWs {
    constructor() {
      wsConstructed = true;
    }
  }
  const nonLoopbackResult = await fetchGeminiOfficialViaCdp({
    port: 9223,
    authIndex: 0,
    fetchImpl: async () => ({
      ok: true,
      json: async () => ({ webSocketDebuggerUrl: 'ws://example.com:9223/devtools/browser/bad' })
    }),
    WebSocketImpl: ForbiddenWs
  });
  assert.equal(nonLoopbackResult.ok, false);
  assert.equal(nonLoopbackResult.reason, 'cdp_unavailable');
  assert.equal(wsConstructed, false);
});

test('服务端：POST /api/gemini-web/sync-cdp 持久化 cdp 来源并返回结构化不可用状态', async (t) => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qb-gw-cdp-srv-'));
  t.after(() => fs.rm(dataDir, { recursive: true, force: true }));
  await fs.writeFile(
    path.join(dataDir, 'config.json'),
    JSON.stringify({
      port: 0,
      providers: {
        codex: { enabled: false },
        opencodeGo: { enabled: false },
        deepseekPlatform: { enabled: false },
        antigravity: { enabled: false },
        geminiWeb: { enabled: true, plan: 'pro', limits: null, accounts: [] },
        relays: []
      }
    })
  );

  let mode = 'unavailable';
  const app = await startServer({
    dataDir,
    env: { PORT: '0', QUOTA_BOARD_DISABLE_ARCHIVER: '1' },
    fetchGeminiOfficialViaCdpImpl: async () => {
      if (mode === 'unavailable') {
        return { ok: false, reason: 'cdp_unavailable', error: '无法连接本机 Edge 调试端口' };
      }
      const now = Date.now();
      return {
        ok: true,
        official: {
          observedAt: new Date(now).toISOString(),
          fiveHour: { usedPercent: 31, resetAt: new Date(now + 3600_000).toISOString() },
          weekly: { usedPercent: 54, resetAt: new Date(now + 2 * 86400_000).toISOString() }
        }
      };
    }
  });
  t.after(() => app.close());

  const failRes = await fetch(`${app.url}/api/gemini-web/sync-cdp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ accountId: 'default', authIndex: 0 })
  });
  assert.equal(failRes.status, 200);
  const failBody = await failRes.json();
  assert.equal(failBody.ok, false);
  assert.equal(failBody.reason, 'cdp_unavailable');

  mode = 'ok';
  const okRes = await fetch(`${app.url}/api/gemini-web/sync-cdp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ accountId: 'default', authIndex: 0 })
  });
  assert.equal(okRes.status, 200);
  const okBody = await okRes.json();
  assert.equal(okBody.ok, true);
  assert.equal(okBody.updated, true);
  assert.equal(okBody.official.source, 'cdp');

  const quota = await (await fetch(`${app.url}/api/quota?refresh=1`)).json();
  const card = quota.providers.find((p) => p.kind === 'gemini-web');
  assert.ok(card?.official);
  assert.equal(card.official.source, 'cdp');
  assert.equal(card.official.fiveHour.usedPercent, 31);
  assert.equal(card.official.weekly.usedPercent, 54);
});

test('服务端：后台 auto-CDP 仅在缺失/过期时异步触发，新鲜快照不重刷，失败进入冷却', async (t) => {
  // 场景 1 & 2：缺失快照触发一次后台 auto-CDP 并保存为 cdp；随后新鲜快照不再触发。
  const dataDirOk = await fs.mkdtemp(path.join(os.tmpdir(), 'qb-gw-autocdp-ok-'));
  t.after(() => fs.rm(dataDirOk, { recursive: true, force: true }));
  await fs.writeFile(
    path.join(dataDirOk, 'config.json'),
    JSON.stringify({
      port: 0,
      providers: {
        codex: { enabled: false },
        opencodeGo: { enabled: false },
        deepseekPlatform: { enabled: false },
        antigravity: { enabled: false },
        geminiWeb: { enabled: true, plan: 'pro', limits: null, accounts: [] },
        relays: []
      }
    })
  );

  let okCalls = 0;
  let resolveOkDone;
  const okDone = new Promise((resolve) => {
    resolveOkDone = resolve;
  });
  let releaseCdp;
  const cdpGate = new Promise((resolve) => {
    releaseCdp = resolve;
  });

  const appOk = await startServer({
    dataDir: dataDirOk,
    env: { PORT: '0', QUOTA_BOARD_DISABLE_ARCHIVER: '1' },
    enableAutoCdp: true,
    fetchGeminiOfficialViaCdpImpl: async ({ port, authIndex }) => {
      okCalls += 1;
      assert.equal(port, 9223);
      assert.equal(authIndex, 0);
      await cdpGate;
      const now = Date.now();
      resolveOkDone();
      return {
        ok: true,
        official: {
          observedAt: new Date(now).toISOString(),
          fiveHour: { usedPercent: 22, resetAt: new Date(now + 3600_000).toISOString() },
          weekly: { usedPercent: 48, resetAt: new Date(now + 2 * 86400_000).toISOString() }
        }
      };
    }
  });
  t.after(() => appOk.close());

  // 第一次 /api/quota 必须立即返回（不被 cdpGate 阻塞），同时在后台拉起 auto-CDP。
  const firstQuota = await (await fetch(`${appOk.url}/api/quota`)).json();
  const firstCard = firstQuota.providers.find((p) => p.kind === 'gemini-web');
  assert.ok(firstCard);
  assert.equal(firstCard.official, null);
  assert.equal(okCalls, 1);

  releaseCdp();
  await okDone;

  // 等待后台 saveGeminiOfficial + invalidateSnapshot 完成，随后应在 /api/quota 中看到 cdp 快照。
  let savedCard = null;
  for (let i = 0; i < 40; i += 1) {
    const q = await (await fetch(`${appOk.url}/api/quota`)).json();
    const c = q.providers.find((p) => p.kind === 'gemini-web');
    if (c?.official?.source === 'cdp') {
      savedCard = c;
      break;
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.ok(savedCard?.official, '后台 auto-CDP 成功后应出现在后续 /api/quota 中');
  assert.equal(savedCard.official.source, 'cdp');
  assert.equal(savedCard.official.fiveHour.usedPercent, 22);
  assert.equal(savedCard.official.weekly.usedPercent, 48);

  // 2. 快照尚新鲜（< 10 分钟），即使带 ?refresh=1 也不应再次触发 auto-CDP。
  const freshQuota = await (await fetch(`${appOk.url}/api/quota?refresh=1`)).json();
  const freshCard = freshQuota.providers.find((p) => p.kind === 'gemini-web');
  assert.equal(freshCard.official?.source, 'cdp');
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(okCalls, 1);

  // 场景 3：失败（cdp_unavailable）进入 10 分钟冷却，后续 /api/quota?refresh=1 不刷屏。
  const dataDirFail = await fs.mkdtemp(path.join(os.tmpdir(), 'qb-gw-autocdp-fail-'));
  t.after(() => fs.rm(dataDirFail, { recursive: true, force: true }));
  await fs.writeFile(
    path.join(dataDirFail, 'config.json'),
    JSON.stringify({
      port: 0,
      providers: {
        codex: { enabled: false },
        opencodeGo: { enabled: false },
        deepseekPlatform: { enabled: false },
        antigravity: { enabled: false },
        geminiWeb: { enabled: true, plan: 'pro', limits: null, accounts: [] },
        relays: []
      }
    })
  );

  let failCalls = 0;
  let resolveFailDone;
  const failDone = new Promise((resolve) => {
    resolveFailDone = resolve;
  });

  const appFail = await startServer({
    dataDir: dataDirFail,
    env: { PORT: '0', QUOTA_BOARD_DISABLE_ARCHIVER: '1' },
    enableAutoCdp: true,
    fetchGeminiOfficialViaCdpImpl: async () => {
      failCalls += 1;
      resolveFailDone();
      return { ok: false, reason: 'cdp_unavailable', error: '无法连接本机 Edge 调试端口' };
    }
  });
  t.after(() => appFail.close());

  await (await fetch(`${appFail.url}/api/quota`)).json();
  await failDone;
  // 让 .then() 写入冷却表完成。
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(failCalls, 1);

  await (await fetch(`${appFail.url}/api/quota?refresh=1`)).json();
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(failCalls, 1);
});
