import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import zlib from 'node:zlib';
import { collectOpencodeModelUsage } from '../lib/opencode-model-usage.mjs';

const zstdAvailable = typeof zlib.zstdCompressSync === 'function';

async function fakeHome(t) {
  const base = await fs.realpath(os.tmpdir());
  const home = await fs.mkdtemp(path.join(base, 'quota-go-model-'));
  t.after(async () => {
    assert.equal(path.dirname(await fs.realpath(home)), base);
    await fs.rm(home, { recursive: true, force: true });
  });
  return home;
}

test('Go 模型用量完整读取跨帧的大型工具事件，不把工具内容当成用量', { skip: !zstdAvailable }, async t => {
  const home = await fakeHome(t);
  const tool = JSON.stringify({ type: 'tool/ptc-dispatch-start', data: { payload: 'a'.repeat(10 * 1024 * 1024) } });
  const end = tool.replace('ptc-dispatch-start', 'ptc-dispatch');
  const cut = 9 * 1024 * 1024;
  await writeJournal(home, 'tools', Buffer.concat([
    frame(message({ id: 1, tokens: 17 }) + tool.slice(0, cut)),
    frame(tool.slice(cut) + '\n' + end + '\n' + message({ id: 2, tokens: 19 }))
  ]));
  const result = await collectOpencodeModelUsage({home});
  assert.equal(result.partial, false);
  assert.equal(result.providers.length, 1);
  assert.equal(result.providers[0].totalTokens, 36);
  assert.equal(result.providers[0].models[0].requests, 2);
});

test('Go 模型用量仍标记不完整 JSON、超限普通行及伪装类型，只保留有效消息', { skip: !zstdAvailable }, async t => {
  const home = await fakeHome(t);
  const body = 'b'.repeat(8 * 1024 * 1024 + 1);
  const prefix = '{"type":"tool/ptc-dispatch","payload":"';
  const good = message({ id: 3, tokens: 23 });
  const invalid = [
    prefix + body + '"',
    message({ id: 4, tokens: 999 }).replace('合成消息', body).trimEnd(),
    prefix + body + '",' + message({ id: 5, tokens: 998 }).slice(1).trimEnd(),
    prefix + body + 'b'.repeat(4 * 1024 * 1024) + '"}'
  ];
  for (const bad of invalid) {
    await writeJournal(home, 'lines', Buffer.concat([frame(bad), frame('\n' + good)]));
    const result = await collectOpencodeModelUsage({ home });
    assert.equal(result.partial, true);
    assert.equal(result.providers[0].totalTokens, 23);
  }
});

function messageId(number) {
  return '10000000-0000-4000-8000-' + number.toString(16).padStart(12, '0');
}

function message({
  id, provider = 'opencode-go', model = 'model-alpha', tokens = 20, kind = 'model'
}) {
  return JSON.stringify({
    type: 'assistant/message',
    time: 1795290000000,
    data: {
      message: { id: messageId(id), source: { kind, provider, model, replayState: null }, text: '合成消息' },
      usage: { totalTokens: tokens }
    }
  }) + '\n';
}

function frame(text) {
  return zlib.zstdCompressSync(Buffer.from(text));
}

async function writeJournal(home, session, bytes, filename = 'session.v4.jsonl.zstd') {
  const dir = path.join(home, '.dsh', 'sessions', session);
  await fs.mkdir(dir, { recursive: true });
  const file = path.join(dir, filename);
  await fs.writeFile(file, bytes);
  return file;
}

test('Go 模型用量跨帧读取分段 JSONL，按精确来源聚合、跨版本去重', { skip: !zstdAvailable }, async (t) => {
  const home = await fakeHome(t);
  const first = Buffer.from(message({ id: 10, tokens: 20 }));
  const split = first.indexOf(Buffer.from('合')) + 1;
  await writeJournal(home, 'original', Buffer.concat([
    frame(first.subarray(0, split)),
    frame(first.subarray(split)),
    frame(
      message({ id: 11, model: 'provider/model-beta:preview', tokens: 40 }) +
      message({ id: 12, provider: 'opencode-go-personal', tokens: 30 }) +
      message({ id: 13, model: 'unknown', tokens: 7 }) +
      message({ id: 14, provider: ' opencode-go', tokens: 900 }) +
      message({ id: 15, provider: 'deepseek-account', tokens: 800 }) +
      message({ id: 16, tokens: -5 }) +
      message({ id: 17, tokens: '5' }) +
      message({ id: 18, tokens: Number.MAX_SAFE_INTEGER + 1 }) +
      message({ id: 19, kind: 'manual', tokens: 600 })
    )
  ]));
  await writeJournal(home, path.join('nested', 'fork'), frame(
    message({ id: 10, tokens: 20 }).replace(messageId(10), messageId(10).toUpperCase()) +
    message({ id: 20, tokens: 10 })
  ), 'session.v3.jsonl.zstd');
  await writeJournal(home, 'ignored', frame(message({ id: 21, tokens: 700 })), 'events.jsonl.zstd');

  assert.deepEqual(await collectOpencodeModelUsage({ home }), {
    status: 'ok',
    partial: false,
    providers: [
      {
        provider: 'opencode-go',
        totalTokens: 77,
        unknownTokens: 7,
        models: [
          { name: 'provider/model-beta:preview', tokens: 40, requests: 1 },
          { name: 'model-alpha', tokens: 30, requests: 2 }
        ]
      },
      {
        provider: 'opencode-go-personal',
        totalTokens: 30,
        unknownTokens: 0,
        models: [{ name: 'model-alpha', tokens: 30, requests: 1 }]
      }
    ]
  });
});

test('Go 模型用量保留早期有效帧，跳过坏行和消息 ID 冲突', { skip: !zstdAvailable }, async (t) => {
  const home = await fakeHome(t);
  await writeJournal(home, 'original', Buffer.concat([
    frame(
      message({ id: 1, tokens: 15 }) +
      '{"broken"\n' +
      message({ id: 2, model: '', tokens: 25 }) +
      message({ id: 3, tokens: 400 })
    ),
    frame(message({ id: 4, tokens: 900 })).subarray(0, 14)
  ]));
  await writeJournal(home, 'fork', frame(
    message({ id: 2, model: 'known/model', tokens: 25 }) +
    message({ id: 3, provider: 'opencode-go-two', tokens: 400 })
  ));

  assert.deepEqual(await collectOpencodeModelUsage({ home }), {
    status: 'ok',
    partial: true,
    providers: [{
      provider: 'opencode-go',
      totalTokens: 40,
      unknownTokens: 0,
      models: [
        { name: 'known/model', tokens: 25, requests: 1 },
        { name: 'model-alpha', tokens: 15, requests: 1 }
      ]
    }]
  });
});

test('Go 多帧日志跳过元数据，截断的校验和补齐前不计入末帧', { skip: !zstdAvailable }, async (t) => {
  const home = await fakeHome(t);
  const metadata = Buffer.from([0x50, 0x2a, 0x4d, 0x18, 2, 0, 0, 0, 1, 2]);
  const last = zlib.zstdCompressSync(Buffer.from(message({ id: 3, tokens: 50 })), {
    params: { [zlib.constants.ZSTD_c_checksumFlag]: 1 }
  });
  const file = await writeJournal(home, 'incomplete', Buffer.concat([
    frame(message({ id: 1, tokens: 5 })),
    metadata,
    frame(message({ id: 2, tokens: 15 }).replace('合成消息', '文'.repeat(50000))),
    last.subarray(0, -1)
  ]));
  const before = await collectOpencodeModelUsage({ home });
  assert.equal(before.partial, true);
  assert.equal(before.providers[0]?.totalTokens, 20);
  await fs.appendFile(file, last.subarray(-1));
  const after = await collectOpencodeModelUsage({ home });
  assert.equal(after.partial, false);
  assert.equal(after.providers[0]?.totalTokens, 70);
});

test('Go 模型用量缓存能察觉追加、替换和删除', { skip: !zstdAvailable }, async (t) => {
  const home = await fakeHome(t);
  const file = await writeJournal(home, 'changing', frame(message({ id: 1, tokens: 15 })));
  const total = async () => (await collectOpencodeModelUsage({ home })).providers[0]?.totalTokens;
  assert.equal(await total(), 15);
  assert.equal(await total(), 15);

  await fs.appendFile(file, frame(message({ id: 2, tokens: 30 })));
  assert.equal(await total(), 45);
  await writeJournal(home, 'changing', frame(message({ id: 3, tokens: 61 })));
  assert.equal(await total(), 61);
  await fs.unlink(file);
  assert.deepEqual(await collectOpencodeModelUsage({ home }), { status: 'unavailable', partial: false, providers: [] });
});

test('Go 模型用量忽略指向外部合成目录的链接', { skip: !zstdAvailable }, async (t) => {
  const home = await fakeHome(t);
  const target = await fakeHome(t);
  const file = await writeJournal(target, 'external', frame(message({ id: 1 })));
  const sessions = path.join(home, '.dsh', 'sessions');
  await fs.mkdir(sessions, { recursive: true });
  await fs.symlink(path.dirname(file), path.join(sessions, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.deepEqual(await collectOpencodeModelUsage({ home }), { status: 'unavailable', partial: false, providers: [] });
});

test('未配置日志返回可降级状态', async (t) => {
  const home = await fakeHome(t);
  assert.deepEqual(await collectOpencodeModelUsage({ home }), {
    status: zstdAvailable ? 'unavailable' : 'unsupported',
    partial: false,
    providers: []
  });
});

test('缺少原生 ZSTD 解码时可降级', async (t) => {
  const home = await fakeHome(t);
  if (typeof zlib.zstdDecompressSync === 'function') {
    t.mock.method(zlib, 'zstdDecompressSync', () => {});
    zlib.zstdDecompressSync = undefined;
  }
  assert.deepEqual(await collectOpencodeModelUsage({ home }), {
    status: 'unsupported',
    partial: false,
    providers: []
  });
});
