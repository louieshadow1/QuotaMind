import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { collectCodexUsage, clearCodexUsageCache } from '../lib/usage.mjs';
import { startServer } from '../server.mjs';

async function tempDir(prefix) {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

async function jsonFetch(url, options) {
  const response = await fetch(url, options);
  const body = await response.json().catch(() => null);
  return { status: response.status, body };
}

function record(responseId, input, cached, output, total) {
  return JSON.stringify({
    type: 'token_usage_record',
    payload: {
      response_id: responseId,
      usage: {
        input_tokens: input,
        cached_input_tokens: cached,
        cache_write_input_tokens: 0,
        output_tokens: output,
        total_tokens: total
      }
    }
  });
}

// ───────────────────────── 1) collectCodexUsage 增量文件缓存 ─────────────────────────

test('R4 增量缓存：未变化的 jsonl 复用聚合；内容/大小变化后重扫；跨文件 response_id 仍去重', async (t) => {
  const home = await tempDir('quota-board-r4-usage-');
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const dir = path.join(home, '.codex', 'sessions', '2026', '12', '22');
  await fs.mkdir(dir, { recursive: true });
  const fileA = path.join(dir, 'rollout-a.jsonl');
  const fileB = path.join(dir, 'rollout-b.jsonl');
  await fs.writeFile(
    fileA,
    [
      JSON.stringify({ type: 'session_meta', payload: {} }),
      record('resp-1', 100, 40, 10, 110),
      record('resp-1', 100, 40, 10, 110), // 文件内重复 response_id
      record('resp-2', 50, 0, 5, 55)
    ].join('\n') + '\n'
  );
  // 跨文件重复：resp-2 已在 A 中出现，B 中的同 id 记录不计；resp-3 是新记录。
  await fs.writeFile(fileB, [record('resp-2', 999, 999, 999, 999), record('resp-3', 7, 0, 3, 10)].join('\n') + '\n');

  // 固定整秒 mtime，避免 Windows 上 Date 截断亚毫秒导致回写后 mtimeMs 不相等。
  const fixedTime = new Date('2026-12-22T00:00:00.000Z');
  await fs.utimes(fileA, fixedTime, fixedTime);

  const cache = new Map();
  const first = await collectCodexUsage({ home, cache });
  assert.equal(first.files, 2);
  assert.equal(first.records, 3);
  assert.deepEqual(first.tokens, { input: 157, cached: 40, cacheWrite: 0, output: 18, total: 175 });
  assert.equal(cache.size, 2);
  assert.equal(cache.get(fileA).entries.length, 3, '缓存只保留 token_usage_record 紧凑条目');

  // 保持大小不变、恢复 mtime：按 {size, mtimeMs} 视为未变化，应复用缓存（不能读到 900/1000）。
  const originalStat = await fs.stat(fileA);
  const original = await fs.readFile(fileA, 'utf8');
  const rewritten = original.replace(record('resp-2', 50, 0, 5, 55), record('resp-2', 50, 0, 5, 55).replace('"input_tokens":50', '"input_tokens":90'));
  assert.equal(Buffer.byteLength(rewritten), Buffer.byteLength(original), '夹具需保持字节长度一致');
  await fs.writeFile(fileA, rewritten);
  await fs.utimes(fileA, fixedTime, fixedTime);
  assert.equal((await fs.stat(fileA)).mtimeMs, originalStat.mtimeMs, '夹具需恢复出完全相同的 mtimeMs');
  const hit = await collectCodexUsage({ home, cache });
  assert.deepEqual(hit.tokens, first.tokens, 'stat 未变化时必须复用缓存聚合');

  // mtime 变化（模拟追加/改写）→ 该文件重扫，其它文件仍走缓存。
  await fs.utimes(fileA, new Date(fixedTime.getTime() + 5000), new Date(fixedTime.getTime() + 5000));
  const refreshed = await collectCodexUsage({ home, cache });
  assert.equal(refreshed.records, 3);
  assert.equal(refreshed.tokens.input, 197, 'A 中 resp-2 的新值 90 应生效');
  assert.equal(cache.size, 2);

  // 新文件 + 内容增长 → 新 response_id 计入。
  await fs.appendFile(fileB, '\n' + record('resp-4', 1, 0, 1, 2) + '\n');
  const grown = await collectCodexUsage({ home, cache });
  assert.equal(grown.records, 4);
  assert.equal(grown.tokens.input, 198);
  assert.equal(grown.tokens.total, 177);
});

test('R4 增量缓存：容量上限 600，超出时淘汰最旧条目', async (t) => {
  const home = await tempDir('quota-board-r4-cap-');
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const dir = path.join(home, '.codex', 'sessions');
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, 'x.jsonl'), record('r1', 1, 0, 1, 2) + '\n');
  const cache = new Map();
  for (let i = 0; i < 605; i += 1) cache.set('stale-' + i, { size: 0, mtimeMs: 0, entries: [] });
  const result = await collectCodexUsage({ home, cache });
  assert.equal(result.records, 1);
  assert.ok(cache.size <= 600, '缓存不得超过 600 条，实际 ' + cache.size);
  assert.equal(cache.has('stale-0'), false, '最旧条目应先被淘汰');
  assert.equal(cache.has(path.join(dir, 'x.jsonl')), true);
  clearCodexUsageCache();
});

// ───────────────────────── 2) /api/quota 失败负缓存 ─────────────────────────

async function makeRelayDataDir(relayUrl) {
  const dir = await tempDir('quota-board-r4-relay-');
  await fs.writeFile(
    path.join(dir, 'config.json'),
    JSON.stringify({
      port: 0,
      refreshSeconds: 10,
      providers: {
        codex: { enabled: false },
        opencodeGo: { enabled: false },
        deepseekPlatform: { enabled: false },
        antigravity: { enabled: false },
        geminiWeb: { enabled: false },
        relays: [
          {
            id: 'relay-mock',
            name: 'mock',
            type: 'generic',
            baseUrl: relayUrl,
            url: relayUrl,
            extract: { remaining: 'remaining', limit: 'total', spend: 'used', unit: 'USD' },
            unit: 'USD',
            tokenRef: 'MOCK_TOKEN'
          }
        ]
      }
    })
  );
  await fs.writeFile(path.join(dir, 'secrets.json'), JSON.stringify({ MOCK_TOKEN: 'mock-token' }));
  return dir;
}

test('R4 负缓存：失败 provider 5 分钟内不重打上游；force=true 与 TTL 到期后重试；成功不缓存', async (t) => {
  let hits = 0;
  let mode = 500;
  const upstream = http.createServer((req, res) => {
    hits += 1;
    if (mode === 500) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end('{}');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ remaining: 10, total: 20, used: 10 }));
  });
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const dataDir = await makeRelayDataDir('http://127.0.0.1:' + upstream.address().port);
  process.env.QUOTA_BOARD_ALLOW_PRIVATE_RELAY = '1';
  const app = await startServer({ dataDir, env: { PORT: '0', QUOTA_BOARD_DISABLE_ARCHIVER: '1' } });
  t.after(async () => {
    await app.close();
    await new Promise((resolve) => upstream.close(resolve));
    delete process.env.QUOTA_BOARD_ALLOW_PRIVATE_RELAY;
    await fs.rm(dataDir, { recursive: true, force: true });
  });

  let fakeNow = Date.now();
  t.mock.method(Date, 'now', () => fakeNow);
  const card = (body) => body.providers.find((provider) => provider.id === 'relay-mock');

  const first = await jsonFetch(app.url + '/api/quota');
  assert.equal(first.status, 200);
  assert.equal(card(first.body).status, 'error');
  assert.equal(hits, 1);
  const h1 = hits;

  // 快照 10s TTL 过期，但失败负缓存（5 分钟）仍有效 → 不打上游，仍返回 error 卡。
  fakeNow += 11 * 1000;
  const second = await jsonFetch(app.url + '/api/quota');
  assert.equal(card(second.body).status, 'error');
  assert.equal(hits, h1, '负缓存命中时不应重打上游');

  fakeNow += 4 * 60 * 1000; // t0 + 4m11s < 5min
  const third = await jsonFetch(app.url + '/api/quota');
  assert.equal(card(third.body).status, 'error');
  assert.equal(hits, h1, '5 分钟内仍应命中负缓存');
  assert.equal(card(third.body).checkedAt, card(first.body).checkedAt, '命中时复用原检查时间');

  fakeNow += 60 * 1000; // t0 + 5m11s > 5min
  const fourth = await jsonFetch(app.url + '/api/quota');
  assert.equal(card(fourth.body).status, 'error');
  assert.equal(hits, h1 + 1, '负缓存到期后应重新尝试上游');
  const h2 = hits;

  // 成功结果不进入负缓存：force 立即重试成功，之后快照 TTL 到期仍会重新请求上游。
  mode = 200;
  fakeNow += 10 * 1000;
  const forced = await jsonFetch(app.url + '/api/quota?refresh=1');
  assert.equal(card(forced.body).status, 'ok');
  assert.equal(hits, h2 + 1);
  const h3 = hits;
  fakeNow += 11 * 1000;
  const afterOk = await jsonFetch(app.url + '/api/quota');
  assert.equal(card(afterOk.body).status, 'ok');
  assert.equal(hits, h3 + 1, '成功结果不能阻止下一次快照重建请求上游');

  // force=true 清空失败负缓存：再次失败后缓存，强制刷新应绕过并立即重试。
  mode = 500;
  fakeNow += 11 * 1000;
  const failedAgain = await jsonFetch(app.url + '/api/quota');
  assert.equal(card(failedAgain.body).status, 'error');
  const h4 = hits;
  fakeNow += 1000;
  const cachedFail = await jsonFetch(app.url + '/api/quota');
  assert.equal(card(cachedFail.body).status, 'error');
  assert.equal(hits, h4, '失败后新快照应走负缓存');
  fakeNow += 11 * 1000;
  await jsonFetch(app.url + '/api/quota?refresh=1');
  assert.equal(hits, h4 + 1, '?refresh=1 应绕过失败负缓存立即重试');
});

// ───────────────────────── 3) /api/daily single-flight ─────────────────────────

test('R4 single-flight：并发 /api/daily?refresh=1 只执行一轮采集并全部成功返回', async (t) => {
  const dataDir = await tempDir('quota-board-r4-daily-');
  const authPath = path.join(dataDir, 'codex-auth.json');
  await fs.writeFile(authPath, JSON.stringify({ auth_mode: 'chatgpt', tokens: { access_token: 'tok-test' } }));
  await fs.writeFile(
    path.join(dataDir, 'config.json'),
    JSON.stringify({
      port: 0,
      refreshSeconds: 10,
      providers: {
        codex: { enabled: false },
        opencodeGo: { enabled: false },
        deepseekPlatform: { enabled: false },
        antigravity: { enabled: false },
        geminiWeb: { enabled: false },
        relays: []
      }
    })
  );
  const app = await startServer({ dataDir, env: { PORT: '0', QUOTA_BOARD_DISABLE_ARCHIVER: '1' } });
  t.after(async () => {
    await app.close();
    await fs.rm(dataDir, { recursive: true, force: true });
  });

  let snapshotReads = 0;
  const realReadFile = fs.readFile.bind(fs);
  t.mock.method(fs, 'readFile', async (file, ...rest) => {
    if (String(file).endsWith('codex-daily.json')) {
      snapshotReads += 1;
      await new Promise((resolve) => setTimeout(resolve, 80));
    }
    return realReadFile(file, ...rest);
  });

  const responses = await Promise.all(
    Array.from({ length: 6 }, () => fetch(app.url + '/api/daily?refresh=1&days=30'))
  );
  for (const response of responses) {
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(Array.isArray(body.series), true);
    assert.equal(body.days, 30);
  }
  assert.equal(snapshotReads, 1, '并发请求应共用一轮 getDailyReport 重建，实际读取快照 ' + snapshotReads + ' 次');
});
