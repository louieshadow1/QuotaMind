import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  parseAgyUsageOutput,
  parseQuotaSamples,
  resolveAgyBinary,
  fetchAntigravityUsage,
  buildAgyUsageInvocation,
  collectAntigravityUsage,
  formatGooglePlanName,
  normalizeAntigravityModel,
  classifyAntigravityPool,
  readAntigravityLocalAccounts,
  inspectAntigravitySources
} from '../lib/antigravity.mjs';
import { UnconfiguredError } from '../lib/adapters.mjs';
import { startServer } from '../server.mjs';
import { byomRoute, createRouteLedger } from '../lib/antigravity-routes.mjs';
import { readByomBindings, resolveCodexByomAccount, resolveOpencodeByomSubscription } from '../lib/byom-bindings.mjs';
import { applyAntigravityDays, buildUsageReport } from '../lib/usage.mjs';

test('Antigravity: Windows 批处理 agy 通过 ComSpec 调用而非直接 execFile', () => {
  const inv = buildAgyUsageInvocation('C:\\Tools With Space\\agy.cmd', { platform: 'win32', comspec: 'C:\\Windows\\System32\\cmd.exe' });
  assert.equal(inv.command, 'C:\\Windows\\System32\\cmd.exe');
  assert.deepEqual(inv.args, ['/d', '/s', '/c', '""C:\\Tools With Space\\agy.cmd" usage --json"']);
  assert.equal(inv.options.windowsVerbatimArguments, true);

  const direct = buildAgyUsageInvocation('/usr/local/bin/agy', { platform: 'linux' });
  assert.equal(direct.command, '/usr/local/bin/agy');
  assert.deepEqual(direct.args, ['usage', '--json']);
  assert.deepEqual(direct.options, {});
});

test('Antigravity: fetchAntigravityUsage 对 .cmd 走 ComSpec 并解析结果', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qb-ag-cli-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const agyFile = path.join(dir, process.platform === 'win32' ? 'agy.cmd' : 'agy');
  await fs.writeFile(agyFile, 'stub', 'utf8');
  const fakeStdout = JSON.stringify({
    status: 'SUCCESS',
    data: {
      email: 'win@example.com',
      plan: 'Pro',
      groups: [{ id: 'gemini', buckets: [{ label: '5h', remaining_fraction: 0.8, reset_time: '2026-12-22T12:00:00Z' }] }]
    }
  });
  let seen = null;
  const fakeExec = async (command, args, options) => { seen = { command, args, options }; return { stdout: fakeStdout }; };
  const res = await fetchAntigravityUsage({
    home: dir,
    agyPath: agyFile,
    execFileImpl: fakeExec
  });
  assert.equal(res.source, 'agy-cli');
  assert.equal(res.account, 'win@example.com');
  assert.equal(res.pools[0].fiveHour.usedPercent, 20);
  if (process.platform === 'win32') {
    assert.match(seen.command, /cmd\.exe$/i);
    assert.equal(seen.options.windowsVerbatimArguments, true);
    assert.equal(seen.args[0], '/d');
    assert.match(seen.args[3], /usage --json/);
  } else {
    assert.equal(seen.command, agyFile);
    assert.deepEqual(seen.args, ['usage', '--json']);
  }
});

test('Antigravity: 解析官方 agy usage --json 输出', () => {
  const sample = JSON.stringify({
    status: 'SUCCESS',
    email: 'tester@example.com',
    groups: [
      {
        label: 'Gemini',
        buckets: [
          { label: '5h', remaining_fraction: 0.72, reset_time: '2026-12-22T12:00:00Z' },
          { label: '7d', remaining_fraction: 0.85, reset_time: '2026-12-29T00:00:00Z' }
        ]
      },
      {
        label: 'Claude / GPT',
        buckets: [
          { label: '5h', remaining_fraction: 1.0, reset_time: null }
        ]
      }
    ]
  });
  const res = parseAgyUsageOutput(sample, { now: Date.parse('2026-12-22T08:00:00Z') });
  assert.equal(res.kind, 'antigravity');
  assert.equal(res.status, 'ok');
  assert.equal(res.source, 'agy-cli');
  assert.equal(res.account, 'tester@example.com');
  assert.equal(res.windows.length, 3);
  assert.equal(res.windows[0].label, 'Gemini · 5 小时');
  assert.equal(res.windows[0].usedPercent, 28);
  assert.equal(res.windows[0].resetAt, '2026-12-22T12:00:00.000Z');
  assert.equal(res.windows[1].label, 'Gemini · 7 天');
  assert.equal(res.windows[1].usedPercent, 15);
  assert.equal(res.windows[2].label, 'Claude / GPT · 5 小时');
  assert.equal(res.windows[2].usedPercent, 0);
});

test('Antigravity: 解析本机 quota-samples.json，按最新账号与模型池取最新采样', () => {
  const now = Date.parse('2026-12-22T08:00:00Z');
  const samples = [
    {
      ts: now - 300_000,
      email: 'old@example.com',
      key: 'gemini',
      fiveHourPct: 20,
      fiveHourReset: '2026-12-22T10:00:00Z',
      weeklyPct: 50,
      weeklyReset: '2026-12-28T00:00:00Z'
    },
    {
      ts: now - 120_000,
      email: 'active@example.com',
      key: 'claude-gpt',
      fiveHourPct: 100,
      fiveHourReset: '',
      weeklyPct: 99,
      weeklyReset: ''
    },
    {
      ts: now - 120_000,
      email: 'active@example.com',
      key: 'gemini',
      fiveHourPct: 95,
      fiveHourReset: '2026-12-22T12:28:43Z',
      weeklyPct: 98,
      weeklyReset: '2026-12-29T07:28:43Z'
    },
    {
      ts: now - 30_000,
      email: 'active@example.com',
      key: 'gemini',
      fiveHourPct: 93,
      fiveHourReset: '2026-12-22T12:28:43Z',
      weeklyPct: 97,
      weeklyReset: '2026-12-29T07:28:43Z'
    }
  ];
  const res = parseQuotaSamples(samples, { now });
  assert.ok(res);
  assert.equal(res.kind, 'antigravity');
  assert.equal(res.source, 'local-samples');
  assert.equal(res.account, 'active@example.com');
  assert.equal(res.windows.length, 4);
  assert.deepEqual(
    res.windows.map((w) => [w.label, w.usedPercent]),
    [
      ['Gemini · 5 小时', 7],
      ['Gemini · 7 天', 3],
      ['Claude / GPT · 5 小时', 0],
      ['Claude / GPT · 7 天', 1]
    ]
  );
  assert.equal(res.windows[0].kind, 'custom');
  assert.equal(res.windows[0].resetAt, '2026-12-22T12:28:43.000Z');
});

test('Antigravity: 无 agy CLI 且无本地采样时抛 UnconfiguredError', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qb-ag-empty-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await assert.rejects(
    () =>
      fetchAntigravityUsage({
        home: dir,
        samplesPath: path.join(dir, 'missing.json'),
        agyPath: path.join(dir, 'missing-agy.exe'),
        env: {
          LOCALAPPDATA: path.join(dir, 'no-local-app-data'),
          APPDATA: path.join(dir, 'no-app-data'),
          PATH: ''
        }
      }),
    UnconfiguredError
  );
});

test('Antigravity: sidecar 缓存索引兜底汇总 Token 与 UTC+8 每日桶', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qb-ag-usage-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const indexPath = path.join(dir, 'sidecar-index.json');
  const ts1 = Math.floor(Date.parse('2026-12-22T07:30:00Z') / 1000); // UTC+8 -> 2026-12-22
  await fs.writeFile(
    indexPath,
    JSON.stringify({
      rev: 3,
      entries: {
        'conv-1.db': {
          c: [
            ['req-1', ts1, 0, 0, 1000, 5000, 300, 200, 100, 1, ''],
            ['req-2', ts1 + 60, 0, 0, 2000, 8000, 400, 300, 100, 1, '']
          ]
        }
      }
    }),
    'utf8'
  );
  const usage = await collectAntigravityUsage({
    home: dir,
    conversationsDir: path.join(dir, 'no-db'),
    sidecarIndexPath: indexPath,
    DatabaseSyncImpl: null
  });
  assert.equal(usage.source, 'local-cache');
  assert.equal(usage.sessions, 1);
  assert.equal(usage.requests, 2);
  assert.equal(usage.tokens.input, 3000);
  assert.equal(usage.tokens.cached, 13000);
  assert.equal(usage.tokens.output, 700);
  assert.equal(usage.tokens.total, 16700);
  assert.equal(usage.daily.get('2026-12-22'), 16700);
});

test('服务端：PUT /api/antigravity 开关校验、CSRF 防护与配额卡片联动', async (t) => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qb-ag-srv-'));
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
        relays: []
      }
    })
  );
  const app = await startServer({ dataDir, env: { PORT: '0', QUOTA_BOARD_DISABLE_ARCHIVER: '1' } });
  t.after(() => app.close());

  // 跨站 Origin 必须 403
  const csrfRes = await fetch(`${app.url}/api/antigravity`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
    body: JSON.stringify({ enabled: true })
  });
  assert.equal(csrfRes.status, 403);

  // 非 JSON 必须 415
  const mimeRes = await fetch(`${app.url}/api/antigravity`, {
    method: 'PUT',
    headers: { 'Content-Type': 'text/plain' },
    body: 'enabled=true'
  });
  assert.equal(mimeRes.status, 415);

  // 非布尔值 400
  const badRes = await fetch(`${app.url}/api/antigravity`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ enabled: 'yes' })
  });
  assert.equal(badRes.status, 400);

  // 启用成功并出现在 /api/quota 中
  const enableRes = await fetch(`${app.url}/api/antigravity`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ enabled: true })
  });
  assert.equal(enableRes.status, 200);
  const enableBody = await enableRes.json();
  assert.deepEqual(enableBody, { ok: true, enabled: true });

  const cfg = await (await fetch(`${app.url}/api/config`)).json();
  assert.equal(cfg.providers.antigravity.enabled, true);

  const quota = await (await fetch(`${app.url}/api/quota?refresh=1`)).json();
  const agCard = quota.providers.find((p) => p.kind === 'antigravity');
  assert.ok(agCard, '启用后 /api/quota 应包含 antigravity 卡片');

  // 关闭后不再出现在 /api/quota 中
  const disableRes = await fetch(`${app.url}/api/antigravity`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ enabled: false })
  });
  assert.equal(disableRes.status, 200);
  const quotaAfter = await (await fetch(`${app.url}/api/quota?refresh=1`)).json();
  assert.equal(quotaAfter.providers.find((p) => p.kind === 'antigravity'), undefined);
});

test('Antigravity: parseAgyUsageOutput 支持 command.data.groups、models 数组、3p-5h/3p-weekly 与 4 池并存', () => {
  const payload = JSON.stringify({
    status: 'SUCCESS',
    command: {
      data: {
        email: 'pro-user@example.com',
        plan: 'Google AI Ultra',
        groups: [
          {
            id: '3p',
            label: 'Third Party',
            models: ['Claude Opus 5.5', 'Claude Sonnet 5.5'],
            buckets: [
              { id: '3p-5h', remaining_fraction: 0.4, reset_time: '2026-12-22T13:00:00Z' },
              { id: '3p-weekly', remaining_fraction: 0.75, reset_time: '2026-12-29T00:00:00Z' }
            ]
          },
          {
            id: 'gemini-shared',
            buckets: [
              { id: 'gemini-5h', remaining_fraction: 0.85, reset_time: '2026-12-22T12:00:00Z' },
              { id: 'gemini-weekly', remaining_fraction: 0.92, reset_time: '2026-12-29T00:00:00Z' }
            ]
          },
          {
            id: 'gemini-carbon',
            buckets: [
              { id: 'carbon-5h', remaining_percent: 62, reset_time: '2026-12-22T11:30:00Z' }
            ]
          },
          {
            id: 'imagen-studio',
            label: 'Imagen 独立池',
            model_names: ['Imagen 4 Ultra'],
            buckets: [
              { id: 'imagen-daily', label: '每日', used_percent: 90, reset_time: '2026-12-23T00:00:00Z' }
            ]
          }
        ]
      }
    }
  });

  const res = parseAgyUsageOutput(payload, { now: Date.parse('2026-12-22T08:00:00Z') });
  assert.equal(res.account, 'pro-user@example.com');
  assert.equal(res.plan, 'Google AI Ultra');
  assert.equal(res.windows.length, 6);
  assert.equal(res.pools.length, 4);

  assert.deepEqual(
    res.pools.map((p) => p.id),
    ['gemini', 'gemini-carbon', 'claude-gpt', 'imagen-studio']
  );

  const gemini = res.pools[0];
  assert.equal(gemini.label, 'Gemini 共享池');
  assert.equal(gemini.modelsInferred, true);
  assert.ok(gemini.models.includes('Gemini Neon'));
  assert.equal(gemini.fiveHour.remainingPercent, 85);
  assert.equal(gemini.weekly.remainingPercent, 92);
  assert.equal(gemini.lowestRemainingPercent, 85);

  const claude = res.pools[2];
  assert.equal(claude.label, 'Claude / 第三方池');
  assert.equal(claude.modelsInferred, false);
  assert.deepEqual(claude.models, ['Claude Opus 5.5', 'Claude Sonnet 5.5']);
  assert.equal(claude.fiveHour.remainingPercent, 40);
  assert.equal(claude.weekly.remainingPercent, 75);
  assert.equal(claude.lowestRemainingPercent, 40);

  const custom = res.pools[3];
  assert.equal(custom.label, 'Imagen 独立池');
  assert.equal(custom.modelsInferred, false);
  assert.deepEqual(custom.models, ['Imagen 4 Ultra']);
  assert.equal(custom.extraWindows.length, 1);
  assert.equal(custom.extraWindows[0].remainingPercent, 10);
  assert.equal(custom.lowestRemainingPercent, 10);
});

test('Antigravity: parseQuotaSamples 支持多算力池与动态自定义池并输出 pools 与兼容 windows', () => {
  const now = Date.parse('2026-12-22T08:00:00Z');
  const samples = [
    {
      ts: now - 10_000,
      email: 'multi@example.com',
      plan: 'Pro',
      key: 'gemini',
      fiveHourPct: 80,
      fiveHourReset: '2026-12-22T12:00:00Z',
      weeklyPct: 90,
      weeklyReset: '2026-12-29T00:00:00Z'
    },
    {
      ts: now - 8_000,
      email: 'multi@example.com',
      key: 'gemini-carbon',
      fiveHourPct: 55,
      fiveHourReset: '2026-12-22T11:00:00Z',
      weeklyPct: 70,
      weeklyReset: '2026-12-29T00:00:00Z'
    },
    {
      ts: now - 6_000,
      email: 'multi@example.com',
      key: 'claude-gpt',
      fiveHourPct: 12,
      fiveHourReset: '2026-12-22T10:00:00Z',
      weeklyPct: 45,
      weeklyReset: '2026-12-29T00:00:00Z'
    },
    {
      ts: now - 4_000,
      email: 'multi@example.com',
      key: 'veo-video',
      poolLabel: 'Veo 视频池',
      models: ['Veo 3'],
      fiveHourPct: 100,
      weeklyPct: 60
    }
  ];

  const res = parseQuotaSamples(samples, { now });
  assert.ok(res);
  assert.equal(res.plan, 'Pro');
  assert.equal(res.pools.length, 4);
  assert.equal(res.windows.length, 8);

  assert.deepEqual(
    res.pools.map((p) => p.id),
    ['gemini', 'gemini-carbon', 'claude-gpt', 'veo-video']
  );

  assert.equal(res.pools[0].modelsInferred, true);
  assert.equal(res.pools[0].lowestRemainingPercent, 80);
  assert.equal(res.pools[1].label, 'Gemini Carbon 池');
  assert.equal(res.pools[1].lowestRemainingPercent, 55);
  assert.equal(res.pools[2].label, 'Claude / 第三方池');
  assert.equal(res.pools[2].lowestRemainingPercent, 12);
  assert.equal(res.pools[3].label, 'Veo 视频池');
  assert.equal(res.pools[3].modelsInferred, false);
  assert.deepEqual(res.pools[3].models, ['Veo 3']);
  assert.equal(res.pools[3].lowestRemainingPercent, 60);

  assert.equal(res.windows[0].label, 'Gemini · 5 小时');
  assert.equal(res.windows[4].label, 'Claude / GPT · 5 小时');
  assert.equal(res.windows[6].label, 'Veo 视频池 · 5 小时');
});

test('Antigravity: resolveAgyBinary 支持扫描 env.PATH 查找 agy 可执行文件', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qb-ag-path-'));
  const emptyHome = await fs.mkdtemp(path.join(os.tmpdir(), 'qb-ag-home-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  t.after(() => fs.rm(emptyHome, { recursive: true, force: true }));

  const binName = process.platform === 'win32' ? 'agy.cmd' : 'agy';
  const binPath = path.join(dir, binName);
  await fs.writeFile(binPath, 'echo ok\n', 'utf8');

  const found = resolveAgyBinary({
    home: emptyHome,
    env: {
      LOCALAPPDATA: path.join(emptyHome, 'Local'),
      APPDATA: path.join(emptyHome, 'Roaming'),
      PATH: dir
    }
  });
  assert.equal(found, binPath);
});

function encodeVarint(num) {
  const bytes = [];
  let n = num;
  do {
    let b = n & 0x7f;
    n = Math.floor(n / 128);
    if (n > 0) b |= 0x80;
    bytes.push(b);
  } while (n > 0);
  return Buffer.from(bytes);
}

function pbFieldVarint(fieldNum, val) {
  return Buffer.concat([encodeVarint((fieldNum << 3) | 0), encodeVarint(val)]);
}

function pbFieldBytes(fieldNum, buf) {
  const data = Buffer.isBuffer(buf) ? buf : Buffer.from(buf, 'utf8');
  return Buffer.concat([encodeVarint((fieldNum << 3) | 2), encodeVarint(data.length), data]);
}

function makeGenMetadataBuf({ input, output, cacheWrite = 0, cached = 0, stepIdx = 0, clientLabel = '', responseVer = '' }) {
  const usage = Buffer.concat([
    pbFieldVarint(2, input),
    pbFieldVarint(3, output),
    pbFieldVarint(4, cacheWrite),
    pbFieldVarint(5, cached)
  ]);
  const chatParts = [pbFieldBytes(4, usage)];
  if (responseVer) chatParts.push(pbFieldBytes(19, responseVer));
  if (clientLabel) chatParts.push(pbFieldBytes(21, clientLabel));
  const chat = Buffer.concat(chatParts);
  return Buffer.concat([pbFieldBytes(1, chat), pbFieldVarint(2, stepIdx)]);
}

test('BYOM 只认实际 provider，计入缓存并按事件去重，快照不含事件 id', () => {
  for (const invalid of ['', 1, null, 'opencode-go/', 'chatgpt-sub/ ', 'xchatgpt-sub/test',
    'opencode-go-2/x', 'opencode-go/a b', 'GPT-6.3-Astra', 'gpt-6.2-sol', 'gemini-4', 'claude-opus']) {
    assert.equal(byomRoute(invalid), null);
  }
  assert.equal(byomRoute(' opencode-go/x/y '), 'opencode');
  assert.equal(byomRoute('chatgpt-sub/gpt-6.3-astra'), 'codex');
  const ledger = createRouteLedger();
  const args = ['chatgpt-sub/gpt', 'private-1', '2026-12-26', { input: 1, cached: 2, cacheWrite: 3, output: 4, total: 101 }];
  assert.equal(ledger.record(...args.slice(0, 3)), true);
  assert.equal(ledger.snapshot().codex.requests, 0);
  assert.equal(ledger.record(...args), true);
  const a = ledger.snapshot();
  ledger.record(...args);
  ledger.record(args[0], 'private-2', args[2], args[3]);
  ledger.record(args[0], 'private-3', '2026-02-30', args[3]);
  ledger.record(args[0], 'private-4', args[2], { input: -1 });
  ledger.record(args[0], 'private-5', args[2], { cached: Number.MAX_SAFE_INTEGER });
  assert.equal(a.codex.tokens.total, 10);
  const b = ledger.snapshot();
  assert.equal(b.codex.tokens.total, 20);
  assert.equal(b.codex.requests, 2);
  assert.deepEqual(b.codex.models, [{ model: 'gpt', requests: 2, total: 20 }]);
  assert.equal(JSON.stringify(b).includes('private-'), false);
});

test('BYOM 实际版本优先，跨日与桌面/CLI/缓存去重，不串 Google 账号与池', async (t) => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'qb-ag-routes-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const desktop = path.join(home, '.gemini/antigravity/conversations');
  const cli = path.join(home, '.gemini/antigravity-cli/conversations');
  for (const dir of [desktop, cli]) {
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'mixed.db'), '');
  }
  const only = path.join(cli, 'routed.db');
  await fs.writeFile(only, '');
  const start = Date.parse('2026-12-25T15:59:59Z');
  const timelinePath = path.join(home, 'timeline.json');
  const sidecarIndexPath = path.join(home, 'cache.json');
  await fs.writeFile(timelinePath, JSON.stringify([{ email: 'test@example.com', sinceMs: start - 500 }]));
  await fs.writeFile(sidecarIndexPath, JSON.stringify({ entries: { [only]: { c: [['id', start / 1000, 0, 0, 90, 0, 1]] } } }));
  const gen = (idx, responseVer, clientLabel) => ({ idx, data: makeGenMetadataBuf({
    input: 3, output: 1, cached: 4, cacheWrite: 2, clientLabel, responseVer, stepIdx: idx
  }) });
  class FakeDb {
    constructor(file, options) { assert.equal(options.readOnly, true); this.file = file; }
    prepare(sql) {
      if (sql.includes('sqlite_master')) return { all: () => [{ name: 'gen_metadata' }, { name: 'steps' }] };
      if (sql.includes('FROM steps')) return { all: () => [0, 1, 2].map(idx =>
        ({ idx, metadata: makeStepMetaBuf(start + idx * 1000) })) };
      if (sql.includes('FROM gen_metadata')) return { all: () => this.file === only
        ? [gen(1, 'chatgpt-sub/gpt-6.2-sol', 'Gemini')]
        : [gen(0, 'opencode-go/deepseek', 'Claude'), gen(1, 'gemini-4-neon', 'GPT'),
          gen(2, '', 'chatgpt-sub/fake')] };
      throw Error('unexpected query');
    }
    close() {}
  }
  const data = await collectAntigravityUsage({ home, timelinePath, sidecarIndexPath, DatabaseSyncImpl: FakeDb });
  assert.deepEqual(data.byom.codex.daily, { '2026-12-26': 10 });
  assert.deepEqual(data.byom.opencode.daily, { '2026-12-25': 10 });
  assert.equal(data.requests, 2);
  assert.equal(data.sessions, 1);
  assert.equal(data.tokens.total, 20);
  assert.equal(data.byAccount[0].tokens.total, 20);
  assert.equal(data.models.reduce((n, x) => n + x.total, 0), 20);
  assert.equal(Object.values(data.byPool).reduce((n, x) => n + x.total, 0), 20);
  assert.deepEqual(Object.fromEntries(data.daily), { '2026-12-26': 20 });
});

test('BYOM 账户累计和快照优先，Go 同名订阅独立，旧混记只在展示时拆分', () => {
  const tokens = n => ({ input: n, cached: 0, cacheWrite: 0, output: 0, total: n });
  const date = '2026-12-26';
  const ledger = createRouteLedger();
  ledger.record('chatgpt-sub/a', 'a', date, tokens(10));
  ledger.record('opencode-go/b', 'b', date, tokens(20));
  const go = { tokens: tokens(40), costCny: 1, sessions: 2 };
  const request = {
    codex: { tokens: tokens(5), records: 1 },
    dsh: { deepseek: { tokens: tokens(0) }, opencodeGo: { ...go, providers: { 'opencode-go': go } } },
    opencodeSubscriptions: [{ id: 'real', name: 'Example', provider: 'opencode-go' }],
    antigravity: { tokens: tokens(30), daily: new Map([[date, 30]]), byom: ledger.snapshot() },
    antigravityArchive: { tokens: 67, days: 2 },
    codexArchive: { days: { [date]: { antigravityTokens: 60 }, '2026-12-20': { antigravityTokens: 7 } } }
  };
  const local = buildUsageReport(request);
  const get = (r, id) => r.channels.find(x => x.id === id);
  assert.equal(get(local, 'codex').tokens.total, 15);
  assert.equal(get(local, 'codex').byom.includedInLocal, true);
  assert.equal(get(local, 'antigravity').tokens.total, 37);
  assert.equal(get(local, 'opencode').tokens.total, 60);
  assert.deepEqual(get(local, 'opencode').subs.map(s => s.tokens.total), [40]);
  assert.equal(get(local, 'opencode').byom.tokens.total, 20);
  assert.equal(get(local, 'opencode').costCny, 1);
  assert.equal(local.totalTokens, 112);
  assert.equal(buildUsageReport(request).totalTokens, 112);
  assert.equal(request.antigravityArchive.tokens, 67);
  for (const codexOfficial of [{ accounts: [{ id: 'x', lifetimeTokens: 100 }] }, { failed: [{ accountId: 'x' }] }]) {
    const actual = buildUsageReport({ ...request, codexOfficial,
      codexArchive: { ...request.codexArchive, lifetime: { x: { lifetime: 100 } } } });
    assert.equal(get(actual, 'codex').tokens.total, 100);
    assert.equal(get(actual, 'codex').byom.includedInLocal, false);
    assert.equal(get(actual, 'codex').byom.tokens.total, 10);
    assert.equal(actual.totalTokens, 197);
  }
});

test('每日展示重放、独立历史及 Codex 迟到不重复叠加', () => {
  const date = '2026-12-26';
  const routes = { native: { [date]: 7 }, opencode: { [date]: 3 }, codex: { [date]: 5 } };
  const src = { date, codexTokens: 0, opencodeTokens: 11, opencodeByProvider: { go: 11 }, antigravityTokens: 14 };
  const day = { ...src };
  applyAntigravityDays([day], routes);
  applyAntigravityDays([day], routes);
  assert.deepEqual([day.codexTokens, day.opencodeTokens, day.antigravityTokens], [5, 14, 7]);
  assert.equal(day.codexByomLocal, true);
  assert.deepEqual(src.opencodeByProvider, { go: 11 });
  const official = { ...src, codexTokens: 90, antigravityTokens: 23 };
  applyAntigravityDays([official], routes);
  assert.deepEqual([official.codexTokens, official.opencodeTokens, official.antigravityTokens], [90, 14, 23]);
  assert.equal(official.codexByomLocal, false);
});

test('BYOM deduplicates routed usage and corrects daily totals', () => {
  const date = '2026-12-26';
  const ledger = createRouteLedger();
  const events = [
    ['chatgpt-sub/gpt-6.3-astra', 1, 130, true],
    ['opencode-go/deepseek', 2, 230, true],
    ['gemini-4-neon', 3, 170, false],
    ['chatgpt-sub/gpt-6.2-sol', 4, 90, true],
    ['opencode-go/deepseek', 2, 230, true],
    ['gpt-shared', 5, 70, false],
  ];

  let nativeTokens = 0;
  for (const [model, id, tokens, expectedRouted] of events) {
    const routed = ledger.record(model, String(id), date, { input: tokens });
    assert.equal(routed, expectedRouted, `${model} (${id})`);
    if (routed === false) nativeTokens += tokens;
  }

  const { codex, opencode } = ledger.snapshot();
  assert.deepEqual([codex.requests, codex.tokens.total, codex.daily[date]], [2, 220, 220]);
  assert.deepEqual([opencode.requests, opencode.tokens.total, opencode.daily[date]], [1, 230, 230]);
  assert.equal(nativeTokens, 240);

  const day = { date, codexTokens: 900, opencodeTokens: 400, antigravityTokens: 690 };
  assert.equal(codex.tokens.total + opencode.tokens.total + nativeTokens, day.antigravityTokens);

  applyAntigravityDays([day], {
    native: { [date]: nativeTokens },
    codex: codex.daily,
    opencode: opencode.daily,
  });

  assert.deepEqual([day.codexTokens, day.opencodeTokens, day.antigravityTokens], [900, 630, 240]);
  assert.equal(day.codexTokens + day.opencodeTokens + day.antigravityTokens, 1770);
});

function makeStepMetaBuf(ms) {
  const sec = Math.floor(ms / 1000);
  const nanos = (ms % 1000) * 1e6;
  const ts = Buffer.concat([pbFieldVarint(1, sec), pbFieldVarint(2, nanos)]);
  return pbFieldBytes(1, ts);
}

test('Antigravity: formatGooglePlanName、normalizeAntigravityModel 与 classifyAntigravityPool', () => {
  assert.equal(formatGooglePlanName('pro'), 'Google AI Pro');
  assert.equal(formatGooglePlanName('ULTRA'), 'Google AI Ultra');
  assert.equal(formatGooglePlanName('free'), 'Gemini 免费版');
  assert.equal(formatGooglePlanName('user@example.com', 'pro'), 'Google AI Pro');
  assert.equal(formatGooglePlanName('antigravity', 'ultra'), 'Google AI Ultra');
  assert.equal(formatGooglePlanName('user@example.com', null), null);
  assert.equal(formatGooglePlanName('', null), null);
  assert.equal(formatGooglePlanName('Custom Tier'), 'Custom Tier');

  assert.equal(normalizeAntigravityModel('Gemini Neon (High)', 'gemini-4-neon'), 'Gemini Neon');
  assert.equal(normalizeAntigravityModel('', 'gemini-4-carbon'), 'Gemini Carbon');
  assert.equal(normalizeAntigravityModel('Gemini Helium (Extra High)', 'gemini-4-helium'), 'Gemini Helium');
  assert.equal(normalizeAntigravityModel('Gemini Hydrogen (Low)', 'gemini-4-hydrogen'), 'Gemini Hydrogen');
  assert.equal(normalizeAntigravityModel('Orchestrator (Neon) (Medium)', 'orchestrator-neon'), 'Orchestrator (Neon)');
  assert.equal(normalizeAntigravityModel('Orchestrator (Carbon)', ''), 'Orchestrator (Carbon)');
  assert.equal(normalizeAntigravityModel('Orchestrator v2', ''), 'Orchestrator');
  assert.equal(normalizeAntigravityModel('Gemini Carbon (Medium)', 'gemini-4-neon'), 'Gemini Neon');
  assert.equal(normalizeAntigravityModel('Claude Opus 5.5 (High)', 'claude-opus-5-5'), 'Claude Opus 5.5');
  assert.equal(normalizeAntigravityModel('Claude Sonnet 5.5 (Medium)', 'claude-sonnet-5-5'), 'Claude Sonnet 5.5');
  assert.equal(normalizeAntigravityModel('', ''), '');

  assert.equal(classifyAntigravityPool('Gemini Neon', 'gemini-4-neon'), 'gemini');
  assert.equal(classifyAntigravityPool('Orchestrator (Carbon)', 'orchestrator-carbon'), 'gemini');
  assert.equal(classifyAntigravityPool('Claude Opus 5.5', 'claude-opus-5-5'), 'claude-gpt');
  assert.equal(classifyAntigravityPool('GPT-OSS 120B', 'gpt-120b'), 'claude-gpt');
  assert.equal(classifyAntigravityPool('DeepSeek V3', 'openrouter/deepseek'), 'other');
  assert.equal(classifyAntigravityPool('Gateway Model', 'ag-mp-custom'), 'other');
  assert.equal(classifyAntigravityPool('Ext Model', 'ag-ext-foo'), 'other');
});

test('Antigravity: parseQuotaSamples 输出多账号 accounts 并隔离各池数据', () => {
  const now = Date.parse('2026-12-22T08:00:00Z');
  const samples = [
    { ts: now - 200_000, email: 'first@example.com', plan: 'ultra', key: 'gemini', fiveHourPct: 40, weeklyPct: 60 },
    { ts: now - 50_000, email: 'second@example.com', plan: 'pro', key: 'gemini', fiveHourPct: 90, weeklyPct: 95 },
    { ts: now - 40_000, email: 'second@example.com', key: 'claude-gpt', fiveHourPct: 80, weeklyPct: 88 }
  ];
  const res = parseQuotaSamples(samples, { now });
  assert.equal(res.account, 'second@example.com');
  assert.equal(res.planName, 'Google AI Pro');
  assert.equal(res.accounts.length, 2);
  assert.equal(res.accounts[0].email, 'second@example.com');
  assert.equal(res.accounts[0].active, true);
  assert.equal(res.accounts[0].pools.length, 2);
  assert.equal(res.accounts[1].email, 'first@example.com');
  assert.equal(res.accounts[1].active, false);
  assert.equal(res.accounts[1].planName, 'Google AI Ultra');
  assert.equal(res.accounts[1].pools.length, 1);
  assert.equal(res.accounts[1].pools[0].fiveHour.remainingPercent, 40);
});

test('Antigravity: collectAntigravityUsage 通过 Fake DatabaseSync 统计模型、池与 timeline 归因', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qb-ag-sqlite-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const convDir = path.join(dir, 'conversations');
  await fs.mkdir(convDir);
  await fs.writeFile(path.join(convDir, 'conv-a.db'), '');
  const t1 = Date.parse('2026-12-20T04:00:00Z');
  const t2 = Date.parse('2026-12-22T04:00:00Z');
  const timelinePath = path.join(dir, 'account-timeline.json');
  await fs.writeFile(
    timelinePath,
    JSON.stringify([
      { email: 'alpha@example.com', sinceMs: t1 - 60_000 },
      { email: 'beta@example.com', sinceMs: t2 - 60_000 }
    ])
  );

  class FakeDb {
    constructor() {}
    prepare(sql) {
      if (sql.includes('sqlite_master')) {
        return { all: () => [{ name: 'gen_metadata' }, { name: 'steps' }] };
      }
      if (sql.includes('FROM steps')) {
        return {
          all: () => [
            { idx: 1, metadata: makeStepMetaBuf(t1) },
            { idx: 2, metadata: makeStepMetaBuf(t2) }
          ]
        };
      }
      if (sql.includes('FROM gen_metadata')) {
        return {
          all: () => [
            {
              idx: 0,
              data: makeGenMetadataBuf({
                input: 100,
                output: 50,
                cached: 200,
                stepIdx: 1,
                clientLabel: 'Gemini Neon (High)',
                responseVer: 'gemini-4-neon'
              })
            },
            {
              idx: 1,
              data: makeGenMetadataBuf({
                input: 300,
                output: 100,
                cacheWrite: 50,
                stepIdx: 2,
                clientLabel: 'Claude Opus 5.5 (Medium)',
                responseVer: 'claude-opus-5-5'
              })
            }
          ]
        };
      }
      return { all: () => [] };
    }
    close() {}
  }

  const usage = await collectAntigravityUsage({
    home: dir,
    conversationsDir: convDir,
    sidecarIndexPath: path.join(dir, 'missing-index.json'),
    timelinePath,
    DatabaseSyncImpl: FakeDb
  });
  assert.equal(usage.source, 'local-sqlite');
  assert.equal(usage.tokens.total, 800);
  assert.equal(usage.models.length, 2);
  assert.equal(usage.models[0].model, 'Claude Opus 5.5');
  assert.equal(usage.models[0].total, 450);
  assert.equal(usage.models[1].model, 'Gemini Neon');
  assert.equal(usage.models[1].total, 350);
  assert.equal(usage.byPool.gemini.total, 350);
  assert.equal(usage.byPool['claude-gpt'].total, 450);
  assert.equal(usage.byPool.other.total, 0);
  assert.equal(usage.byAccount.length, 2);
  assert.equal(usage.byAccount[0].email, 'beta@example.com');
  assert.equal(usage.byAccount[0].tokens.total, 450);
  assert.equal(usage.byAccount[1].email, 'alpha@example.com');
  assert.equal(usage.byAccount[1].tokens.total, 350);
});

test('Antigravity: fetchAntigravityUsage 合并 CLI / samples / accounts.json / configured 并脱敏', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qb-ag-merge-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const samplesPath = path.join(dir, 'quota-samples.json');
  const accountsPath = path.join(dir, 'accounts.json');
  const agyFile = path.join(dir, process.platform === 'win32' ? 'agy.cmd' : 'agy');
  await fs.writeFile(agyFile, 'stub', 'utf8');
  const now = Date.parse('2026-12-22T08:00:00Z');
  await fs.writeFile(
    samplesPath,
    JSON.stringify([
      { ts: now - 60_000, email: 'sample@example.com', plan: 'pro', key: 'gemini', fiveHourPct: 70, weeklyPct: 80 }
    ])
  );
  await fs.writeFile(
    accountsPath,
    JSON.stringify({
      activeId: 'local-1',
      accounts: [
        {
          id: 'local-1',
          email: 'cached@example.com',
          planName: 'ultra',
          refreshToken: 'secret-never-return',
          passwordHash: 'hash-never-return',
          updatedAt: '2026-12-22T07:00:00Z',
          lastQuota: {
            groups: [{ id: 'gemini', buckets: [{ label: '5h', remaining_fraction: 0.5 }] }]
          }
        }
      ]
    })
  );

  const localOnly = await readAntigravityLocalAccounts({ home: dir, accountsPath });
  assert.equal(localOnly.length, 1);
  assert.ok(!JSON.stringify(localOnly).includes('secret-never-return'));
  assert.ok(!JSON.stringify(localOnly).includes('hash-never-return'));

  const fakeStdout = JSON.stringify({
    status: 'SUCCESS',
    data: {
      email: 'cli@example.com',
      plan: 'cli@example.com',
      groups: [{ id: 'gemini', buckets: [{ label: '5h', remaining_fraction: 0.9 }] }]
    }
  });
  const res = await fetchAntigravityUsage({
    home: dir,
    agyPath: agyFile,
    samplesPath,
    accountsPath,
    fallbackPlan: 'pro',
    configuredAccounts: [
      { id: 'ag-cfg-1', name: '备用号', email: 'planned@example.com', plan: 'free' },
      { id: 'ag-cfg-2', name: 'CLI 主号别名', email: 'cli@example.com', plan: 'ultra' }
    ],
    execFileImpl: async () => ({ stdout: fakeStdout }),
    now
  });
  assert.equal(res.planName, 'Google AI Pro');
  assert.ok(!res.planName.includes('@'));
  assert.equal(res.accounts.length, 4);
  assert.equal(res.accounts[0].email, 'cli@example.com');
  assert.equal(res.accounts[0].active, true);
  assert.equal(res.accounts[0].name, 'CLI 主号别名');
  assert.ok(res.accounts.some((a) => a.email === 'sample@example.com' && a.pools.length === 1 && !a.active));
  assert.ok(res.accounts.some((a) => a.email === 'cached@example.com' && a.pools.length === 1 && !a.active));
  assert.ok(res.accounts.some((a) => a.email === 'planned@example.com' && a.status === 'unconfigured'));
  assert.ok(!JSON.stringify(res).includes('secret-never-return'));

  const inspected = await inspectAntigravitySources({
    home: dir,
    agyPath: agyFile,
    samplesPath,
    accountsPath,
    conversationsDir: path.join(dir, 'no-conv')
  });
  assert.equal(inspected.hasSamples, true);
  assert.equal(inspected.discoveredAccounts.length, 2);
  assert.ok(!JSON.stringify(inspected).includes(dir));
});

test('服务端：Antigravity 多账号 CRUD 与 CSRF 防护', async (t) => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qb-ag-acc-srv-'));
  t.after(() => fs.rm(dataDir, { recursive: true, force: true }));
  await fs.writeFile(
    path.join(dataDir, 'config.json'),
    JSON.stringify({
      port: 0,
      providers: {
        codex: { enabled: false },
        opencodeGo: { enabled: false },
        deepseekPlatform: { enabled: false },
        antigravity: { enabled: true, accounts: [] },
        relays: []
      }
    })
  );
  const app = await startServer({ dataDir, env: { PORT: '0', QUOTA_BOARD_DISABLE_ARCHIVER: '1' } });
  t.after(() => app.close());

  const csrf = await fetch(`${app.url}/api/antigravity/accounts`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
    body: JSON.stringify({ name: '非法请求' })
  });
  assert.equal(csrf.status, 403);

  const createRes = await fetch(`${app.url}/api/antigravity/accounts`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: '工作号', email: 'work@example.com', plan: 'ultra' })
  });
  assert.equal(createRes.status, 201);
  const created = await createRes.json();
  assert.match(created.id, /^ag-[0-9a-f]{8}$/);

  const listRes = await (await fetch(`${app.url}/api/antigravity/accounts`)).json();
  assert.equal(listRes.accounts.length, 1);

  const updateRes = await fetch(`${app.url}/api/antigravity/accounts/${created.id}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: '主力工作号', plan: 'pro' })
  });
  assert.equal(updateRes.status, 200);
  const updated = await updateRes.json();
  assert.equal(updated.account.name, '主力工作号');
  assert.equal(updated.account.plan, 'pro');

  const delRes = await fetch(`${app.url}/api/antigravity/accounts/${created.id}`, { method: 'DELETE' });
  assert.equal(delRes.status, 200);
  const afterDel = await (await fetch(`${app.url}/api/antigravity/accounts`)).json();
  assert.equal(afterDel.accounts.length, 0);
});

test('Antigravity: primary 无 account 时回退合并到唯一活跃采样账号', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qb-ag-coalesce-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const agyFile = path.join(dir, process.platform === 'win32' ? 'agy.cmd' : 'agy');
  await fs.writeFile(agyFile, 'stub', 'utf8');
  const samplesPath = path.join(dir, 'quota-samples.json');
  const accountsPath = path.join(dir, 'accounts.json');
  const now = Date.parse('2026-12-22T08:00:00Z');
  await fs.writeFile(
    samplesPath,
    JSON.stringify([
      {
        ts: now - 30_000,
        email: 'only-active@example.com',
        plan: 'Pro',
        key: 'gemini',
        fiveHourPct: 72,
        fiveHourReset: '2026-12-22T12:00:00Z'
      }
    ]),
    'utf8'
  );
  await fs.writeFile(accountsPath, JSON.stringify({ accounts: [] }), 'utf8');
  const fakeStdout = JSON.stringify({
    status: 'SUCCESS',
    data: {
      groups: [{ id: 'gemini', buckets: [{ label: '5h', remaining_fraction: 0.85 }] }]
    }
  });
  const res = await fetchAntigravityUsage({
    home: dir,
    agyPath: agyFile,
    samplesPath,
    accountsPath,
    fallbackPlan: 'pro',
    execFileImpl: async () => ({ stdout: fakeStdout }),
    now
  });
  assert.equal(res.accounts.length, 1);
  assert.equal(res.accounts[0].source, 'agy-cli');
  assert.equal(res.accounts[0].email, 'only-active@example.com');
  assert.equal(res.accounts[0].active, true);
  assert.notEqual(res.accounts[0].id, 'ag:default');
});

test('BYOM 绑定文件读取、严格匹配与异常/重复回退', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qb-byom-bind-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));

  assert.equal(await readByomBindings(dir), null);
  assert.equal(await readByomBindings(null), null);

  const file = path.join(dir, 'byom-bindings.json');
  const valid = {
    version: 1,
    codex: { accountId: 'account-alpha' },
    opencode: { id: 'go-third', provider: 'opencode', keyRef: 'OPENCODE_GO_KEY_THIRD' }
  };
  await fs.writeFile(file, JSON.stringify(valid), 'utf8');
  const parsed = await readByomBindings(dir);
  assert.deepEqual(parsed, {
    codex: { accountId: 'account-alpha' },
    opencode: { id: 'go-third', provider: 'opencode', keyRef: 'OPENCODE_GO_KEY_THIRD' }
  });

  for (const invalid of ['{bad json', JSON.stringify({ version: 2, codex: { accountId: 'x' } }), JSON.stringify({ version: 1, codex: {}, opencode: {} })]) {
    await fs.writeFile(file, invalid, 'utf8');
    assert.equal(await readByomBindings(dir), null);
  }

  const accounts = [{ id: 'account-alpha', displayName: 'Alpha' }];
  assert.equal(resolveCodexByomAccount(parsed, accounts)?.displayName, 'Alpha');
  assert.equal(resolveCodexByomAccount(parsed, [...accounts, { id: 'account-alpha' }]), null);
  assert.equal(resolveCodexByomAccount(parsed, [{ id: 'other' }]), null);
  assert.equal(resolveCodexByomAccount(parsed, [{ id: 'account-alpha', orphan: true }].filter((account) => !account?.orphan)), null);

  const subs = [
    { id: 'opencode-go', provider: 'opencode-go', keyRef: 'K1' },
    { id: 'go-third', provider: 'opencode', keyRef: 'OPENCODE_GO_KEY_THIRD' }
  ];
  assert.equal(resolveOpencodeByomSubscription(parsed, subs)?.id, 'go-third');
  assert.equal(resolveOpencodeByomSubscription(parsed, [{ id: 'go-third', provider: 'opencode', keyRef: 'DIFFERENT' }]), null);
  assert.equal(resolveOpencodeByomSubscription(parsed, [...subs, { id: 'dup', provider: 'opencode', keyRef: 'K2' }]), null);
});

test('BYOM 绑定后 Codex 归 Alpha 不双加，Go 归 Team C 订阅只加一次且不泄露 keyRef', () => {
  const tokens = n => ({ input: n, cached: 0, cacheWrite: 0, output: 0, total: n });
  const date = '2026-12-26';
  const accountId = 'account-alpha';
  const ledger = createRouteLedger();
  ledger.record('chatgpt-sub/gpt-6.2-sol', 'c1', date, tokens(220));
  ledger.record('opencode-go/deepseek-v4.1-flash', 'g1', date, tokens(230));
  const go = { tokens: tokens(3100), costCny: 1, sessions: 2 };
  const subs = [
    { id: 'go-first', provider: 'opencode-go', keyRef: 'OPENCODE_GO_KEY_FIRST' },
    { id: 'go-second', provider: 'opencode-test-b', keyRef: 'OPENCODE_GO_KEY_SECOND' },
    { id: 'go-third', provider: 'opencode', keyRef: 'OPENCODE_GO_KEY_THIRD', name: 'Team C' }
  ];
  const build = byomBindings => buildUsageReport({
    codex: { tokens: tokens(10), records: 1 },
    codexOfficial: { accounts: [
      { id: accountId, displayName: 'Alpha', lifetimeTokens: 5000 },
      { id: 'other-acc', displayName: 'Beta', lifetimeTokens: 9000 }
    ] },
    dsh: {
      deepseek: { tokens: tokens(0) },
      opencodeGo: {
        ...go,
        providers: {
          'opencode-go': { tokens: tokens(5000), costCny: 0, sessions: 1 },
          'opencode-test-b': { tokens: tokens(2500), costCny: 0, sessions: 1 },
          opencode: { ...go, providers: undefined }
        }
      }
    },
    opencodeSubscriptions: subs,
    antigravity: { tokens: tokens(30), daily: new Map([[date, 30]]), byom: ledger.snapshot() },
    byomBindings
  });

  const bindings = { codex: { accountId: accountId }, opencode: { id: 'go-third', provider: 'opencode', keyRef: 'OPENCODE_GO_KEY_THIRD' } };
  const local = build(bindings);
  const get = (r, id) => r.channels.find(x => x.id === id);
  const codex = get(local, 'codex');
  const opencode = get(local, 'opencode');
  const primaryAccount = codex.accounts.find(a => a.id === accountId);
  const secondaryAccount = codex.accounts.find(a => a.id === 'other-acc');
  const thirdSubscription = opencode.subs.find(s => s.id === 'go-third');

  // Codex 官方累计已含 BYOM，不重复加
  assert.equal(primaryAccount.lifetimeTokens, 5000);
  assert.equal(secondaryAccount.lifetimeTokens, 9000);
  assert.deepEqual(primaryAccount.byom, { requests: 1, tokens: tokens(220), models: [{ model: 'gpt-6.2-sol', requests: 1, total: 220 }], includedInLocal: false });
  assert.equal(secondaryAccount.byom, undefined);
  assert.equal(codex.tokens.total, 14000);
  assert.equal(codex.byom.accountId, accountId);
  assert.equal(codex.byom.accountName, 'Alpha');

  // OpenCode Go Team C 订阅包含 DSH + BYOM，渠道合计与总计只加一次
  assert.equal(thirdSubscription.dshTokens, 3100);
  assert.equal(thirdSubscription.tokens.total, 3100 + 230);
  assert.equal(thirdSubscription.byom.requests, 1);
  assert.equal(thirdSubscription.byom.tokens.total, 230);
  assert.equal(opencode.providers.opencode.tokens.total, 3100 + 230);
  assert.equal(opencode.providers['opencode-go'].tokens.total, 5000);
  assert.equal(opencode.tokens.total, 5000 + 2500 + 3100 + 230);
  assert.equal(opencode.byom.subscriptionId, 'go-third');
  assert.equal(opencode.byom.subscriptionName, 'Team C');
  assert.equal(opencode.byom.provider, 'opencode');
  assert.match(opencode.note, /Team C/);
  assert.match(opencode.note, /反重力 BYOM/);
  const total = local.channels.reduce((n, c) => n + Number(c.tokens?.total || 0), 0);
  assert.equal(local.totalTokens, total);
  assert.equal(local.totalTokens, 14000 + 5000 + 2500 + 3100 + 230 + 30);

  // keyRef 不匹配时回退未绑定，且响应中不含 keyRef 字符串
  const mismatch = build({ ...bindings, opencode: { ...bindings.opencode, keyRef: 'WRONG_KEY' } });
  const misGo = get(mismatch, 'opencode');
  assert.equal(misGo.byom.subscriptionId, undefined);
  assert.equal(misGo.byom.tokens.total, 230);
  assert.equal(misGo.subs.find(s => s.id === 'go-third').tokens.total, 3100);
  assert.equal(misGo.tokens.total, 5000 + 2500 + 3100 + 230);
  const json = JSON.stringify(local);
  assert.doesNotMatch(json, /OPENCODE_GO_KEY_|keyRef/);
});

test('BYOM 绑定按日归档：Go 写回绑定的 provider 不生成 antigravity-byom，Codex 官方日不重复加', () => {
  const accountId = 'account-alpha';
  const routes = {
    native: { '2026-12-24': 70, '2026-12-25': 40, '2026-12-26': 15 },
    opencode: { '2026-12-24': 30, '2026-12-25': 25, '2026-12-26': 0 },
    codex: { '2026-12-24': 5, '2026-12-25': 80, '2026-12-26': 0 }
  };
  const origGoDay1 = { 'opencode-go': 300, opencode: 200 };
  const origGoDay2 = { opencode: 400 };
  const series = [
    { date: '2026-12-24', codexTokens: 0, opencodeTokens: 500, opencodeByProvider: { ...origGoDay1 }, antigravityTokens: 100 },
    { date: '2026-12-25', codexTokens: 900, opencodeTokens: 400, opencodeByProvider: { ...origGoDay2 }, antigravityTokens: 120 },
    { date: '2026-12-26', codexTokens: 0, opencodeTokens: 0, antigravityTokens: 15 }
  ];
  const bindings = { codexAccountId: accountId, opencodeProvider: 'opencode' };
  applyAntigravityDays(series, routes, bindings);
  applyAntigravityDays(series, routes, bindings);

  assert.equal(series[0].opencodeByProvider.opencode, 230);
  assert.equal(series[0].opencodeByProvider['opencode-go'], 300);
  assert.equal(series[0].opencodeByProvider['antigravity-byom'], undefined);
  assert.equal(series[0].byomByProvider.opencode, 30);
  assert.equal(series[0].opencodeTokens, 530);
  assert.deepEqual(origGoDay1, { 'opencode-go': 300, opencode: 200 });

  assert.equal(series[1].opencodeByProvider.opencode, 425);
  assert.equal(series[1].opencodeByProvider['antigravity-byom'], undefined);
  assert.equal(series[1].byomByProvider.opencode, 25);
  assert.equal(series[1].opencodeTokens, 425);
  assert.deepEqual(origGoDay2, { opencode: 400 });

  assert.equal(series[0].codexByomAccountId, accountId);
  assert.equal(series[0].codexByomLocal, true);
  assert.equal(series[0].codexTokens, 5);
  assert.equal(series[0].codexByAccount[accountId], 5);

  assert.equal(series[1].codexByomAccountId, accountId);
  assert.equal(series[1].codexByomLocal, false);
  assert.equal(series[1].codexTokens, 900);
  assert.equal(series[1].codexByAccount, undefined);

  assert.deepEqual(series.map(d => d.antigravityTokens), [70, 40, 15]);
});

test('编排器在同一会话切换模型再切回原生时，按每次响应的实际路由计数', async (t) => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'qb-ag-switch-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  await fs.writeFile(path.join(home, 'session.db'), '');
  const start = Date.parse('2026-05-01T02:00:00Z');
  // 客户端一直显示同一标签，任意两次调用的 Token 数都不同。
  const calls = [
    ['gemini-4-neon', 10],
    ['chatgpt-sub/model-a', 20],
    ['opencode-go/model-b', 40],
    ['gemini-4-neon', 80]
  ];
  class SessionDb {
    prepare(sql) {
      if (sql.includes('sqlite_master')) return { all: () => [{ name: 'steps' }, { name: 'gen_metadata' }] };
      if (sql.includes('FROM steps')) return { all: () => calls.map((_, idx) =>
        ({ idx, metadata: makeStepMetaBuf(start + idx * 1000) })) };
      if (sql.includes('FROM gen_metadata')) return { all: () => calls.map(([responseVer, input], idx) =>
        ({ idx, data: makeGenMetadataBuf({ clientLabel: 'Orchestrator', responseVer, input, output: 1, stepIdx: idx }) })) };
      throw Error('unexpected query');
    }
    close() {}
  }
  const usage = await collectAntigravityUsage({ home, conversationsDir: home, DatabaseSyncImpl: SessionDb });
  assert.equal(usage.sessions, 1);
  assert.equal(usage.requests, 2);
  assert.equal(usage.tokens.total, 92);
  assert.deepEqual(Object.fromEntries(usage.daily), { '2026-05-01': 92 });
  for (const [route, model, total] of [['codex', 'model-a', 21], ['opencode', 'model-b', 41]]) {
    const bucket = usage.byom[route];
    assert.equal(bucket.requests, 1);
    assert.equal(bucket.tokens.total, total);
    assert.deepEqual(bucket.models, [{ model, requests: 1, total }]);
    assert.deepEqual(bucket.daily, { '2026-05-01': total });
  }
});
