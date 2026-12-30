import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { startServer } from '../server.mjs';
import { deepseekSecondPath, usageDay } from '../lib/daily-history.mjs';

const endpoint = '/api/deepseek-platform-token';
const today = usageDay(Date.now());
const timestamp = Date.parse(today + 'T00:00:00+08:00') / 1000;

async function setup(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'quota-ds-two-'));
  const file = name => path.join(dir, name);
  t.mock.method(os, 'homedir', () => dir);
  for (const name of ['DEEPSEEK_PLATFORM_TOKEN', 'DEEPSEEK_PLATFORM_TOKEN_2']) {
    const original = process.env[name];
    delete process.env[name];
    t.after(() => { if (original === undefined) delete process.env[name]; else process.env[name] = original; });
  }
  await fs.writeFile(file('config.json'), JSON.stringify({ port: 0, providers: {
    codex: { enabled: false }, opencodeGo: { enabled: false }, relays: []
  } }));
  const records = {
    'fixture-one': { id: 'user-A', tokens: 120, cost: 0.11 },
    'fixture-two': { id: 'user-B', tokens: 70, cost: 0.0923 },
    'fixture-alias': { id: 'user-A', tokens: 120, cost: 0.11 }
  };
  const local = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const target = new URL(url);
    if (target.hostname === '127.0.0.1') return local(url, options);
    assert.equal(target.hostname, 'platform.deepseek.com');
    const record = records[options.headers.Authorization.slice(7)];
    const ok = biz_data => Response.json({ code: 0, data: { biz_code: 0, biz_data } });
    if (!record || record.fail) return new Response('unauthorized', { status: 401 });
    if (target.pathname.endsWith('/get_user_summary')) {
      return ok({ user_id: record.id, total_costs: [{ currency: 'CNY', amount: 5 }] });
    }
    if (target.pathname.endsWith('/amount')) {
      if (record.incomplete) return ok({});
      return ok({ series: [{ buckets: [{ time: timestamp, usage: { RESPONSE_TOKEN: record.tokens, REQUEST: 3 } }] }] });
    }
    return ok({ data: [{ currency: 'CNY', series: [{ buckets: [{ time: timestamp, cost: record.cost }] }] }] });
  });
  const start = () => startServer({ dataDir: dir, env: { PORT: '0', QUOTA_BOARD_DISABLE_ARCHIVER: '1' } });
  let app = await start();
  t.after(async () => {
    await app.close();
    await fs.rm(dir, { recursive: true, force: true });
  });
  async function request(route, method = 'GET', body, expected = 200) {
    const res = await fetch(app.url + route, {
      method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
    });
    const payload = await res.json();
    assert.equal(res.status, expected, JSON.stringify(payload.error));
    assert.doesNotMatch(JSON.stringify(payload), /fixture-|user-A|user-B|DEEPSEEK_PLATFORM_TOKEN/);
    return payload;
  }
  return {
    file, dir, request, records, restart: async () => { await app.close(); app = await start(); },
    put: (id, token, status) => request(endpoint + '/' + id, 'PUT', { token }, status),
    report: async () => (await request('/api/usage?refresh=1')).channels.find(c => c.id === 'deepseek'),
    daily: async () => (await request('/api/daily?days=1&refresh=1')).series[0]
  };
}

test('DeepSeek 双账户：旧存档和账单可共用日期，重复导入、重启、合并本机日志均不重计', async t => {
  const { file, dir, request, daily, report, restart } = await setup(t);
  await fs.writeFile(file('daily-history.json'), JSON.stringify({ days: { [today]: { deepseekTokens: 100 } } }));
  const folder = file('.dsh/storages/session_projcache/sessions');
  await fs.mkdir(folder, { recursive: true });
  await fs.writeFile(path.join(folder, 'mixed.json'), JSON.stringify({ record: {
    identity: { createdAt: Date.now() }, rows: {
      tokenUsage: { val: { totals: { uncachedInputTokens: 9900, outputTokens: 100 } } },
      whalePetCost: { val: { route: { provider: 'deepseek-mixed' }, totals: { offPeakCny: 10, pricedRequests: 1 } } }
    }
  } }));
  const data = [{ date: today, tokens: 70, costCny: 0.09012345, requests: 7 }];
  for (const count of [1, 0]) {
    const result = await request('/api/daily/import', 'POST', { channel: 'deepseekSecond', data });
    assert.equal(result.verified, true);
    assert.equal(result.addedDays, count);
    assert.equal(result.updatedDays, 0);
  }
  for (const retry of [false, true]) {
    if (retry) await restart();
    const day = await daily();
    assert.deepEqual(day.deepseekByAccount, { primary: 100, secondary: 70 });
    assert.equal(day.deepseekTokens, 170);
    assert.equal(day.deepseekSecondRequests, 7);
    assert.equal(day.deepseekCostCny, 0.09012345);
    const ds = await report();
    assert.equal(ds.tokens.total, 170);
    assert.equal(ds.accounts[1].requests, 7);
    assert.equal(ds.accounts[1].status, 'unconfigured');
    assert.equal(ds.spentCny, null);
    assert.equal((await request('/api/quota')).providers.filter(p => p.kind === 'deepseek-platform').length, 2);
    assert.doesNotMatch(await fs.readFile(file('daily-history.json'), 'utf8'), /deepseekSecond/);
    assert.doesNotMatch(await fs.readFile(deepseekSecondPath(dir), 'utf8'), /"deepseekTokens"/);
  }
});

test('DeepSeek 双账户：验证登录态、拒绝重复和错填、逐户增长、故障和清除互不影响', async t => {
  const { file, request, put, records, report, daily, restart } = await setup(t);
  await request(endpoint, 'PUT', { token: 'fixture-one' });
  await put('secondary', 'sk-example', 400);
  await put('secondary', 'fixture-one', 409);
  await put('secondary', 'fixture-alias', 409);
  await put('secondary', 'fixture-two');
  await put('secondary', 'fixture-invalid', 422);
  await put('primary', 'fixture-two', 409);
  const cfg = (await request('/api/config')).providers.deepseekPlatform;
  assert.deepEqual(cfg.accounts.map(a => a.hasToken), [true, true]);
  assert.doesNotMatch(await fs.readFile(file('config.json'), 'utf8'), /fixture-/);
  const cards = (await request('/api/quota')).providers.filter(p => p.kind === 'deepseek-platform');
  assert.deepEqual(cards.map(p => p.tokens30d), [120, 70]);
  assert.equal(new Set(cards.map(p => p.id)).size, 2);
  const initial = await report();
  assert.equal(initial.tokens.total, 190);
  assert.equal(initial.spentCny, 10);
  assert.equal(initial.sessions, 6);
  records['fixture-one'].fail = true;
  records['fixture-two'].tokens = 90;
  const partial = await report();
  assert.deepEqual(partial.accounts.map(a => a.tokens), [120, 90]);
  assert.equal(partial.spentCny, null);
  assert.equal(partial.sessions, null);
  assert.equal((await daily()).deepseekTokens, 210);
  records['fixture-one'].fail = false;
  records['fixture-one'].tokens = 140;
  records['fixture-two'].incomplete = true;
  await put('secondary', 'fixture-two', 422);
  assert.equal((await daily()).deepseekTokens, 230);
  records['fixture-two'].incomplete = false;
  await request(endpoint + '/secondary', 'DELETE');
  await restart();
  assert.deepEqual((await request('/api/config')).providers.deepseekPlatform.accounts.map(a => a.hasToken), [true, false]);
  const cleared = await report();
  assert.equal(cleared.tokens.total, 230);
  assert.equal(cleared.spentCny, null);
  assert.equal(cleared.accounts[1].status, 'unconfigured');
  assert.equal((await request('/api/quota')).providers.find(p => p.accountId === 'secondary').windows.length, 0);
});

test('DeepSeek 双账户：账单与在线窗口同日取较大值，写盘失败仍能重试', async t => {
  const { dir, request, put, records, report, daily } = await setup(t);
  await request('/api/daily/import', 'POST', { channel: 'deepseekSecond', data: today + ',80,0.1' });
  await put('secondary', 'fixture-two');
  assert.equal((await report()).tokens.total, 80);
  const rename = fs.rename;
  let fail = true;
  t.mock.method(fs, 'rename', async (from, to) => {
    if (fail && to === deepseekSecondPath(dir)) throw Object.assign(new Error('IO'), { code: 'EIO' });
    return rename(from, to);
  });
  records['fixture-two'].tokens = 120;
  const before = await report();
  assert.match(before.archive.warning, /未能写入/);
  assert.equal(before.tokens.total, 80);
  fail = false;
  assert.equal((await report()).tokens.total, 120);
  assert.equal((await daily()).deepseekTokens, 120);
});

test('DeepSeek 双账户：别名跨视图一致，平台返回 UUID 时核对账单归属', async t => {
  const { file, request, records, put, restart, report } = await setup(t);
  records['fixture-one'].id = '11111111-1111-4111-8111-111111111111';
  records['fixture-two'].id = '22222222-2222-4222-8222-222222222222';
  const userHash = createHash('sha256').update(records['fixture-two'].id).digest('hex');
  await fs.writeFile(file('deepseek-accounts.json'), JSON.stringify({
    primary: { name: '测试一' }, secondary: { name: '测试二', userHash }
  }));
  await restart();
  await put('secondary', 'fixture-one', 409);
  await put('primary', 'fixture-two', 409);
  await put('secondary', 'fixture-two');
  const cfg = await request('/api/config');
  const quota = await request('/api/quota');
  const usage = await report();
  const daily = await request('/api/daily?days=1');
  for (const view of [cfg.providers.deepseekPlatform.accounts, usage.accounts, daily.deepseekAccounts]) {
    assert.deepEqual(view.map(a => a.name), ['测试一', '测试二']);
  }
  assert.deepEqual(quota.providers.filter(p => p.kind === 'deepseek-platform').map(p => p.accountName), ['测试一', '测试二']);
  const content = JSON.stringify([cfg, quota, usage, daily]);
  assert.ok(!content.includes(userHash) && !content.includes(records['fixture-two'].id));
});

test('DeepSeek 单账户升级保留小额费用的精度，两个账户分别校验 CSV 和 JSON 请求数', async t => {
  const { daily, put, request, records, report, restart } = await setup(t);
  records['fixture-one'].cost = 0.09612345;
  await put('primary', 'fixture-one');
  const single = await daily();
  assert.equal(single.deepseekCostCny, 0.09612345);
  assert.equal(single.deepseekRequests, 3);
  const send = (channel, data, status) => request('/api/daily/import', 'POST', { channel, data }, status);
  await send('deepseek', today + ',900,0.1,-2', 400);
  await send('deepseekSecond', [{ date: today, tokens: 900, requests: 0.5 }], 400);
  await Promise.all([
    send('deepseek', [{ date: today, tokens: 135, requests: 7 }]),
    send('deepseekSecond', today + ',82,0.001,9'),
    send('deepseek', today + ',133,,8')
  ]);
  await restart();
  const day = await daily();
  assert.deepEqual(day.deepseekByAccount, { primary: 135, secondary: 82 });
  assert.deepEqual([day.deepseekRequests, day.deepseekSecondRequests], [8, 9]);
  assert.deepEqual((await report()).accounts.map(a => a.requests), [8, 9]);
});

test('DeepSeek 环境变量凭据不可从网页覆盖，移除后恢复本机设置', async t => {
  const { request, put, report, restart } = await setup(t);
  await put('primary', 'fixture-one');
  process.env.DEEPSEEK_PLATFORM_TOKEN_2 = 'fixture-two';
  await restart();
  const read = async () => (await request('/api/config')).providers.deepseekPlatform.accounts;
  assert.deepEqual((await read()).map(a => a.fromEnv), [false, true]);
  await put('secondary', 'fixture-invalid', 409);
  await request(endpoint + '/secondary', 'DELETE', undefined, 409);
  assert.equal((await report()).tokens.total, 190);
  delete process.env.DEEPSEEK_PLATFORM_TOKEN_2;
  await restart();
  assert.deepEqual((await read()).map(a => a.hasToken), [true, false]);
  assert.equal((await report()).tokens.total, 190);
});

test('DeepSeek 账户 2 存档暂不可用时提示合计不完整，恢复后可继续归档', async t => {
  const { dir, put, daily, report } = await setup(t);
  await put('primary', 'fixture-one');
  const file = deepseekSecondPath(dir);
  const read = fs.readFile;
  let blocked = true;
  t.mock.method(fs, 'readFile', async (p, ...args) => {
    if (blocked && p === file) throw Object.assign(new Error('IO'), { code: 'EACCES' });
    return read(p, ...args);
  });
  await put('secondary', 'fixture-two');
  const partial = await report();
  assert.equal(partial.tokens.total, 120);
  assert.match(partial.archive.warning, /存档/);
  blocked = false;
  assert.equal((await daily()).deepseekTokens, 190);
  assert.equal((await report()).tokens.total, 190);
});
