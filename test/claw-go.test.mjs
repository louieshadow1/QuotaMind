import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import zlib from 'node:zlib';
import { readClawGo, addClawUsage, addClawDays } from '../lib/claw-go.mjs';
import { buildSeriesFromHistory } from '../lib/daily-history.mjs';
import { buildUsageReport, collectDshUsage, collectDshDaily } from '../lib/usage.mjs';
import { goAccounting, reconcileGoDays, opencodeModelUsageForSubscriptions } from '../lib/opencode-model-service.mjs';
import { startServer } from '../server.mjs';

const sqlite = await import('node:sqlite').catch(() => null);
const subs = [
  { id: 'first', provider: 'opencode-go', name: 'A', keyRef: 'GO_TEST_A' },
  { id: 'second', provider: 'opencode-test-b', name: 'B', keyRef: 'GO_TEST_B' },
  { id: 'third', provider: 'opencode', name: 'C', keyRef: 'GO_TEST_C' }
];
const testGo = (name, run) => test(name, { skip: !sqlite }, run);
const when = '2025-04-01T16:00:00.001Z';
const tokens = (n) => ({ input: n, cached: 0, cacheWrite: 0, output: 0, total: n });
const bill = { source: 'go', balanceUsd: 0, reasoningTokens: 2 };
const usage = (n, b = bill) => ({ n, input: 20, cached: 30, output: 5, providerBill: b });
const save = (file, data) => fs.writeFile(file, JSON.stringify(data));

async function fixture(t, sources, extra = {}) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'claw-go-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  await save(path.join(home, 'claw-go.json'), { version: 1, subscriptions: subs, sources, ...extra });
  return home;
}

async function ledger(home, rel, rows) {
  const file = path.join(home, rel);
  await fs.mkdir(path.dirname(file), { recursive: true });
  const db = new sqlite.DatabaseSync(file);
  try {
    db.exec("CREATE TABLE agents(id TEXT,provider TEXT,model TEXT); INSERT INTO agents VALUES('a','opencode-go','flash');" +
      "CREATE TABLE events(seq INTEGER PRIMARY KEY, id TEXT, kind TEXT, ts TEXT, detail TEXT)");
    const insert = db.prepare("INSERT INTO events(id,kind,ts,detail) VALUES('a',?,?,?)");
    for (const [data, time = when, kind = 'usage'] of rows) insert.run(kind, time, JSON.stringify(data));
  } finally { db.close(); }
}

async function projection(home, name, provider, n) {
  const dir = path.join(home, '.dsh/storages/session_projcache/sessions');
  await fs.mkdir(dir, { recursive: true });
  await save(path.join(dir, name + '.json'), { record: { identity: { createdAt: Date.parse(when) },
    rows: { modelSelection: { val: { lastUsed: { provider } } },
      tokenUsage: { val: { totals: { uncachedInputTokens: n } } } } } });
}

function report(dsh, subscriptions = subs) {
  return buildUsageReport({ dsh, codex: { tokens: tokens(0), records: 0 }, opencodeSubscriptions: subscriptions });
}

testGo('Claw 按绑定而非 ACP 同名路由计数，输入、缓存和输出仅加一次，日界 UTC+8', async t => {
  const home = await fixture(t, [
    { kind: 'file', path: 'a.sqlite', provider: 'opencode-go' },
    { kind: 'books', path: 'books', provider: 'opencode' },
    { kind: 'runs', path: 'runs' }
  ], { meteredSessions: ['mirror'] });
  await projection(home, 'mirror', 'opencode-go', 55);
  await projection(home, 'desktop', 'opencode-go', 11);
  await ledger(home, 'a.sqlite', [[usage(1), '2025-04-01T15:59:59.999Z']]);
  await ledger(home, 'books/book-1.sqlite', [[{ n: 1 }, when, 'request'], [usage(1)], [usage(1)], [{ n: 2 }, when, 'request']]);
  await fs.copyFile(path.join(home, 'books/book-1.sqlite'), path.join(home, 'books/book-1-copy.sqlite'));
  await ledger(home, 'runs/new-job/ledger.sqlite', [[usage(21, { ...bill, quotaProvider: 'opencode' })]]);
  const claw = await readClawGo(home, [...subs].reverse(), { home });
  assert.deepEqual(claw.summary, { tokens: 165, requests: 3, unconfirmed: 1, excluded: 0, partial: false });
  const dsh = await collectDshUsage({ home, skipSessions: claw.skipSessions });
  const base = report(dsh);
  const a = addClawUsage(base, claw);
  const go = a.channels.find(c => c.id === 'opencode');
  assert.deepEqual(go.subs.map(s => s.tokens.total), [66, 0, 110]);
  assert.deepEqual(go.subs[2].claw.tokens, { input: 40, cached: 60, cacheWrite: 0, output: 10, total: 110 });
  assert.equal(go.providers.opencode.tokens.total, 110);
  assert.equal(a.totalTokens, 176);
  assert.equal(addClawUsage(base, claw).totalTokens, 176);
  assert.equal(base.totalTokens, 11);
  assert.doesNotMatch(JSON.stringify(a), /GO_TEST_|\.sqlite|quotaProvider|mirror/);
  const projected = await collectDshDaily({ home, skipSessions: claw.skipSessions });
  assert.equal(projected.get('2025-04-02').opencodeTokens, 11);
  const archive = { days: Object.fromEntries(projected) };
  for (let i = 0; i < 2; i++) {
    const days = buildSeriesFromHistory(archive, 2, () => '2025-04-02');
    addClawDays(days, claw);
    assert.deepEqual(days.map(d => d.opencodeTokens), [55, 121]);
    assert.deepEqual(days[1].opencodeByProvider, { 'opencode-go': 11, opencode: 110 });
    assert.equal(days[1].clawByProvider.opencode, 110);
  }
  assert.deepEqual(archive.days['2025-04-02'].opencodeByProvider, { 'opencode-go': 11 });
});

testGo('Claw 排除共用路由、绑定变更、冲突回执、预估及余额支付，其他路由不重复计数', async t => {
  const home = await fixture(t, [{ kind: 'file', path: 'old.sqlite', provider: 'opencode-go' }]);
  await ledger(home, 'old.sqlite', [[usage(1)], [usage(2, { ...bill, quotaProvider: 'opencode' })],
    [usage(3, { ...bill, balanceUsd: 0.01 })], [usage(4, { ...bill, estimated: true })],
    [usage(5, { ...bill, source: 'balance' })], [{ ...usage(6), input: -1 }], [usage(7)], [{ ...usage(7), output: 6 }]]);
  const valid = await readClawGo(home, subs, { home });
  assert.equal(valid.summary.tokens, 55);
  assert.equal(valid.summary.excluded, 6);
  for (const change of [{ id: 'other' }, { keyRef: 'OTHER' }, { provider: 'go-third' }]) {
    const result = await readClawGo(home, [{ ...subs[0], ...change }, ...subs.slice(1)], { home });
    assert.equal(result.summary.tokens, 0);
  }
  const duplicate = [...subs, { ...subs[0], id: 'another', keyRef: 'OTHER' }];
  assert.equal((await readClawGo(home, duplicate, { home })).summary.tokens, 0);
  await projection(home, 'ordinary', 'opencode-go', 20);
  await projection(home, 'misc', 'opencode-balance', 7);
  const base = report(await collectDshUsage({ home }), duplicate);
  assert.equal(base.totalTokens, 27);
  assert.equal(base.channels.find(c => c.id === 'opencode-other').tokens.total, 27);
  assert.equal(base.channels.find(c => c.id === 'opencode').subs[0].status, 'ambiguous');
});

testGo('Claw 账本轮换、重复副本、缺失来源、无标识新任务和不完整账本均安全降级', async t => {
  const home = await fixture(t, [{ kind: 'books', path: 'active', provider: 'opencode' }, { kind: 'runs', path: 'runs' }]);
  await ledger(home, 'active/book-0.sqlite', [[usage(1)]]);
  await ledger(home, 'runs/no-id/ledger.sqlite', [[usage(5)]]);
  const first = await readClawGo(home, subs, { home });
  assert.equal(first.summary.excluded, 1);
  assert.equal(first.summary.tokens, 55);
  await fs.copyFile(path.join(home, 'active/book-0.sqlite'), path.join(home, 'active/book-1.sqlite'));
  await ledger(home, 'active/book-2.sqlite', [[usage(2)]]);
  await fs.writeFile(path.join(home, 'active/book-3.sqlite'), 'bad');
  assert.equal((await readClawGo(home, subs, { home })).summary.tokens, 55);
  const next = await readClawGo(home, subs, { home, force: true });
  assert.equal(next.summary.tokens, 110);
  assert.equal(next.summary.partial, true);
  assert.equal(await readClawGo(path.join(home, 'empty'), subs, { home }), null);
});

test('Claw 早期会话按消息 ID 去重，模型排行与回执不会重复，损坏消息不跨账号', { skip: !zlib.zstdCompressSync }, async t => {
  const file = 'native/abc/session.v4.jsonl.zstd';
  const home = await fixture(t, [], { journals: [{ path: file, provider: 'opencode-go' }], meteredSessions: ['copy'] });
  const event = (ix, provider) => JSON.stringify({ type: 'assistant/message', time: Date.parse(when),
    data: { message: { id: '10000000-0000-4000-8000-00000000000' + ix, source: { kind: 'model', provider, model: 'flash' } },
      usage: { inputTokens: 3, cacheReadTokens: 4, outputTokens: 1, totalTokens: 8 } } });
  for (const [name, text] of [[file, [event(0, 'opencode-go'), event(0, 'opencode-go'), event(1, 'opencode')].join('\n')],
    ['native/copy/session.v4.jsonl.zstd', event(2, 'opencode-go')], ['regular/desktop/session.v4.jsonl.zstd', event(3, 'opencode-go')]]) {
    const dest = path.join(home, '.dsh/sessions', name);
    await fs.mkdir(path.dirname(dest), { recursive: true });
    await fs.writeFile(dest, zlib.zstdCompressSync(Buffer.from(text + '\n')));
  }
  const claw = await readClawGo(home, subs, { home });
  const models = await opencodeModelUsageForSubscriptions({ subscriptions: subs }, { home, claw });
  assert.equal(claw.summary.tokens, 8);
  assert.equal(claw.summary.excluded, 1);
  assert.deepEqual(models.subscriptions.map(s => s.totalTokens), [16, 0, 0]);
  assert.equal(models.subscriptions[0].models[0].requests, 2);
});

test('同一会话中途换订阅按消息归属，分叉不翻倍，缺日志的旧会话只补一次', { skip: !zlib.zstdCompressSync }, async t => {
  const home = await fixture(t, []);
  const first = { type: 'assistant/message', time: Date.parse(when) - 1000, data: {
    message: { id: '10000000-0000-4000-8000-000000000001', source: { kind: 'model', provider: 'opencode-go', model: 'x' } },
    usage: { inputTokens: 9, outputTokens: 1, totalTokens: 10 }
  } };
  const second = structuredClone(first);
  second.data.message.id = '10000000-0000-4000-8000-000000000002';
  second.data.message.source.provider = 'opencode';
  second.data.usage = { inputTokens: 3, cacheReadTokens: 13, outputTokens: 4, totalTokens: 20 };
  second.time = Date.parse(when);
  for (const id of ['original', 'fork']) {
    const dest = path.join(home, '.dsh/sessions/desktop', id);
    await fs.mkdir(dest, { recursive: true });
    await fs.writeFile(path.join(dest, 'session.v4.jsonl.zstd'),
      zlib.zstdCompressSync(Buffer.from([first, second].map(r => JSON.stringify(r)).join('\n'))));
    await projection(home, id, 'opencode', 30);
  }
  const provider = 'opencode-test-b';
  await save(path.join(home, '.dsh/storages/session_projcache/sessions/older.json'), {
    record: { identity: { createdAt: second.time, inheritedEventCount: 0 }, rows: {
      modelSelection: { val: { lastUsed: { provider } } }, whalePetCost: { val: { route: { provider } } },
      tokenUsage: { val: { totals: { uncachedInputTokens: 7 } } }
    } }
  });
  const claw = await readClawGo(home, subs, { home });
  const accounting = await goAccounting(claw, true, home);
  const dsh = await collectDshUsage({ home });
  const result = buildUsageReport({ goAccounting: accounting, dsh, codex: { tokens: tokens(0), records: 0 }, opencodeSubscriptions: subs });
  const go = result.channels.find(c => c.id === 'opencode');
  const models = await opencodeModelUsageForSubscriptions({ subscriptions: subs }, { home, claw });
  assert.equal(result.totalTokens, 37);
  assert.deepEqual(go.subs.map(s => s.tokens.total), [10, 7, 20]);
  assert.deepEqual(models.subscriptions.map(s => s.totalTokens), [10, 7, 20]);
  assert.equal(go.subs[1].legacyTokens, 7);
  assert.equal(go.tokens.cached, 13);
  const raw = await collectDshDaily({ home });
  const series = buildSeriesFromHistory({ days: Object.fromEntries(raw) }, 2, () => '2025-04-02');
  reconcileGoDays(series, raw, accounting, subs);
  assert.deepEqual(series.map(d => d.opencodeTokens), [10, 27]);
  assert.deepEqual(series[1].opencodeByProvider, { 'opencode-test-b': 7, opencode: 20 });
  assert.equal(raw.get('2025-04-02').opencodeTokens, 67);
});

testGo('Claw HTTP 累计、每日和模型接口一致，重复请求不累加也不改原日归档', async t => {
  const home = await fixture(t, [{ kind: 'file', path: 'out.sqlite', provider: 'opencode' }]);
  const time = new Date().toISOString();
  await ledger(home, 'out.sqlite', [[usage(1), time]]);
  t.mock.method(os, 'homedir', () => home);
  await save(path.join(home, 'config.json'), { providers: {
    codex: { enabled: false, liveEnabled: false }, deepseekPlatform: { enabled: false },
    opencodeGo: { enabled: true, subscriptions: subs }
  } });
  const app = await startServer({ dataDir: home, env: { PORT: '0', QUOTA_BOARD_DISABLE_ARCHIVER: '1' } });
  t.after(() => app.close());
  const read = async url => {
    const res = await fetch(app.url + '/api/' + url);
    assert.ok(res.ok);
    return res.json();
  };
  for (let i = 0; i < 2; i++) {
    const [overall, daily, models] = await Promise.all([read('usage'), read('daily?days=2'), read('opencode-go/model-usage')]);
    const go = overall.channels.find(c => c.id === 'opencode');
    assert.equal(go.tokens.total, 55);
    assert.deepEqual(go.subs.map(s => s.tokens.total), [0, 0, 55]);
    assert.equal(daily.totals.opencodeTokens, 55);
    assert.equal(daily.series.at(-1).opencodeByProvider.opencode, 55);
    assert.deepEqual(models.subscriptions.map(s => s.totalTokens), [0, 0, 55]);
    assert.doesNotMatch(JSON.stringify([go, daily, models]), /GO_TEST_|out\.sqlite|quotaProvider/);
  }
  const archive = await fs.readFile(path.join(home, 'daily-history.json'), 'utf8');
  assert.doesNotMatch(archive, /clawByProvider|"opencode":55/);
});

testGo('BYOM 绑定到 Team C 后叠加 Claw：dshTokens 保持纯 DSH，三项之和与模型总量一致', async t => {
  const home = await fixture(t, [{ kind: 'file', path: 'out.sqlite', provider: 'opencode' }]);
  await ledger(home, 'out.sqlite', [[usage(1)]]);
  const dsh = await collectDshUsage({ home });
  const claw = await readClawGo(home, subs, { home });
  const bindings = {
    codex: null,
    opencode: { id: 'third', provider: 'opencode', keyRef: 'GO_TEST_C' }
  };
  const routed = {
    requests: 4,
    tokens: { input: 100, cached: 0, cacheWrite: 0, output: 0, total: 100 },
    models: [{ model: 'deepseek-v4.1-flash', requests: 4, total: 100 }]
  };
  const antigravity = { tokens: tokens(0), daily: new Map(), byom: { codex: { requests: 0, tokens: tokens(0), daily: {}, models: [] }, opencode: routed } };
  const base = buildUsageReport({
    dsh,
    codex: { tokens: tokens(0), records: 0 },
    opencodeSubscriptions: subs,
    antigravity,
    byomBindings: bindings
  });
  const withClaw = addClawUsage(base, claw);
  const go = withClaw.channels.find(c => c.id === 'opencode');
  const thirdSubscription = go.subs.find(s => s.id === 'third');
  assert.equal(thirdSubscription.dshTokens, 0);
  assert.equal(thirdSubscription.byom.tokens.total, 100);
  assert.equal(thirdSubscription.claw.tokens.total, 55);
  assert.equal(thirdSubscription.tokens.total, 155);
  assert.equal(go.providers.opencode.tokens.total, 155);
  assert.equal(go.tokens.total, 155);
  assert.equal(withClaw.totalTokens, 155);
  assert.match(go.note, /反重力 BYOM/);
  assert.equal(addClawUsage(base, claw).totalTokens, 155);
  assert.equal(base.totalTokens, 100);

  const models = await opencodeModelUsageForSubscriptions(
    { subscriptions: subs },
    { home, claw, byom: { id: 'third', provider: 'opencode', tokens: 100, requests: 4, models: routed.models } }
  );
  assert.deepEqual(models.subscriptions.map(s => s.totalTokens), [0, 0, 155]);
  assert.equal(models.subscriptions[2].byomTokens, 100);
  assert.equal(models.subscriptions[2].clawTokens, 55);
  assert.equal(models.subscriptions[2].status, 'ok');
  assert.deepEqual(models.subscriptions[2].models.map(m => [m.name, m.tokens, m.requests]), [['deepseek-v4.1-flash', 100, 4], ['flash', 55, 1]]);

  // 不匹配订阅 ID 时不叠加到其他订阅
  const nomatch = await opencodeModelUsageForSubscriptions(
    { subscriptions: subs },
    { home, claw, byom: { id: 'opencode-go', provider: 'opencode', tokens: 100, requests: 4, models: routed.models } }
  );
  assert.deepEqual(nomatch.subscriptions.map(s => s.totalTokens), [0, 0, 55]);
  assert.equal(nomatch.subscriptions[2].byomTokens, undefined);
});
