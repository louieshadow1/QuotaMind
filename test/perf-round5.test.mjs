import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  collectDshUsage,
  collectDshDaily,
  clearDshUsageCache,
  clearDshDailyCache,
  clearDshProjcacheCaches,
  DSH_PROJCACHE_FILE_LIMIT
} from '../lib/usage.mjs';

async function tempHome(t) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'quota-board-r5-dsh-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  return home;
}

async function dshDir(home) {
  const dir = path.join(home, '.dsh', 'storages', 'session_projcache', 'sessions');
  await fs.mkdir(dir, { recursive: true });
  return dir;
}

function usageRecord({
  provider,
  input = 0,
  cached = 0,
  cacheWrite = 0,
  output = 0,
  peak = 0,
  offPeak = 0,
  priced = 0,
  unpriced = 0,
  createdAt = null,
  routeViaCost = true,
  includeUsage = true,
  includeCost = true
}) {
  const rows = {};
  if (includeUsage) {
    rows.tokenUsage = {
      val: { totals: { uncachedInputTokens: input, cacheReadTokens: cached, cacheWriteTokens: cacheWrite, outputTokens: output } }
    };
  }
  if (includeCost) {
    const val = { totals: { peakCny: peak, offPeakCny: offPeak, pricedRequests: priced, unpricedRequests: unpriced } };
    if (routeViaCost) val.route = { provider, model: 'x' };
    rows.whalePetCost = { val };
  }
  if (!routeViaCost || !includeCost) {
    rows.modelSelection = { val: { lastUsed: { provider, model: 'x' } } };
  }
  const record = { rows };
  if (createdAt !== null) record.identity = { createdAt };
  return JSON.stringify({ version: 7, record });
}

test('R5-1 DSH usage 文件缓存：命中不重读、mtime/大小失效、汇总语义一致', async (t) => {
  const home = await tempHome(t);
  const dir = await dshDir(home);
  const fixed = new Date('2026-01-02T03:04:05.000Z');
  const write = async (name, content, at = fixed) => {
    const file = path.join(dir, name);
    await fs.writeFile(file, content);
    await fs.utimes(file, at, at);
    return file;
  };

  const aContent = usageRecord({
    provider: 'deepseek-official', input: 1000, cached: 200, cacheWrite: 50, output: 500,
    peak: 0.25, offPeak: 0.75, priced: 4, unpriced: 1
  });
  const a = await write('a.json', aContent);
  const b = await write('b.json', usageRecord({
    provider: 'deepseek-account', input: 100, cached: 10, output: 5,
    includeCost: false, routeViaCost: false
  }));
  await write('c.json', usageRecord({
    provider: 'opencode-go', input: 300, cached: 40, output: 30,
    peak: 0.5, offPeak: 0.25, priced: 2
  }));
  await write('d.json', usageRecord({
    provider: 'bonsai-local', input: 9999, cached: 9999, output: 9999, peak: 9, offPeak: 9, priced: 9
  }));
  await write('broken.json', '{not json');
  await write('other.txt', usageRecord({ provider: 'deepseek-official', input: 7777, output: 1, peak: 9 }));
  await write('nocontent.json', JSON.stringify({ version: 7 }));

  const cache = new Map();
  const first = await collectDshUsage({ home, cache });
  // 有效 JSON（包括不支持 provider 与无可识别字段的空贡献）会缓存；坏 JSON 不缓存；非 .json 不扫描
  assert.equal(cache.size, 5);
  for (const [key, entry] of cache) {
    assert.equal(key, entry.path);
    assert.equal(typeof entry.size, 'number');
    assert.equal(typeof entry.mtimeMs, 'number');
    assert.ok('value' in entry);
  }
  assert.ok(cache.has(a) && cache.has(b));

  assert.equal(first.deepseek.sessions, 2);
  assert.deepEqual(first.deepseek.tokens, { input: 1100, cached: 210, cacheWrite: 50, output: 505, total: 1865 });
  assert.equal(first.deepseek.costCny, 1);
  assert.equal(first.deepseek.priced, 4);
  assert.equal(first.deepseek.unpriced, 1);
  assert.deepEqual(Object.keys(first.deepseek.providers).sort(), ['deepseek-account', 'deepseek-official']);
  assert.deepEqual(first.deepseek.providers['deepseek-official'].tokens, {
    input: 1000, cached: 200, cacheWrite: 50, output: 500, total: 1750
  });
  assert.equal(first.deepseek.providers['deepseek-official'].costCny, 1);
  assert.deepEqual(first.deepseek.providers['deepseek-account'].tokens, {
    input: 100, cached: 10, cacheWrite: 0, output: 5, total: 115
  });
  assert.equal(first.opencodeGo.sessions, 1);
  assert.deepEqual(first.opencodeGo.tokens, { input: 300, cached: 40, cacheWrite: 0, output: 30, total: 370 });
  assert.equal(first.opencodeGo.costCny, 0.75);
  assert.equal(first.opencodeGo.priced, 2);

  // 同大小、同 mtime 改写内容：必须命中缓存（不重读），结果保持第一次
  const changedSameSize = aContent.replace('"uncachedInputTokens":1000', '"uncachedInputTokens":9000');
  assert.equal(Buffer.byteLength(changedSameSize), Buffer.byteLength(aContent), '测试夹具需保持字节数一致');
  assert.notEqual(changedSameSize, aContent);
  await write('a.json', changedSameSize, fixed);
  const statSame = await fs.stat(a);
  assert.equal(statSame.size, cache.get(a).size);
  assert.equal(statSame.mtimeMs, cache.get(a).mtimeMs);
  const second = await collectDshUsage({ home, cache });
  assert.deepEqual(second, first, '未变化的文件应复用缓存贡献');

  // mtime 变化：失效并重新解析，新数值生效
  const later = new Date(fixed.getTime() + 60_000);
  await write('a.json', usageRecord({
    provider: 'deepseek-official', input: 5000, cached: 300, cacheWrite: 50, output: 500,
    peak: 1, offPeak: 0, priced: 2, unpriced: 0
  }), later);
  const third = await collectDshUsage({ home, cache });
  assert.equal(cache.get(a).mtimeMs, later.getTime());
  assert.equal(third.deepseek.tokens.input, 5100);
  assert.equal(third.deepseek.tokens.cached, 310);
  assert.deepEqual(third.deepseek.tokens, { input: 5100, cached: 310, cacheWrite: 50, output: 505, total: 5965 });
  assert.equal(third.deepseek.priced, 2);
  assert.equal(third.deepseek.unpriced, 0);
  assert.equal(third.deepseek.sessions, 2);

  // size 变化（不改 mtime 也需失效）
  const aSized = usageRecord({
    provider: 'deepseek-official', input: 7, cached: 0, cacheWrite: 0, output: 3, peak: 1, offPeak: 0, priced: 1
  });
  await write('a.json', aSized, later);
  assert.notEqual(Buffer.byteLength(aSized), Buffer.byteLength(usageRecord({
    provider: 'deepseek-official', input: 5000, cached: 300, cacheWrite: 50, output: 500,
    peak: 1, offPeak: 0, priced: 2, unpriced: 0
  })));
  const fourth = await collectDshUsage({ home, cache });
  assert.equal(fourth.deepseek.tokens.input, 107);
  assert.deepEqual(fourth.deepseek.tokens, { input: 107, cached: 10, cacheWrite: 0, output: 8, total: 125 });
});

test('R5-2 DSH daily 文件缓存：UTC+8 日期、opencodeProviders 归类、命中与失效', async (t) => {
  const home = await tempHome(t);
  const dir = await dshDir(home);
  const fixed = new Date('2026-01-02T03:04:05.000Z');
  const write = async (name, content, at = fixed) => {
    const file = path.join(dir, name);
    await fs.writeFile(file, content);
    await fs.utimes(file, at, at);
    return file;
  };

  await write('a.json', usageRecord({
    provider: 'deepseek-official', input: 100, cached: 20, output: 10, peak: 1, offPeak: 2,
    createdAt: Date.parse('2026-03-08T16:00:00.000Z')
  }));
  const bContent = usageRecord({
    provider: 'opencode-go', input: 200, output: 30, peak: 1, offPeak: 1,
    createdAt: Date.parse('2026-03-08T15:59:59.000Z')
  });
  const b = await write('b.json', bContent);
  await write('c.json', usageRecord({
    provider: 'opencode-go2', input: 300, output: 40, peak: 2, offPeak: 0,
    createdAt: Date.parse('2026-03-08T16:00:01.000Z')
  }));
  await write('d.json', usageRecord({
    provider: 'other', input: 999, output: 999, peak: 9, offPeak: 0,
    createdAt: Date.parse('2026-03-08T16:00:00.000Z')
  }));
  await write('e.json', usageRecord({ provider: 'deepseek-official', input: 777, output: 1 }));
  await write('f.json', usageRecord({
    provider: 'opencode-go', input: 50, output: 5, peak: 0, offPeak: 1,
    createdAt: Date.parse('2026-03-08T16:05:00.000Z')
  }));
  await write('bad.json', '{not json');

  const cache = new Map();
  const first = await collectDshDaily({ home, opencodeProviders: ['opencode-go'], cache });
  assert.equal(cache.size, 6, 'a-f 有效 JSON 均缓存；bad 不缓存');

  const day1 = first.get('2026-03-08');
  const day2 = first.get('2026-03-09');
  assert.ok(day1 && day2, 'UTC+8 日期边界：15:59:59Z 归 03-08，16:00Z 归 03-09');
  assert.equal(day1.deepseekTokens, 0);
  assert.equal(day1.opencodeTokens, 230);
  assert.equal(day1.opencodeCostCny, 2);
  assert.equal(day1.opencodeOtherTokens, 0);
  assert.deepEqual(day1.opencodeByProvider, { 'opencode-go': 230 });
  assert.equal(day2.deepseekTokens, 130);
  assert.equal(day2.deepseekCostCny, 3);
  assert.equal(day2.opencodeTokens, 55);
  assert.equal(day2.opencodeCostCny, 1);
  assert.equal(day2.opencodeOtherTokens, 340, '未列入 opencodeProviders 的路由归 opencodeOther');
  assert.equal(day2.opencodeOtherCostCny, 2);
  assert.deepEqual(day2.opencodeByProvider, { 'opencode-go': 55 });

  // 缓存命中，但 opencodeProviders 归类按本次参数重新计算（不冻结到缓存贡献里）：
  // 加入 opencode-go2 后，c.json 从 opencodeOther 改归 opencode。
  const providers2 = ['opencode-go', 'opencode-go2'];
  const second = await collectDshDaily({ home, opencodeProviders: providers2, cache });
  const day1All = second.get('2026-03-08');
  const day2All = second.get('2026-03-09');
  assert.equal(day1All.opencodeTokens, 230);
  assert.equal(day1All.opencodeCostCny, 2);
  assert.equal(day1All.opencodeOtherTokens, 0);
  assert.equal(day2All.opencodeTokens, 395);
  assert.equal(day2All.opencodeCostCny, 3);
  assert.equal(day2All.deepseekTokens, 130);
  assert.equal(day2All.opencodeOtherTokens, 0);
  assert.deepEqual(day2All.opencodeByProvider, { 'opencode-go2': 340, 'opencode-go': 55 });
  assert.deepEqual(
    second,
    await collectDshDaily({ home, opencodeProviders: providers2, cache: new Map() }),
    '热缓存与冷读汇总一致'
  );

  // 同大小同 mtime 改写：命中旧贡献
  const changedSameSize = bContent.replace('"uncachedInputTokens":200', '"uncachedInputTokens":900');
  assert.equal(Buffer.byteLength(changedSameSize), Buffer.byteLength(bContent));
  await write('b.json', changedSameSize, fixed);
  const hit = await collectDshDaily({ home, opencodeProviders: providers2, cache });
  assert.deepEqual(hit, second, '未变化文件复用缓存贡献');

  // mtime 变化：重新解析，新 token 生效
  const later = new Date(fixed.getTime() + 60_000);
  await write('b.json', usageRecord({
    provider: 'opencode-go', input: 700, output: 30, peak: 1, offPeak: 1,
    createdAt: Date.parse('2026-03-08T15:59:59.000Z')
  }), later);
  const refreshed = await collectDshDaily({ home, opencodeProviders: providers2, cache });
  assert.equal(cache.get(b).mtimeMs, later.getTime());
  assert.equal(refreshed.get('2026-03-08').opencodeTokens, 730);
  assert.equal(refreshed.get('2026-03-08').opencodeCostCny, 2);
});

test('R5-3 容量上限：默认 2000；命中刷新 LRU；超限淘汰最旧条目', async (t) => {
  assert.equal(DSH_PROJCACHE_FILE_LIMIT, 2000);

  const homes = [];
  const files = [];
  for (const label of ['a', 'b', 'c']) {
    const home = await tempHome(t);
    const dir = await dshDir(home);
    const file = path.join(dir, label + '.json');
    await fs.writeFile(file, usageRecord({
      provider: 'deepseek-official', input: label.charCodeAt(0) * 10, output: 1, peak: 1, offPeak: 0
    }));
    homes.push(home);
    files.push(file);
  }

  const usageCache = new Map();
  await collectDshUsage({ home: homes[0], cache: usageCache, cacheLimit: 2 });
  await collectDshUsage({ home: homes[1], cache: usageCache, cacheLimit: 2 });
  assert.equal(usageCache.size, 2);
  // 命中 a：刷新为最近使用（顺序变为 b, a）
  await collectDshUsage({ home: homes[0], cache: usageCache, cacheLimit: 2 });
  await collectDshUsage({ home: homes[2], cache: usageCache, cacheLimit: 2 });
  assert.equal(usageCache.size, 2);
  assert.ok(usageCache.has(files[0]), '命中的 a 被刷新，不应淘汰');
  assert.ok(usageCache.has(files[2]), '新加入的 c 保留');
  assert.ok(!usageCache.has(files[1]), '最久未使用的 b 被淘汰');

  // collectDshDaily 使用独立缓存，同样受上限约束
  const dailyCache = new Map();
  await collectDshDaily({ home: homes[0], cache: dailyCache, cacheLimit: 1 });
  await collectDshDaily({ home: homes[1], cache: dailyCache, cacheLimit: 1 });
  assert.equal(dailyCache.size, 1);
  assert.ok(dailyCache.has(files[1]));

  // 导出清理函数：清空注入的 Map，不抛错
  clearDshUsageCache(usageCache);
  clearDshDailyCache(dailyCache);
  assert.equal(usageCache.size, 0);
  assert.equal(dailyCache.size, 0);
  clearDshProjcacheCaches();
  assert.doesNotThrow(() => clearDshUsageCache());
  assert.doesNotThrow(() => clearDshDailyCache());
  assert.doesNotThrow(() => clearDshProjcacheCaches());
});

test('R5-4 冷/热缓存汇总一致：多文件混合 provider、缺失字段、跨日', async (t) => {
  const home = await tempHome(t);
  const dir = await dshDir(home);
  const providers = ['deepseek-official', 'deepseek-account', 'opencode-go', 'opencode-go2', 'other'];
  const base = Date.parse('2026-03-07T00:00:00.000Z');
  for (let i = 0; i < 48; i += 1) {
    const provider = providers[i % providers.length];
    const createdAt = base + i * 3 * 3600_000;
    const content = usageRecord({
      provider,
      input: 100 + i,
      cached: i % 7,
      cacheWrite: i % 3,
      output: 10 + i,
      peak: (i % 5) * 0.5,
      offPeak: (i % 3) * 0.25,
      priced: i,
      unpriced: i % 2,
      createdAt,
      includeUsage: i % 9 !== 0,
      includeCost: i % 8 !== 0,
      routeViaCost: i % 2 === 0
    });
    await fs.writeFile(path.join(dir, 'f' + String(i).padStart(2, '0') + '.json'), content);
  }

  const usageCache = new Map();
  const usageCold = await collectDshUsage({ home, cache: usageCache });
  const usageWarm = await collectDshUsage({ home, cache: usageCache });
  assert.equal(usageCache.size, 48);
  assert.deepEqual(usageWarm, usageCold, 'usage 热缓存与冷读一致');
  assert.deepEqual(await collectDshUsage({ home, cache: new Map() }), usageCold, 'usage 新缓存重扫一致');

  const options = { home, opencodeProviders: ['opencode-go'] };
  const dailyCache = new Map();
  const dailyCold = await collectDshDaily({ ...options, cache: dailyCache });
  const dailyWarm = await collectDshDaily({ ...options, cache: dailyCache });
  assert.equal(dailyCache.size, 48);
  assert.ok(dailyCold.size >= 2, '应跨多个 UTC+8 日期');
  assert.deepEqual(dailyWarm, dailyCold, 'daily 热缓存与冷读一致');
  assert.deepEqual(await collectDshDaily({ ...options, cache: new Map() }), dailyCold, 'daily 新缓存重扫一致');
});
