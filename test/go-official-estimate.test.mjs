import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createGoOfficialEstimateReader } from '../lib/go-official-estimate.mjs';

const SECOND_CYCLE = '2027-04-23T06:00:00.000Z';
const FIRST_CYCLE = '2027-04-30T15:00:00.000Z';
const SECOND = { id: 'second', route: 'route-b', key: 'second-fixture', cycleEnd: SECOND_CYCLE };
const FIRST = { id: 'first', route: 'route-a', key: 'first-fixture', cycleEnd: FIRST_CYCLE };
const LIMITS = { go: 10, 'go-plus': 20, 'go-teams': 15 };

function model(id, limits = LIMITS) {
  return { id, go: { monthly_usage: limits } };
}

function csv(rows) {
  return new Response(['day,provider,model,cost_usd,user_id', ...rows].join('\n'), {
    headers: { 'Content-Type': 'text/csv; charset=utf-8' }
  });
}

function fixture(exportResponse, dataDir) {
  let time = Date.parse('2027-04-22T12:00:00Z');
  let catalogCalls = 0;
  const bearers = [];
  const reader = createGoOfficialEstimateReader({
    dataDir,
    now: () => time,
    fetchImpl: async (url, options) => {
      assert.equal(options.redirect, 'error');
      assert.ok(options.signal instanceof AbortSignal);
      if (url === 'https://opencode.ai/inference/go/v1/models') {
        assert.equal(options.headers.Authorization, undefined);
        catalogCalls += 1;
        return Response.json({ data: ['alpha', 'beta', 'gamma', 'delta'].map((id) => model(id)) });
      }
      assert.equal(url, 'https://opencode.ai/console/api/v2/usage/export?range=90d');
      bearers.push(options.headers.Authorization);
      return exportResponse(options.headers.Authorization);
    }
  });
  return { ...reader, bearers, catalogCalls: () => catalogCalls, advanceTo: (date) => { time = Date.parse(date); } };
}

test('workspace exports are separate, filtered by renewal, and ranked with all models in the denominator', async () => {
  const reader = fixture((bearer) => bearer === 'Bearer second-fixture' ? csv([
    '2027-03-23,opencode-go,delta,300,fixture-user-id',
    '2027-03-24,opencode-go,alpha,4,fixture-user-id',
    '2027-04-21,opencode-go,beta,3,fixture-user-id',
    '2027-04-21,opencode-go,gamma,2,fixture-user-id',
    '2027-04-21,opencode-go,delta,1,fixture-user-id',
    '2027-04-22,opencode,delta,200,fixture-user-id',
    '2027-04-23,opencode-go,delta,300,fixture-user-id'
  ]) : csv([
    '2027-03-30,opencode-go,alpha,200,fixture-user-id',
    '2027-03-31,opencode-go,beta,5,fixture-user-id'
  ]));
  const [second, first, concurrent] = await Promise.all([reader.read(SECOND), reader.read(FIRST), reader.read(SECOND)]);
  assert.equal(concurrent, second);
  assert.deepEqual(reader.bearers, ['Bearer second-fixture', 'Bearer first-fixture']);
  assert.equal(reader.catalogCalls(), 1);
  assert.equal(second.from, '2027-03-24');
  assert.equal(first.from, '2027-03-31');
  assert.equal(second.through, '2027-04-21');
  assert.equal(second.estimates.go.modelCount, 4);
  assert.deepEqual(second.estimates.go.models.map(({ model, sharePercent }) => ({
    model, sharePercent: Number(sharePercent.toFixed(8))
  })), [
    { model: 'alpha', sharePercent: 40 },
    { model: 'beta', sharePercent: 30 },
    { model: 'gamma', sharePercent: 20 }
  ]);
  assert.deepEqual(first.estimates.go.models, [{ model: 'beta', sharePercent: 100 }]);
  assert.doesNotMatch(JSON.stringify([second, first]), /fixture-user-id|second-fixture|first-fixture|costUsd|cost_usd/);
});

test('refresh deduplicates work and keeps only same-cycle data for transient failures', async () => {
  let healthy = true;
  const reader = fixture(() => healthy ? csv(['2027-04-21,opencode-go,alpha,5,fixture']) : new Response('', { status: 503 }));
  const initial = await reader.read(SECOND);
  assert.equal(initial.status, 'ok');
  healthy = false;
  reader.advanceTo('2027-04-22T12:01:01Z');
  assert.equal((await reader.read(SECOND)).status, 'ok');
  assert.equal((await reader.read({ ...SECOND, force: true })).status, 'stale');
  assert.equal(reader.bearers.length, 2);
  assert.equal((await reader.read({ ...SECOND, key: 'new-fixture' })).status, 'unavailable');
  assert.equal((await reader.read({ ...SECOND, cycleEnd: '2027-05-23T06:00:00.000Z' })).status, 'pending');
});

test('access denial clears auto history and unweighted or out-of-period data produces no estimate', async () => {
  let response = () => csv(['2027-04-21,opencode-go,alpha,5,fixture']);
  const reader = fixture(() => response());
  assert.equal((await reader.read(SECOND)).status, 'ok');
  response = () => new Response(new ReadableStream({
    start(controller) { controller.error(new Error('fixture response stream failed')); }
  }), { status: 403 });
  reader.advanceTo('2027-04-22T12:07:00Z');
  assert.deepEqual(await reader.read(SECOND), { status: 'denied', cycleEnd: SECOND_CYCLE });
  response = () => csv(['2027-04-21,opencode-go,new-model-unknown,5,fixture']);
  assert.equal((await reader.read(FIRST)).status, 'incomplete');
  response = () => csv(['2027-03-23,opencode-go,alpha,5,fixture']);
  reader.advanceTo('2027-04-22T12:09:00Z');
  assert.equal((await reader.read(SECOND)).status, 'pending');
});

test('a reset or credential change while an export is pending discards old data', async () => {
  let release;
  const reader = fixture((bearer) => bearer === 'Bearer second-fixture'
    ? new Promise((resolve) => { release = resolve; })
    : csv(['2027-04-21,opencode-go,beta,5,fixture']));
  const original = reader.read(SECOND);
  reader.forget(SECOND.id);
  const current = await reader.read({ ...SECOND, key: 'replacement-fixture' });
  release(csv(['2027-04-21,opencode-go,alpha,5,fixture']));
  assert.equal((await original).status, 'pending');
  assert.equal(current.estimates.go.models[0].model, 'beta');
});

function tokenCsv(rows) {
  return new Response([
    'day,provider,model,cost_usd,user_id,input_tokens,output_tokens,cache_read_tokens,cache_write_5m_tokens,cache_write_1h_tokens',
    ...rows
  ].join('\n'), { headers: { 'Content-Type': 'text/csv; charset=utf-8' } });
}

test('one export per subscription supplies both the estimate and a separate archive across renewals and restart', async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'quota-go-tokens-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const reader = fixture((bearer) => bearer === 'Bearer second-fixture' ? tokenCsv([
    '2027-03-23,opencode-go,delta,5,fixture-user-id,100,20,4,1,0',
    '2027-04-21,opencode-go,alpha,2,fixture-user-id,10,2,6,0,0',
    '2027-04-22,opencode,alpha,1,fixture-user-id,999,0,0,0,0'
  ]) : tokenCsv([
    '2027-04-21,opencode-go,beta,3,fixture-user-id,7,2,1,0,0'
  ]), dataDir);
  const [second, first] = await Promise.all([reader.read(SECOND), reader.read(FIRST)]);
  assert.equal(second.status, 'ok');
  assert.equal(second.from, '2027-03-24');
  assert.deepEqual(second.officialTokens, {
    status: 'ok', totalTokens: 143, from: '2027-03-23', through: '2027-04-21', updatedAt: '2027-04-22T12:00:00.000Z',
    detail: { totalTokens: 143, from: '2027-03-23', through: '2027-04-21', missingTokens: 0, models: [
      { model: 'delta', input: 100, output: 20, cache: 5, total: 125 },
      { model: 'alpha', input: 10, output: 2, cache: 6, total: 18 }
    ] }
  });
  assert.equal(first.officialTokens.totalTokens, 10);
  assert.deepEqual(first.officialTokens.detail.models, [{ model: 'beta', input: 7, output: 2, cache: 1, total: 10 }]);
  assert.equal(reader.bearers.length, 2);

  const restarted = fixture(() => tokenCsv([
    '2027-04-21,opencode-go,alpha,4,fixture-user-id,12,3,6,0,0',
    '2027-04-26,opencode-go,beta,2,fixture-user-id,1,2,3,0,1'
  ]), dataDir);
  restarted.advanceTo('2027-04-27T00:01:00Z');
  const withoutCycle = await restarted.read({ ...SECOND, cycleEnd: undefined });
  assert.equal(withoutCycle.status, 'pending');
  assert.equal(withoutCycle.officialTokens.totalTokens, 153);
  assert.equal(withoutCycle.officialTokens.from, '2027-03-23');
  assert.equal(withoutCycle.officialTokens.through, '2027-04-26');
  assert.deepEqual(withoutCycle.officialTokens.detail.models.map(({ model, total }) => [model, total]), [
    ['delta', 125], ['alpha', 21], ['beta', 7]
  ]);
  assert.doesNotMatch(JSON.stringify([second, first, withoutCycle]), /fixture-user-id|second-fixture|first-fixture|cost_usd/);
});

test('transient errors mark a confirmed total stale; access refusal and key rebinding hide it', async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'quota-go-tokens-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  let response = () => tokenCsv(['2027-04-21,opencode-go,alpha,5,fixture,10,2,0,0,0']);
  const reader = fixture(() => response(), dataDir);
  assert.equal((await reader.read(SECOND)).officialTokens.totalTokens, 12);
  response = () => new Response('', { status: 503 });
  reader.advanceTo('2027-04-22T12:06:00Z');
  const stale = await reader.read(SECOND);
  assert.equal(stale.officialTokens.status, 'stale');
  assert.equal(stale.officialTokens.totalTokens, 12);
  assert.deepEqual(stale.officialTokens.detail.models, [{ model: 'alpha', input: 10, output: 2, cache: 0, total: 12 }]);
  response = () => new Response('', { status: 403 });
  reader.advanceTo('2027-04-22T12:08:00Z');
  assert.deepEqual((await reader.read(SECOND)).officialTokens, { status: 'denied' });
  response = () => new Response('', { status: 503 });
  reader.advanceTo('2027-04-22T12:10:00Z');
  assert.deepEqual((await reader.read(SECOND)).officialTokens, { status: 'unavailable' });
  response = () => tokenCsv(['2027-04-21,opencode-go,beta,1,fixture,2,0,0,0,0']);
  const replacement = await reader.read({ ...SECOND, key: 'next-second-fixture' });
  assert.equal(replacement.officialTokens.totalTokens, 2);
});
