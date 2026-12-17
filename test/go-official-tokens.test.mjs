import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { parseGoOfficialTokenCsv, readGoOfficialTokens, recordGoOfficialTokens } from '../lib/go-official-tokens.mjs';

const HEADER = 'day,provider,model,user_id,input_tokens,output_tokens,cache_read_tokens,cache_write_5m_tokens,cache_write_1h_tokens';
const SECOND = 'a'.repeat(64);
const FIRST = 'b'.repeat(64);
const CAPTURE_1 = Date.parse('2026-11-22T12:00:00Z');
const CAPTURE_2 = Date.parse('2026-11-23T12:00:00Z');

function csv(...rows) {
  return [HEADER, ...rows].join('\r\n');
}

function record(day, totalTokens, models) {
  return { day, totalTokens, ...(models && { models }) };
}

function usage(model, input, output, cache) {
  return { model, input, output, cache, total: input + output + cache };
}

function summary(totalTokens, from, through, time) {
  return { totalTokens, from, through, updatedAt: new Date(time).toISOString() };
}

async function createDataDir(t) {
  const root = await fs.realpath(os.tmpdir());
  const directory = await fs.mkdtemp(path.join(root, 'quota-go-token-test-'));
  t.after(async () => {
    const resolved = await fs.realpath(directory);
    assert.equal(path.dirname(resolved), root);
    assert.match(path.basename(resolved), /^quota-go-token-test-/);
    await fs.rm(resolved, { recursive: true, force: true });
  });
  return directory;
}

test('official CSV groups the five token columns by UTC date and model and filters other providers', () => {
  const result = parseGoOfficialTokenCsv('\uFEFF' + csv(
    '2026-11-21,opencode-go,"model,alpha","user\r\n""quoted""",1,2,3,4,5',
    '2026-11-21,opencode-go,beta,second,10,20,30,40,50',
    '2026-11-21,opencode-go,Beta,third,1,2,3,4,5',
    '2026-11-21,opencode-go,"org/gamma:4.1@stable+cache~test",fourth,1,0,0,0,1',
    '2026-11-21,opencode,beta,third,100,200,300,400,500',
    '2026/11/2,opencode-go,beta,another,0,0,4,0,0'
  ));
  assert.deepEqual(result, [
    record('2026-11-02', 4, [usage('beta', 0, 0, 4)]),
    record('2026-11-21', 182, [usage('beta', 11, 22, 132), usage('org/gamma:4.1@stable+cache~test', 1, 0, 1)])
  ]);
  assert.deepEqual(parseGoOfficialTokenCsv(csv()), []);
  assert.deepEqual(parseGoOfficialTokenCsv(csv('2026-11-21,opencode,beta,third,100,200,300,400,500')), []);
  assert.deepEqual(parseGoOfficialTokenCsv(csv('2026-11-21,opencode-go,,third,1,2,3,4,5')), [record('2026-11-21', 15)]);
  assert.deepEqual(parseGoOfficialTokenCsv(HEADER.replace('model,', '') + '\n2026-11-21,opencode-go,legacy,1,2,3,4,5'), [
    record('2026-11-21', 15)
  ]);
});

test('official CSV rejects incomplete schema, invalid dates and counts, and integer overflow', () => {
  assert.throws(() => parseGoOfficialTokenCsv(''), /缺少必需列/);
  assert.throws(() => parseGoOfficialTokenCsv(HEADER.replace('input_tokens', 'output_tokens')), /重复列/);
  assert.throws(() => parseGoOfficialTokenCsv(csv('2026-11-21,opencode-go,beta,user,1,0,0,0')), /行长度无效/);
  assert.throws(() => parseGoOfficialTokenCsv(csv('2026-02-29,opencode-go,beta,user,1,0,0,0,0')), /日期无效/);
  for (const count of ['', '-1', '1.5', '1e5', '9007199254740992']) {
    assert.throws(() => parseGoOfficialTokenCsv(csv(`2026-11-21,opencode-go,beta,user,${count},0,0,0,0`)), /Token 数无效/);
  }
  assert.throws(() => parseGoOfficialTokenCsv(csv('2026-11-21,opencode-go,beta,user,9007199254740991,0,0,0,1')), /精确计算范围/);
});

test('archives preserve rolled-off days, replace overlapping days, and keep subscriptions separate', async (t) => {
  const dataDir = await createDataDir(t);
  const second = { dataDir, identity: SECOND };
  const first = { dataDir, identity: FIRST };
  assert.equal(await readGoOfficialTokens(second), null);
  assert.equal(await recordGoOfficialTokens({ ...second, days: [], now: CAPTURE_1 }), null);

  await recordGoOfficialTokens({ ...second, days: [record('2026-08-25', 9), record('2026-11-22', 21)], now: CAPTURE_1 });
  await recordGoOfficialTokens({ ...first, days: [record('2026-11-22', 900)], now: CAPTURE_1 });
  assert.deepEqual(await recordGoOfficialTokens({
    ...second, days: [record('2026-11-22', 20), record('2026-11-23', 10)], now: CAPTURE_2
  }), summary(39, '2026-08-25', '2026-11-23', CAPTURE_2));

  const later = CAPTURE_2 + 1000;
  const saved = summary(39, '2026-08-25', '2026-11-23', later);
  assert.deepEqual(await recordGoOfficialTokens({ ...second, days: [], now: later }), saved);
  assert.deepEqual(await readGoOfficialTokens(second), saved);
  assert.deepEqual(await readGoOfficialTokens(first), summary(900, '2026-11-22', '2026-11-22', CAPTURE_1));
  const archive = JSON.parse(await fs.readFile(path.join(dataDir, 'go-official-tokens', `${SECOND}.json`), 'utf8'));
  assert.deepEqual(archive, {
    version: 1,
    capturedAt: later,
    days: {
      '2026-08-25': { totalTokens: 9, capturedAt: CAPTURE_1 },
      '2026-11-22': { totalTokens: 20, capturedAt: CAPTURE_2 },
      '2026-11-23': { totalTokens: 10, capturedAt: CAPTURE_2 }
    }
  });
});

test('parallel writes preserve nonoverlapping days and discard late overlapping counts', async (t) => {
  const dataDir = await createDataDir(t);
  const request = { dataDir, identity: SECOND };
  await Promise.all([
    recordGoOfficialTokens({ ...request, days: [record('2026-11-21', 2), record('2026-11-22', 3)], now: CAPTURE_2 }),
    recordGoOfficialTokens({ ...request, days: [record('2026-11-20', 8), record('2026-11-22', 9)], now: CAPTURE_1 })
  ]);
  assert.deepEqual(await readGoOfficialTokens(request), summary(13, '2026-11-20', '2026-11-22', CAPTURE_2));
});

test('models backfill a legacy day and report the exact totals of both the modeled and the unmodeled parts', async (t) => {
  const dataDir = await createDataDir(t);
  const second = { dataDir, identity: SECOND };
  const first = { dataDir, identity: FIRST };
  await recordGoOfficialTokens({
    ...second, days: [record('2026-08-25', 9), record('2026-11-22', 21)], now: CAPTURE_1
  });
  await recordGoOfficialTokens({
    ...second, days: [record('2026-11-22', 21, [usage('beta', 4, 2, 10), usage('alpha', 1, 1, 2)])], now: CAPTURE_1
  });
  await recordGoOfficialTokens({
    ...first, days: [record('2026-11-23', 200, [usage('beta', 4, 2, 194)])], now: CAPTURE_2
  });
  await recordGoOfficialTokens({
    ...second, days: [record('2026-11-22', 21), record('2026-11-23', 10, [usage('beta', 1, 1, 8)])], now: CAPTURE_2
  });
  await recordGoOfficialTokens({
    ...second, days: [record('2026-11-22', 21, [usage('older', 1, 0, 20)])], now: CAPTURE_1
  });

  assert.deepEqual(await readGoOfficialTokens(second), {
    ...summary(40, '2026-08-25', '2026-11-23', CAPTURE_2),
    detail: {
      totalTokens: 30, from: '2026-11-22', through: '2026-11-23', missingTokens: 10,
      models: [usage('beta', 5, 3, 18), usage('alpha', 1, 1, 2)]
    }
  });
  assert.deepEqual((await readGoOfficialTokens(first)).detail, {
    totalTokens: 200, from: '2026-11-23', through: '2026-11-23', missingTokens: 0,
    models: [usage('beta', 4, 2, 194)]
  });

  const result = await recordGoOfficialTokens({
    ...second, days: [record('2026-11-23', 11)], now: CAPTURE_2 + 1
  });
  assert.deepEqual(result.detail, {
    totalTokens: 20, from: '2026-11-22', through: '2026-11-22', missingTokens: 21,
    models: [usage('beta', 4, 2, 10), usage('alpha', 1, 1, 2)]
  });
});

test('model updates cannot introduce duplicate models or totals greater than an archived day', async (t) => {
  const dataDir = await createDataDir(t);
  const request = { dataDir, identity: SECOND };
  const initial = await recordGoOfficialTokens({
    ...request, days: [record('2026-11-22', 5, [usage('unchanged', 1, 1, 3)])], now: CAPTURE_1
  });
  await assert.rejects(recordGoOfficialTokens({
    ...request, days: [record('2026-11-22', 5, [usage('duplicate', 1, 1, 1), usage('duplicate', 1, 1, 0)])], now: CAPTURE_2
  }), /存档模型明细无效/);
  await assert.rejects(recordGoOfficialTokens({
    ...request, days: [record('2026-11-22', 5, [usage('overcount', 1, 1, 4)])], now: CAPTURE_2
  }), /超出当日合计/);
  assert.deepEqual(await readGoOfficialTokens(request), initial);
});

test('invalid identities and corrupt archives fail closed and keep existing data untouched', async (t) => {
  const dataDir = await createDataDir(t);
  await assert.rejects(readGoOfficialTokens({ dataDir, identity: '../private' }), /订阅标识无效/);
  const request = { dataDir, identity: SECOND };
  await recordGoOfficialTokens({ ...request, days: [record('2026-11-22', 5)], now: CAPTURE_1 });
  const file = path.join(dataDir, 'go-official-tokens', `${SECOND}.json`);
  const corrupt = '{"version":1';
  await fs.writeFile(file, corrupt);
  await assert.rejects(readGoOfficialTokens(request), /无法解析/);
  await assert.rejects(recordGoOfficialTokens({ ...request, days: [record('2026-11-23', 9)], now: CAPTURE_2 }), /无法解析/);
  assert.equal(await fs.readFile(file, 'utf8'), corrupt);
});

test('overflow across archived days fails before replacing the persisted file', async (t) => {
  const dataDir = await createDataDir(t);
  const request = { dataDir, identity: SECOND };
  await recordGoOfficialTokens({ ...request, days: [record('2026-11-22', Number.MAX_SAFE_INTEGER)], now: CAPTURE_1 });
  await assert.rejects(recordGoOfficialTokens({ ...request, days: [record('2026-11-23', 1)], now: CAPTURE_2 }), /精确计算范围/);
  assert.deepEqual(await readGoOfficialTokens(request), summary(Number.MAX_SAFE_INTEGER, '2026-11-22', '2026-11-22', CAPTURE_1));
});
