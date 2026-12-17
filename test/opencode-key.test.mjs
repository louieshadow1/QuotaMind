import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { startServer } from '../server.mjs';
import {
  OPENCODE_GO_KEY_PATTERN,
  describeOpencodeGoKeyProblem,
  isOpencodeGoKey,
  maskOpencodeGoKey
} from '../lib/opencode-key.mjs';

const GOOD = 'oc_sk_' + 'TEST_ONLY_'.repeat(3);

test('Key 形状：只认 oc_sk_ + 足够长的字母数字下划线', () => {
  assert.equal(isOpencodeGoKey(GOOD), true);
  assert.equal(isOpencodeGoKey(`  ${GOOD}  `), true, '前后空白应被忽略');
  assert.equal(isOpencodeGoKey('deepseek-v4.1-flash'), false, '模型名不是 Key');
  assert.equal(isOpencodeGoKey('route-example'), false, '路由名不是 Key');
  assert.equal(isOpencodeGoKey('oc_sk_short'), false, '截断的 Key 不算合法');
  assert.equal(isOpencodeGoKey(''), false);
  assert.equal(isOpencodeGoKey(null), false);
  assert.equal(OPENCODE_GO_KEY_PATTERN.test(GOOD), true);
});

test('Key 诊断：给出可执行原因且不回显完整 Key', () => {
  assert.equal(describeOpencodeGoKeyProblem(GOOD), null);
  assert.match(describeOpencodeGoKeyProblem(''), /还没填 Key/);
  assert.match(describeOpencodeGoKeyProblem('deepseek-v4.1-flash'), /不是 OpenCode Go API Key/);
  assert.match(describeOpencodeGoKeyProblem('oc_sk_abc'), /不完整/);
  const invalid = 'invalid-' + 'fixture'.repeat(4);
  const reason = describeOpencodeGoKeyProblem(invalid);
  assert.ok(!reason.includes(invalid), '提示里不应出现完整凭据');
});

test('Key 脱敏：保留前缀与末尾片段', () => {
  assert.equal(maskOpencodeGoKey(GOOD), 'oc_sk_TE…NLY_');
  assert.equal(maskOpencodeGoKey('oc_sk_short'), '***********');
  assert.equal(maskOpencodeGoKey(''), '');
});

test('订阅接口拒绝非 oc_sk_ 形式的 Key（这正是 401 的来源）', async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'quota-go-key-'));
  const app = await startServer({ dataDir, env: { PORT: '0', QUOTA_BOARD_DISABLE_ARCHIVER: '1' } });
  t.after(async () => {
    await app.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  const post = (body) => fetch(`${app.url}/api/opencode-go/subscriptions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });

  const bad = await post({ id: 'example', provider: 'route-example', name: 'Example', key: 'deepseek-v4.1-flash' });
  assert.equal(bad.status, 400);
  assert.match((await bad.json()).error, /oc_sk_/);

  const ok = await post({ id: 'example', provider: 'route-example', name: 'Example', key: GOOD });
  assert.equal(ok.status, 201);

  // 换 Key 同样校验，避免旧值一直留着继续打 401。
  const subId = 'example';
  const badPut = await fetch(`${app.url}/api/opencode-go/subscriptions/${subId}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ key: 'still-a-model-name' })
  });
  assert.equal(badPut.status, 400);
  assert.equal((await (await fetch(`${app.url}/api/config`)).json()).providers.opencodeGo.subscriptions
    .find((item) => item.id === subId).hasKey, true);
});

test('配置摘要：形状不对的 Key 显示为未配置，而不是“已配置但查询失败”', async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'quota-go-haskey-'));
  const app = await startServer({ dataDir, env: { PORT: '0', QUOTA_BOARD_DISABLE_ARCHIVER: '1' } });
  t.after(async () => {
    await app.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  const config = await app.store.load();
  config.providers.opencodeGo.subscriptions = [
    { id: 'example', name: 'Example', provider: 'route-example', keyRef: 'OPENCODE_GO_KEY_EXAMPLE' }
  ];
  await app.store.saveConfig(config);
  await app.store.setSecret('OPENCODE_GO_KEY_EXAMPLE', 'deepseek-v4.1-flash');

  const summary = await (await fetch(`${app.url}/api/config`)).json();
  const sub = summary.providers.opencodeGo.subscriptions.find((item) => item.id === 'example');
  assert.equal(sub.hasKey, false);
  assert.equal(sub.keyRef, 'OPENCODE_GO_KEY_EXAMPLE');
  assert.ok(!JSON.stringify(summary).includes('deepseek-v4.1-flash'), '配置摘要不回显 Key 值');
});
