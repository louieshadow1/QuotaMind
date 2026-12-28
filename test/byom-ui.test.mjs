import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const source = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const js = ['el','recordedTokens','recordedGoTokens','recordedUsage','renderByomBreakdown'].map(name => {
  const start = source.indexOf('function ' + name + '(');
  assert.ok(start >= 0);
  return source.slice(start, source.indexOf('\n}', start) + 2);
}).join('\n');

class Node {
  constructor(tag, doc = null) {
    this.tag = tag; this.children = []; this.textContent = ''; this.parentNode = null;
    this.className = ''; this.id = ''; this.open = false; this.title = '';
    this.dataset = {};
    this.attributes = {};
    this.style = { setProperty() {}, backgroundColor: '' };
    this.classList = { add: (...names) => {
      const set = new Set(this.className.split(/\s+/).filter(Boolean));
      for (const n of names) set.add(n);
      this.className = [...set].join(' ');
    } };
    this.doc = doc;
  }
  get text() { return [this.textContent, ...this.children.map(c => c.text)].filter(Boolean).join(' '); }
  append(...children) {
    for (const raw of children) {
      const c = typeof raw === 'string' || typeof raw === 'number'
        ? Object.assign(new Node('#text', this.doc), { textContent: String(raw) })
        : raw;
      if (!c) continue;
      c.parentNode = this;
      if (c.id && this.doc) this.doc.byId.set(c.id, c);
      this.children.push(c);
    }
  }
  setAttribute(name, value) { this.attributes[name] = String(value); }
  insertBefore(node, ref) {
    const idx = this.children.indexOf(ref);
    if (idx >= 0) this.children.splice(idx, 0, node);
    else this.children.push(node);
    node.parentNode = this;
    return node;
  }
  prepend(...children) {
    for (let i = children.length - 1; i >= 0; i--) {
      const raw = children[i];
      const c = typeof raw === 'string' || typeof raw === 'number'
        ? Object.assign(new Node('#text', this.doc), { textContent: String(raw) })
        : raw;
      c.parentNode = this;
      if (c.id && this.doc) this.doc.byId.set(c.id, c);
      this.children.unshift(c);
    }
  }
  before(sibling) {
    const parent = this.parentNode;
    const node = sibling;
    if (!parent) {
      if (node.id && this.doc) this.doc.byId.set(node.id, node);
      this.doc.unmounted.push(node);
      return;
    }
    const idx = parent.children.indexOf(this);
    if (idx >= 0) parent.children.splice(idx, 0, node);
    else parent.children.push(node);
    node.parentNode = parent;
    if (node.id && this.doc) this.doc.byId.set(node.id, node);
  }
  remove() {
    if (this.parentNode) {
      const idx = this.parentNode.children.indexOf(this);
      if (idx >= 0) this.parentNode.children.splice(idx, 1);
      this.parentNode = null;
    }
    if (this.id && this.doc?.byId.get(this.id) === this) this.doc.byId.delete(this.id);
  }
  replaceChildren(...children) {
    for (const old of this.children) {
      if (old.id && this.doc?.byId.get(old.id) === old) this.doc.byId.delete(old.id);
      old.parentNode = null;
    }
    this.children = [];
    this.append(...children);
  }
  closest(sel) {
    let cur = this;
    while (cur) {
      if (matchesSelector(cur, sel)) return cur;
      cur = cur.parentNode;
    }
    return null;
  }
  add(tag) { const n = new Node(tag, this.doc); this.append(n); return n; }
  insertRow() { return this.add('tr'); }
  insertCell() { return this.add('td'); }
  createTHead() { return this.add('thead'); }
  createTBody() { return this.add('tbody'); }
  querySelector(key) {
    for (const c of this.children) {
      if (matchesSelector(c, key)) return c;
      const child = c.querySelector(key);
      if (child) return child;
    }
    return null;
  }
}

function matchesSelector(node, key) {
  if (node.tag === key || '#' + node.id === key) return true;
  const attr = /^\[data-series-key="(.+)"\]$/.exec(key);
  if (attr) return node.dataset.seriesKey === attr[1];
  if (key.startsWith('.') && node.className) {
    const classes = node.className.split(/\s+/);
    const parts = key.slice(1).split('.');
    return parts.every((p) => classes.includes(p));
  }
  return false;
}

function fixture({ withSummary = true } = {}) {
  const codex = { id:'codex', tokens:{ total:900 }, accounts:[{ cached:true }],
    byom:{ requests:2, tokens:{ total:220 }, models:[{model:'Astra',total:120},{model:'Sol',total:100}] } };
  const go = { id:'opencode', scope:'subscriptions', tokens:{ total:630 },
    byom:{ requests:1, tokens:{ total:230 }, models:[{model:'Go',total:230}] },
    subs:[{ name:'Example', provider:'opencode-go', tokens:{ total:400 }, dshTokens:370, claw:{tokens:{total:30}}, legacyTokens:16 }],
    claw:{ unconfirmed:2 } };
  const google = {id:'antigravity', tokens:{total:240}, requests:1, byPool:{gemini:{total:210}}};
  const state = { usage:{channels:[codex, go, google]}, dailyData:{
    history:{firstDate:'2026-01-01'}, series:[{date:'2026-01-01',codexByomLocal:true,codexByomTokens:220}],
    totals:{codexTokens:1120, opencodeTokens:630, opencodeOtherTokens:80, antigravityTokens:240} } };
  const doc = {
    byId: new Map(),
    unmounted: [],
    createElement(tag) { return new Node(tag, doc); },
    querySelector(sel) {
      if (sel.startsWith('#') && sel.includes(' ')) return null;
      return doc.byId.get(sel.startsWith('#') ? sel.slice(1) : sel) || null;
    },
    activeElement: null
  };
  let summaryCard = null;
  const usageCardsEl = {
    querySelector(sel) {
      if (sel === '.usage-summary') return summaryCard;
      if (sel === '#byom-breakdown') return doc.byId.get('byom-breakdown') || null;
      return null;
    },
    before(box) {
      if (box.id) doc.byId.set(box.id, box);
      doc.unmounted.push(box);
    }
  };
  if (withSummary) {
    summaryCard = new Node('article', doc);
    summaryCard.className = 'usage-card total usage-summary';
    summaryCard.append(new Node('div', doc));
    const footer = new Node('div', doc);
    footer.className = 'usage-stale-line';
    summaryCard.append(footer);
  }
  const ctx = {
    state,
    goAccount: s => {
      const raw = s.name || s.subscription || '';
      const label = String(raw).replace(/^opencode\s+go\s*[（(](.+)[）)]$/i, '$1').trim().replace(/^github$/i, 'GitHub');
      const kind = /outlook/i.test(label) ? 'outlook' : /google/i.test(label) ? 'google' : /github/i.test(label) ? 'github' : 'custom';
      return { label, kind };
    },
    fmtTokens: n => Number(n) >= 1e4 ? `${(Number(n)/1e4).toFixed(1)} 万` : String(Number(n) || 0),
    providerMark: ch => new Node('i', doc),
    goAccountMark: kind => new Node('span', doc),
    usagePalette: () => ({ codex:['#c15f3c'], opencode:['#7e8f6b'], antigravity:['#2563eb'] }),
    document: doc,
    usageCardsEl
  };
  runInNewContext(js, ctx, { timeout: 2000 });
  return {
    state, codex, go, doc, usageCardsEl, summaryCard,
    render() { ctx.renderByomBreakdown(); return doc.byId.get('byom-breakdown') || doc.unmounted.at(-1); }
  };
}

test('分账折叠默认收起并内嵌在累计用量卡底部，表内保留各渠道与差额核对', () => {
  const f = fixture();
  const beforeRender = f.render();
  assert.equal(beforeRender.open, false);
  const card = f.summaryCard;
  assert.equal(beforeRender.parentNode, card);
  assert.equal(card.children.at(-1).className, 'usage-stale-line');
  assert.equal(card.children.at(-2), beforeRender);
  assert.match(beforeRender.text, /反重力分账与核对/);
  assert.match(beforeRender.text, /Astra 120 Sol 100/);
  assert.match(beforeRender.text, /反重力原生 1 次 210 .*归档比本机多 30 含历史归档 240/);
  assert.match(beforeRender.text, /累计 900，含 1 个历史快照/);
  assert.match(beforeRender.text, /归档比累计多 300，差额来自 Codex 本机估算 \+220 和 其它路由 \+80/);
  assert.match(beforeRender.text, /Example 370 30 400 反重力 BYOM — — 230/);
  assert.match(beforeRender.text, /16 个历史 token 仅有汇总/);
  assert.match(beforeRender.text, /2 条待确认/);
  assert.equal(beforeRender.querySelector('.byom-subs'), null);
});

test('刷新保留折叠选择，不比较截断日期范围或过期数据', () => {
  const f = fixture();
  const first = f.render();
  assert.equal(first.open, false);
  first.open = true;
  const second = f.render();
  assert.equal(second, first);
  assert.equal(second.open, true);
  second.open = false;
  f.state.dailyData.series[0].date = '2026-02-01';
  const third = f.render();
  assert.doesNotMatch(third.text, /差额/);
  assert.equal(third.open, false);
  f.state.dailyData.series[0].date = '2026-01-01';
  f.state.dailyFailed = true;
  assert.doesNotMatch(f.render().text, /差额/);
});

test('旧版没有路由时隐藏，纯本机回退只计一次，且无摘要卡时走回退挂载', () => {
  const f = fixture();
  delete f.go.byom;
  f.codex.byom.includedInLocal = true;
  const text = f.render().text;
  assert.match(text, /计入本机估算/);
  assert.doesNotMatch(text, /账户累计|OpenCode Go 路由/);
  delete f.codex.byom;
  f.render();
  assert.equal(f.doc.byId.get('byom-breakdown'), undefined);
  const fallback = fixture({ withSummary: false });
  const mounted = fallback.render();
  assert.equal(mounted.open, false);
  assert.equal(fallback.doc.unmounted.at(-1), mounted);
});

test('累计用量卡内联展示 Codex 路由行与反重力历史归档行，不重复追加旧脚注', () => {
  const start = source.indexOf('function renderUsage(');
  assert.ok(start >= 0);
  const body = source.slice(start, source.indexOf('\nasync function loadUsage(', start));
  assert.match(body, /ub-account-route/);
  assert.match(body, /反重力 BYOM/);
  assert.match(body, /历史归档/);
  assert.doesNotMatch(body, /codexNotes\.push\(`反重力 BYOM/);
});

test('热力图区分路由和订阅，官方日数据到达后不重复拆分 Codex', () => {
  const start = source.indexOf('function byomDailySources(');
  assert.ok(start >= 0);
  const ctx = {};
  runInNewContext(source.slice(start, source.indexOf('\n}', start) + 2), ctx, { timeout: 2000 });
  const today = { codexTokens:220, codexByomLocal:true, codexByomTokens:220,
    opencodeTokens:630, opencodeByProvider:{ 'opencode-go':400, 'antigravity-byom':230 } };
  const official = { codexTokens:900, codexByomLocal:false, codexByomTokens:120 };
  const history = structuredClone([today, official]);
  const info = ctx.byomDailySources([today, official]);
  assert.equal(info.codexLabel, 'Codex（含本机估算）');
  assert.equal(info.rows.length, 2);
  const go = info.rows.find(r => r.key === 'route:go'), cx = info.rows.find(r => r.key === 'route:codex');
  assert.equal(go.getValue(today) + today.opencodeByProvider['opencode-go'], today.opencodeTokens);
  assert.equal(go.getValue(official), 0);
  assert.equal(cx.getValue(today), 220);
  assert.equal(cx.getValue(official), 0);
  assert.deepEqual([today, official], history);
  assert.equal(ctx.byomDailySources([official]).codexLabel, 'Codex（官方按天）');
  assert.equal(ctx.byomDailySources([official]).rows.length, 0);
  assert.equal(ctx.byomDailySources([{}]).rows.length, 0);
});

test('绑定模式：分账说明与五列表格展示登记目标且不再平铺未绑定 BYOM 行', () => {
  const f = fixture();
  f.codex.byom = { requests: 12, tokens: { total: 1200 }, accountId: 'account-alpha', accountName: 'Alpha',
    models: [{ model: 'gpt-6.2-sol', total: 800 }] };
  f.codex.accounts = [{ id: 'account-alpha', name: 'Alpha', displayName: 'Alpha', lifetimeTokens: 42000 }];
  f.go.tokens = { total: 455000 };
  f.go.byom = { requests: 68, tokens: { total: 5000 }, subscriptionId: 'go-third',
    subscriptionName: 'Opencode Go （Team C）', provider: 'opencode',
    models: [{ model: 'deepseek-v4.1-flash', total: 5000 }] };
  f.go.subs = [
    { id: 'go-first', name: 'Opencode Go （Team A）', provider: 'opencode-go', tokens: { total: 240000 }, dshTokens: 200000, claw: { tokens: { total: 40000 } } },
    { id: 'go-second', name: 'Opencode Go （Team B）', provider: 'opencode-test-b', tokens: { total: 80000 }, dshTokens: 80000 },
    { id: 'go-third', name: 'Opencode Go （Team C）', provider: 'opencode',
      tokens: { total: 135000 }, dshTokens: 120000,
      claw: { tokens: { total: 10000 } }, byom: { requests: 68, tokens: { total: 5000 } } }
  ];
  f.state.dailyData = null;
  const box = f.render();
  const text = box.text;

  assert.match(text, /已登记至 Alpha，账户累计不再加一次/);
  assert.match(text, /已登记至 Team C 订阅，计入 Go 合计/);
  assert.match(text, /来源 会话记录 另计 Claw 反重力 BYOM 合计/);
  const table = box.querySelector('table');
  const headers = table.children[0].children[0].children.map(c => c.textContent);
  assert.deepEqual(headers, ['来源', '会话记录', '另计 Claw', '反重力 BYOM', '合计']);
  const rows = table.children[1].children;
  assert.equal(rows.length, 3);
  const thirdRow = rows.find(r => r.text.includes('Team C'));
  assert.ok(thirdRow);
  assert.match(thirdRow.text, /120,000.*10,000.*5,000.*135,000/);
  assert.equal(rows.some(r => r.text.includes('反重力 BYOM')), false);
});

function createUsageRenderer() {
  const fns = ['el', 'providerMark', 'overviewAmount', 'usageBreakdownItem', 'fmtTokens', 'fmtShare',
    'recordedTokens', 'recordedGoTokens', 'recordedUsage', 'disambiguateAccountName',
    'renderCodexAmounts', 'renderUsage', 'renderByomBreakdown'];
  const snippet = fns.map(name => {
    const start = source.indexOf('function ' + name + '(');
    assert.ok(start >= 0, name);
    return source.slice(start, source.indexOf('\n}', start) + 2);
  }).join('\n');

  function runUsage(usage, series = []) {
    const doc = {
      byId: new Map(),
      createElement(tag) { return new Node(tag, doc); },
      querySelector(sel) {
        if (sel.startsWith('#') && sel.includes(' ')) return null;
        return doc.byId.get(sel.startsWith('#') ? sel.slice(1) : sel) || null;
      },
      activeElement: null
    };
    const usageRoot = new Node('section', doc);
    usageRoot.id = 'usage';
    usageRoot.hidden = false;
    const usageCardsEl = new Node('div', doc);
    usageCardsEl.id = 'usage-cards';
    usageRoot.append(usageCardsEl);
    doc.byId.set('usage', usageRoot);
    doc.byId.set('usage-cards', usageCardsEl);
    const totalRoot = new Node('section', doc);
    totalRoot.id = 'total';
    totalRoot.hidden = false;
    const usageShareEl = new Node('div', doc);
    usageShareEl.id = 'usage-share-chart';
    totalRoot.append(usageShareEl);
    doc.byId.set('total', totalRoot);
    const ctx = {
      usageCardsEl,
      usageShareEl,
      usageUpdatedEl: new Node('span', doc),
      shareScope: 'period',
      state: { usage, usageFailed: false, dailyData: { series }, byomOpen: false, data: null },
      usagePalette: () => ({ codex: [['#c15f3c', '#d27c5f'], '#111'], opencode: [['#7e8f6b', '#9aa889'], '#222'],
        antigravity: ['#2563eb', '#4f83ef'], deepseek: ['#bb8a52', '#d4aa7b'], geminiWeb: ['#7c3aed', '#a377f3'] }),
      moduleColor: (_k, d) => d,
      fmtTokens: n => Number(n) >= 1e8 ? `${(Number(n) / 1e8).toFixed(2)} 亿` : `${(Number(n) / 1e4).toFixed(1)} 万`,
      fmtShare: n => `${Number(n).toFixed(1)}%`,
      displayedArchive: null,
      shareScope: 'channel',
      renderUsageShare() {},
      renderRecentUsage() {},
      renderByomBreakdown() {},
      providerMark: (channel) => { const n = new Node('i', doc); n.className = 'mark-' + channel; return n; },
      openCodeMark: () => { const n = new Node('i', doc); n.className = 'mark-opencode'; return n; },
      goAccount: provider => {
        const label = provider.name || provider.subscription;
        if (/Google/i.test(label)) return { kind: 'google', label: 'Google' };
        if (/GitHub/i.test(label)) return { kind: 'github', label: 'GitHub' };
        if (/Team C/i.test(label)) return { kind: 'custom', label: 'Team C' };
        return { kind: 'custom', label };
      },
      goAccountMark: kind => { const n = new Node('span', doc); n.className = 'go-mark-' + kind; return n; },
      quotaIcon: () => new Node('span', doc),
      dateSpan: () => '近 7 天',
      document: doc
    };
    runInNewContext(snippet, ctx, { timeout: 2000 });
    ctx.renderUsage(usage);
    return usageCardsEl.querySelector('.usage-summary') || usageCardsEl;
  }

  return runUsage;
}

test('Gemini 网页端总览按账号读取 tokens.total，保留空账号的零值', () => {
  const render = createUsageRenderer();
  const card = render({
    generatedAt: new Date().toISOString(),
    channels: [{
      id: 'gemini-web', tokens: { total: 8765 },
      accounts: [
        { name: '主账号', authIndex: 0, tokens: { total: 0 } },
        { name: '备用', authIndex: 1, tokens: { total: 8765 } }
      ]
    }]
  });
  const item = card.querySelector('[data-series-key="geminiWebTokens"]');
  assert.equal(item.querySelector('.ub-value').text, '8765');
  const rows = item.querySelector('.ub-accounts').children.filter(row => row.className === 'ub-account');
  assert.deepEqual(rows.map(row => row.querySelector('.ub-account-value').text), ['0', '8765']);
});

test('renderUsage 与 renderCodexAmounts：绑定后内联标含 BYOM，不把已绑定订阅当未绑定行', () => {
  const runUsage = createUsageRenderer();
  // 绑定状态：Alpha 含 BYOM，Team C 为含 Claw · BYOM，无浮动的未绑定反重力 BYOM 行
  const boundUsage = {
    generatedAt: new Date().toISOString(),
    channels: [
      { id: 'codex', source: 'official', tokens: { total: 900 }, records: 2,
        byom: { requests: 12, tokens: { total: 1200 }, accountId: 'account-alpha', accountName: 'Alpha',
          models: [{ model: 'gpt-6.2-sol', total: 800 }] },
        accounts: [
          { id: 'account-alpha', name: 'Alpha', displayName: 'Alpha', lifetimeTokens: 52000, byom: { requests: 12, tokens: { total: 1200 }, models: [{ model: 'gpt-6.2-sol', total: 800 }] } },
          { id: 'account-beta', name: 'Beta', displayName: 'Beta', lifetimeTokens: 20000 }
        ] },
      { id: 'opencode', scope: 'subscriptions', tokens: { total: 108000 }, costCny: 1.2,
        byom: { requests: 68, tokens: { total: 5000 }, subscriptionId: 'go-third', subscriptionName: 'Opencode Go （Team C）', provider: 'opencode' },
        subs: [
          { id: 'go-third', name: 'Opencode Go （Team C）', provider: 'opencode', tokens: { total: 108000 }, dshTokens: 53000,
            claw: { requests: 2, tokens: { total: 50000 } }, byom: { requests: 68, tokens: { total: 5000 }, models: [{ model: 'flash', total: 5000 }] } }
        ] }
    ]
  };
  const boundCard = runUsage(boundUsage);
  const boundCodex = boundCard.querySelector('[data-series-key="codexTokens"]');
  assert.match(boundCodex.text, /Alpha.*官方累计 · 含 BYOM.*5\.2 万/);
  assert.match(boundCodex.text, /Beta.*官方累计.*2\.0 万/);
  assert.doesNotMatch(boundCodex.text, /ub-account-route/);
  assert.equal(boundCodex.querySelector('.ub-account-route'), null);
  const boundGo = boundCard.querySelector('[data-series-key="opencodeTokens"]');
  assert.match(boundGo.text, /Team C.*含 Claw · BYOM.*10\.8 万/);
  assert.doesNotMatch(boundGo.text, /未绑定订阅/);
  assert.equal(boundGo.querySelector('.ub-account-route'), null);
  const goAccountRow = boundGo.querySelector('.ub-account');
  assert.match(goAccountRow.title, /其中反重力 BYOM 68 次/);
  assert.equal(goAccountRow.querySelector('.go-mark-custom') !== null, true);

  // 未绑定状态：Codex 与 Go 均保留浮动反重力 BYOM 行
  const unboundUsage = {
    generatedAt: new Date().toISOString(),
    channels: [
      { id: 'codex', source: 'official', tokens: { total: 900 }, records: 2,
        byom: { requests: 2, tokens: { total: 220 }, includedInLocal: false, models: [{ model: 'Astra', total: 120 }] },
        accounts: [{ id: 'account-alpha', name: 'Alpha', displayName: 'Alpha', lifetimeTokens: 52000 }] },
      { id: 'opencode', scope: 'subscriptions', tokens: { total: 630 }, costCny: 1,
        byom: { requests: 1, tokens: { total: 230 }, models: [{ model: 'Go', total: 230 }] },
        subs: [{ id: 'go-third', name: 'Opencode Go （Team C）', provider: 'opencode', tokens: { total: 400 } }] }
    ]
  };
  const unboundCard = runUsage(unboundUsage);
  const unboundCodex = unboundCard.querySelector('[data-series-key="codexTokens"]');
  assert.match(unboundCodex.text, /反重力 BYOM.*仅列来源.*220/);
  assert.ok(unboundCodex.querySelector('.ub-account-route'));
  const unboundGo = unboundCard.querySelector('[data-series-key="opencodeTokens"]');
  assert.match(unboundGo.text, /反重力 BYOM.*未绑定订阅.*230/);
  assert.ok(unboundGo.querySelector('.ub-account-route'));
});

test('goTokenEquation 与 goClawBreakdown/goByomBreakdown：含 BYOM 订阅的算术等式与分项拆解完整', () => {
  const fns = ['el', 'goTokenEquation', 'goClawBreakdown', 'goByomBreakdown'];
  const snippet = fns.map(name => {
    const start = source.indexOf('function ' + name + '(');
    assert.ok(start >= 0, name);
    return source.slice(start, source.indexOf('\n}', start) + 2);
  }).join('\n');
  const doc = { createElement(tag) { return new Node(tag, doc); } };
  const ctx = {
    quotaIcon: () => new Node('span', doc),
    providerMark: (channel) => { const n = new Node('i', doc); n.className = 'mark-' + channel; return n; },
    document: doc
  };
  runInNewContext(snippet, ctx, { timeout: 2000 });
  const current = {
    dshTokens: 3971,
    tokens: { total: 4271 },
    claw: { requests: 2, tokens: { input: 30, cached: 40, cacheWrite: 10, output: 20, total: 100 } },
    byom: { requests: 5, tokens: { input: 60, cached: 120, cacheWrite: 0, output: 20, total: 200 },
      models: [{ model: 'deepseek-v4.1-flash', total: 200 }] }
  };
  const eq = '本机会话 3,971 + Claw 100 + 反重力 BYOM 200 = 4,271 Token。输入已扣除缓存，官网累计单列。';
  assert.equal(ctx.goTokenEquation(current), eq);
  const clawBlock = ctx.goClawBreakdown(current, {});
  assert.equal(clawBlock.title, eq);
  assert.match(clawBlock.text, /其中 Claw 2 次请求 100 Token 输入 30 缓存 50 输出 20/);
  const byomBlock = ctx.goByomBreakdown(current);
  assert.equal(byomBlock.className, 'go-claw go-byom');
  assert.ok(byomBlock.title.startsWith(eq));
  assert.match(byomBlock.title, /模型：deepseek-v4\.1-flash 200。/);
  assert.match(byomBlock.text, /其中反重力 BYOM 5 次请求 200 Token 输入 60 缓存 120 输出 20/);
  assert.equal(byomBlock.querySelector('.mark-antigravity') !== null, true);
});

test('createGoModelCard：模型用量日志合计注明含 Claw、反重力 BYOM 并在提示中给精确拆分', () => {
  const fns = ['el', 'fmtShare', 'createGoModelRow', 'createGoModelCard'];
  const snippet = fns.map(name => {
    const start = source.indexOf('function ' + name + '(');
    assert.ok(start >= 0, name);
    return source.slice(start, source.indexOf('\n}', start) + 2);
  }).join('\n');
  const doc = { createElement(tag) { return new Node(tag, doc); } };
  const entry = {
    id: 'go-third', provider: 'opencode', status: 'ok', totalTokens: 132000,
    clawTokens: 82536, byomTokens: 16959,
    models: [{ name: 'deepseek-v4.1-flash', tokens: 132000, requests: 218 }]
  };
  const ctx = {
    state: { goModels: { status: 'ok', partial: false, subscriptions: [entry] } },
    goModelEntry: () => entry,
    activeGoCycleEnd: () => null,
    savedGoEstimate: () => null,
    goEstimateSyncHint: () => '',
    goEstimateImportButton: () => new Node('button', doc),
    fmtTokens: n => `${(Number(n) / 1e4).toFixed(1)} 万`,
    fmtShare: n => `${Number(n).toFixed(1)}%`,
    document: doc
  };
  runInNewContext(snippet, ctx, { timeout: 2000 });
  const card = ctx.createGoModelCard({ subscription: 'go-third', name: 'Team C', status: 'ok', windows: [] });
  const note = card.querySelector('.go-log-note');
  assert.ok(note);
  assert.match(note.text, /日志合计 13\.2 万 Token（含 Claw、反重力 BYOM）/);
  assert.match(note.title, /其中 Claw 82,536 Token/);
  assert.match(note.title, /其中反重力 BYOM 16,959 Token/);
});

test('dailyDetailLines：按日热力图提示展示 BYOM 登记目标与订阅内拆分', () => {
  const snippet = source.slice(source.indexOf('function dailyDetailLines('), source.indexOf('\n}', source.indexOf('function dailyDetailLines(')) + 2);
  const ctx = {
    fmtTokens: n => `${Math.round(Number(n) / 1000)}k`,
    accountLabel: id => id === 'account-alpha' ? 'Alpha' : id,
    providerLabel: p => p === 'opencode' ? 'Opencode Go （Team C）' : p
  };
  runInNewContext(snippet, ctx, { timeout: 2000 });
  const entry = {
    codexTokens: 5000, codexByomLocal: true, codexByomTokens: 400, codexByomAccountId: 'account-alpha',
    opencodeTokens: 4300,
    opencodeByProvider: { opencode: 4300 },
    clawByProvider: { opencode: 800 },
    byomByProvider: { opencode: 500 }
  };
  const cx = ctx.dailyDetailLines(entry, { key: 'codexTokens' });
  assert.ok(cx.some(line => /反重力 BYOM · 0k（已登记至 Alpha · 本机估算）/.test(line.replace('1k', '0k')) || /反重力 BYOM · .*（已登记至 Alpha · 本机估算）/.test(line)));
  assert.match(cx.join('\n'), /已登记至 Alpha · 本机估算/);
  const go = ctx.dailyDetailLines(entry, { key: 'opencodeTokens' });
  assert.ok(go.some(line => /Opencode Go （Team C）：.*（含 Claw .*含 BYOM .*）/i.test(line)));
  const sub = ctx.dailyDetailLines(entry, { key: 'sub:opencode' });
  assert.ok(sub.includes('其中 Claw：1k') || sub.some(line => line.includes('其中 Claw：')));
  assert.ok(sub.some(line => line.includes('其中反重力 BYOM：')));
  const officialEntry = { ...entry, codexByomLocal: false };
  const acc = ctx.dailyDetailLines(officialEntry, { key: 'acc:account-alpha' });
  assert.ok(acc.some(line => line.includes('其中反重力 BYOM：') && line.includes('已计入官方按天')));
  assert.equal(ctx.dailyDetailLines(officialEntry, { key: 'acc:other' }).length, 0);
});
