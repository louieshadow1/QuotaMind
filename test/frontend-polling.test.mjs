import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const read = (rel) => fs.readFile(path.join(root, rel), 'utf8');

// A3：轮询只在可见时进行；refreshSeconds 决定节拍；隐藏时不再触发 usage/daily 重接口。
test('前端轮询：隐藏暂停、可见立即刷新、节拍读取 refreshSeconds', async () => {
  const appJs = await read('public/app.js');
  const widgetJs = await read('public/widget.js');

  for (const [name, source] of [['app.js', appJs], ['widget.js', widgetJs]]) {
    assert.match(source, /document\.hidden/, `${name} 需要判断页面可见性`);
    assert.match(source, /addEventListener\('visibilitychange'/, `${name} 需要监听 visibilitychange`);
    assert.match(source, /function pollTick\(\)/, `${name} 轮询需汇聚到 pollTick`);
    assert.match(source, /if \([^)]*hidden\) return;/, `${name} 隐藏时应提前返回`);
    assert.match(source, /refreshDelayMs\(data\)/, `${name} 需要按 refreshSeconds 计算间隔`);
  }

  assert.match(appJs, /function refreshDelayMs\(data\)[\s\S]{0,220}refreshSeconds/, 'app.js 的 refreshDelayMs 需读取 refreshSeconds');
  assert.match(appJs, /Math\.max\(MIN_REFRESH_SECONDS/, 'app.js 刷新间隔不得短于服务端下限');
  assert.match(widgetJs, /Math\.max\(10,/, 'widget.js 刷新间隔不得短于服务端下限');
  assert.match(appJs, /if \(force \|\| initial \|\| !pageHidden\(\)\)/, 'app.js 隐藏时跳过低优先级重接口');
  assert.match(appJs, /state\.nextAt = Date\.now\(\) \+ refreshDelayMs\(state\.data\)/, 'app.js 失败后按 refreshSeconds 退避');
  assert.match(widgetJs, /nextAt = Date\.now\(\) \+ refreshIntervalMs/, 'widget.js 失败后按 refreshSeconds 退避');
});
