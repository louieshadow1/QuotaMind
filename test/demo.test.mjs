import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { Script } from 'node:vm';

const source = await readFile(new URL('../docs/demo.html', import.meta.url), 'utf8');
const scripts = [...source.matchAll(/<script id="(\w+)">([\s\S]*?)<\/script>/g)];
const model = scripts.find(match => match[1] === 'model')[2];
const { createSession, statistics } = new Script(model + '\n({ createSession, statistics })').runInNewContext();
const sum = list => list.reduce((a, b) => a + b, 0);

test('offline demo is standalone and has no live data, storage or tracking dependencies', () => {
  assert.equal(scripts.length, 2);
  for (const [, id, code] of scripts) assert.doesNotThrow(() => new Script(code, { filename: id }));
  assert.match(source, /default-src 'none'/);
  assert.match(source, /connect-src 'none'/);
  assert.doesNotMatch(source, /<form\b|<input\b|<iframe\b|\bsrc\s*=|fetch\s*\(|XMLHttpRequest|WebSocket|localStorage|sessionStorage|indexedDB|document\.cookie|sendBeacon|\/api\//i);
  assert.deepEqual([...source.matchAll(/https?:\/\/([^\s'"]+)/g)].map(m => m[1].split('#')[0]),
    Array(3).fill('github.com/louieshadow1/QuotaMind'));
});

test('demo links and both language labels are present before release', () => {
  assert.match(source, /id="start"[^>]*data-t="start"[^>]*>[^<]+<\/a>/);
  const strings = source.match(/const words = (\{[\s\S]*?\n\});/)[1];
  const words = new Script('(' + strings + ')').runInNewContext();
  for (const id of [...source.matchAll(/data-t="(\w+)"/g)].map(m => m[1])) {
    assert.equal(words[id].length, 2, id);
    assert.ok(words[id].every(value => value.trim()), id);
  }
  assert.match(words.start[0], /安装/);
  assert.match(words.start[1], /GitHub/);
});

test('four client requests use three routes and a web action does not affect client totals', () => {
  const s = createSession();
  const before = s.snapshot();
  assert.deepEqual([...before.counts], [2, 1, 1, 8, 2, 3]);
  assert.deepEqual([...before.tokens], [92, 21, 41]);
  assert.deepEqual([...before.path], [0, 1, 2, 0]);
  for (const i of [1, 4, 3, 5]) s.add(i);
  assert.deepEqual([...s.snapshot().counts], [2, 2, 1, 9, 3, 4]);
  assert.equal(sum(s.snapshot().tokens), 175);
  assert.equal(s.snapshot().path.length, 5);
  s.undo();
  assert.deepEqual([...s.snapshot().counts], [2, 2, 1, 9, 3, 3]);
  s.reset();
  s.undo();
  assert.deepEqual(s.snapshot(), before);
  for (const i of [-1, 6, '2', 0.5]) assert.throws(() => s.add(i), /source/);
  assert.deepEqual(s.snapshot(), before);
});

test('each demo chart uses the same period and displayed percentages add up exactly', () => {
  const month = statistics(30);
  const week = statistics(7);
  assert.deepEqual(month.rows.slice(-7), week.rows);
  for (const period of [month, week]) {
    const { total, segments, rows, tenths } = period;
    assert.equal(total, sum(rows.map(r => r.total)));
    assert.equal(total, sum(segments.map(s => s.amount)));
    assert.equal(sum(tenths), 1000);
    for (const [i, segment] of segments.entries()) {
      assert.equal(segment.amount, sum(rows.map(r => r.data[i])));
      assert.ok(Math.abs(tenths[i] - segment.amount / total * 1000) < 1);
      assert.equal(segment.from, i === 0 ? 0 : segments[i-1].to);
    }
    assert.equal(segments.at(-1).to, 100);
  }
  assert.throws(() => statistics(0), /days/);
});
