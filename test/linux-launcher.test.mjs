import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { promises as fs } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const root = fileURLToPath(new URL('../', import.meta.url));
const skip = process.platform !== 'linux';

async function fixture(t) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'qm desktop 测试-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const env = {
    HOME: home, XDG_DATA_HOME: path.join(home, 'data'), LANG: 'C.UTF-8',
    PATH: home + ':/usr/bin:/bin', QUOTAMIND_NODE: process.execPath,
    QUOTAMIND_NO_OPEN: '1'
  };
  const options = { cwd: root, env, timeout: 15000 };
  const cli = (...args) => run('bash', ['start.sh', ...args], options);
  async function start() {
    const child = spawn('bash', ['start.sh', '--desktop'], { cwd: root, env });
    const exited = once(child, 'exit');
    t.after(async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
      await exited;
    });
    let output = '';
    child.stdout.on('data', chunk => { output += chunk; });
    for (let i = 0; i < 150; i++) {
      const url = output.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
      if (url) return { child, exited, url };
      if (child.exitCode !== null) break;
      await wait(80);
    }
    assert.fail('Linux 面板未能启动');
  }
  return { home, env, cli, start, data: path.join(env.XDG_DATA_HOME, 'quotamind/data') };
}

test('Linux 运行时检查能报告缺失能力，异常二进制不会启动服务', { skip }, async t => {
  const { cli, env, home } = await fixture(t);
  const features = await cli('--check').catch(error => error);
  assert.ok([0, 2].includes(features.code ?? 0));
  assert.ok(features.stdout.includes(process.version));
  const message = features.stdout + features.stderr;
  for (const name of ['SQLite', 'Zstandard', 'WebSocket']) {
    if (Number(process.versions.node.split('.')[0]) === 20) assert.ok(message.includes(name));
  }
  if (Number(process.versions.node.split('.')[0]) >= 24) assert.match(message, /均可用/);
  env.QUOTAMIND_NODE = path.join(home, 'missing');
  await assert.rejects(cli('--check'), error => error.code === 1 && error.stderr.includes('Node.js'));
});

test('Linux 可创建中文快捷方式，重复执行不覆盖其他文件', { skip }, async t => {
  const { home, cli } = await fixture(t);
  await cli('--shortcuts', home);
  await cli('--shortcuts', home);
  const file = path.join(home, '额度一念.desktop');
  assert.match(await fs.readFile(file, 'utf8'), /Exec=.+start\.sh" --desktop/);
  assert.match(await fs.readFile(path.join(home, '停止额度一念.desktop'), 'utf8'), / --stop/);
  await fs.writeFile(file, 'existing');
  await assert.rejects(cli('--shortcuts', home));
  assert.equal(await fs.readFile(file, 'utf8'), 'existing');
});

test('Linux 初次启动识别本地用量，不自动接入已有账号，重复启动复用端口且可停止', { skip }, async t => {
  const { env, home, cli, start, data } = await fixture(t);
  const sessions = path.join(home, '.codex/sessions');
  const opencode = path.join(home, '.config/opencode');
  await fs.mkdir(sessions, { recursive: true });
  await fs.mkdir(opencode, { recursive: true });
  const record = JSON.stringify({ type: 'token_usage_record', payload: { response_id: 'demo', usage: { total_tokens: 321 } } });
  await fs.writeFile(path.join(sessions, 'test.jsonl'), record + '\n' + record);
  await fs.writeFile(path.join(home, '.codex/auth.json'), JSON.stringify({ tokens: { access_token: 'test-codex' } }));
  const fake = 'oc_sk_' + 'Z'.repeat(16);
  await fs.writeFile(path.join(opencode, 'auth.json'), JSON.stringify({ opencodeGo: { key: fake } }));
  env.DEEPSEEK_PLATFORM_TOKEN = 'test-deepseek';
  env.DEEPSEEK_PLATFORM_TOKEN_2 = 'test-deepseek-secondary';
  env.OPENCODE_GO_API_KEY = fake;
  const guard = "import fs from 'node:fs';globalThis.fetch=async()=>{fs.writeFileSync(process.env.HOME+'/attempted','1');throw Error('offline')}";
  env.NODE_OPTIONS = '--import=data:text/javascript;base64,' + Buffer.from(guard).toString('base64');
  const { exited, url } = await start();
  const resp = async endpoint => (await fetch(url + '/api/' + endpoint)).json();
  assert.equal((await resp('health')).ok, true);
  const config = await resp('config');
  assert.equal(config.providers.codex.accounts.length, 0);
  assert.deepEqual(config.providers.deepseekPlatform.accounts.map(a => [a.hasToken, a.fromEnv]),
    [[false, false], [false, false]]);
  const use = (await resp('usage?refresh=1')).channels.find(entry => entry.id === 'codex');
  assert.equal(use.source, 'local');
  assert.equal(use.tokens.total, 321);
  for (const endpoint of ['quota', 'daily?days=7', 'opencode-go/model-usage']) await resp(endpoint);
  assert.equal((await fs.readdir(home)).includes('attempted'), false);
  assert.equal((await fs.stat(data)).mode & 0o077, 0);
  for (const command of ['--desktop', '--status']) assert.ok((await cli(command)).stdout.includes(url));
  await cli('--stop');
  assert.equal((await exited)[0], 0);
  await assert.rejects(fetch(url + '/api/health'));
  assert.match((await cli('--status')).stderr, /未运行/);
});

test('Linux 遇到占用端口时不打开其他服务，异常退出后可以恢复并保留配置', { skip }, async t => {
  const { data, start, cli } = await fixture(t);
  const other = net.createServer(socket => socket.destroy());
  other.listen(0, '127.0.0.1');
  await once(other, 'listening');
  t.after(() => other.close());
  const busy = other.address().port;
  await fs.mkdir(data, { recursive: true });
  await fs.writeFile(path.join(data, 'config.json'), JSON.stringify({ port: busy, settings: { title: '测试面板' } }));
  const first = await start();
  assert.notEqual(new URL(first.url).port, String(busy));
  first.child.kill('SIGKILL');
  await first.exited;
  const second = await start();
  const config = await (await fetch(second.url + '/api/config')).json();
  assert.equal(config.settings.title, '测试面板');
  await cli('--stop');
  await second.exited;
  assert.equal(other.listening, true);
});
