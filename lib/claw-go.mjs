import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { usageDay, isAllowedDate, LIMITS } from './daily-history.mjs';
import { readClawJournal } from './opencode-model-usage.mjs';

// Local, opt-in source bindings live outside public/. No prompts, user identifiers,
// credential values or file paths are part of the HTTP response.
const snapshots = new Map();
const validModel = /^[a-z0-9][a-z0-9._:/@+~-]{0,159}$/i;
const count = (n) => Number.isSafeInteger(n) && n >= 0 && n <= LIMITS.tokens;
const zero = () => ({ input: 0, cached: 0, cacheWrite: 0, output: 0, total: 0 });

export function uniqueGoSubscription(sub, subs) {
  return !!sub?.id && !!sub.provider && subs.filter(other =>
    other.id === sub.id || other.provider === sub.provider || (sub.keyRef && other.keyRef === sub.keyRef)).length === 1;
}

function emptySnapshot() {
  return { byProvider: new Map(), days: new Map(), skipSessions: new Set(),
    summary: { requests: 0, tokens: 0, unconfirmed: 0, excluded: 0, partial: false } };
}

async function ledgerRows(file) {
  // Keep ordinary quota-board installations compatible with Node versions without SQLite.
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(file, { readOnly: true, allowExtension: false });
  try {
    db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=50;');
    return db.prepare("SELECT e.id, e.kind, e.ts, e.detail, a.model FROM events e JOIN agents a ON a.id=e.id " +
      "WHERE a.provider='opencode-go' AND e.kind IN ('request','usage') ORDER BY e.seq LIMIT 100001").all();
  } finally {
    db.close();
  }
}

async function cachedRows(file, previous, next, reader) {
  const stat = await fs.lstat(file);
  if (!stat.isFile() || stat.size > 128 * 1024 * 1024) throw Error('Invalid local source');
  const version = [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(':');
  const canCache = !await fs.stat(file + '-wal').catch(() => null);
  const cached = previous.get(file);
  if (canCache && cached?.version === version) {
    next.set(file, cached);
    return cached.data;
  }
  const data = await reader(file);
  if (canCache) next.set(file, { version, data });
  return data;
}

async function listLedgers(dataDir, sources, snapshot) {
  const files = new Map();
  const register = (file, provider) => {
    if (files.has(file) && files.get(file) !== provider) {
      snapshot.summary.partial = true;
      files.set(file, null);
    } else files.set(file, provider);
  };
  for (const source of sources) {
    const location = path.resolve(dataDir, source.path);
    if (source.kind === 'file' && location.endsWith('.sqlite')) {
      register(location, source.provider);
      continue;
    }
    try {
      if (!(await fs.lstat(location)).isDirectory()) throw Error('Invalid directory');
      for (const item of await fs.readdir(location, { withFileTypes: true })) {
        if (source.kind === 'books' && item.isFile() && /^book-\d+\.sqlite$/.test(item.name)) {
          register(path.join(location, item.name), source.provider);
        } else if (source.kind === 'runs' && item.isDirectory() && /^[a-z][a-z0-9-]{2,39}$/.test(item.name)) {
          const file = path.join(location, item.name, 'ledger.sqlite');
          if (await fs.lstat(file).catch(() => null)) {
            register(file, Object.hasOwn(source.legacy || {}, item.name) ? source.legacy[item.name] : undefined);
          }
        }
      }
    } catch {
      snapshot.summary.partial = true;
    }
  }
  return files;
}

function recordLedger(records, rows, owner, summary) {
  if (rows.length > 100000) throw Error('Oversize ledger');
  const requests = new Set();
  const usage = new Map();
  for (const row of rows) {
    let q;
    try { q = JSON.parse(row.detail); } catch { summary.partial = true; continue; }
    if (!Number.isSafeInteger(q?.n) || q.n <= 0) { summary.partial = true; continue; }
    const key = JSON.stringify([row.id, q.n]);
    if (row.kind === 'request') { requests.add(key); continue; }
    const bill = q.providerBill;
    // Pre-metering releases did not attach a bill. Only a specifically bound
    // historical ledger may supply the account in that case.
    const provider = bill?.quotaProvider ?? owner;
    const invalid = owner === null || !provider || (owner && owner !== provider) ||
      (bill && (!['go', 'go-plus'].includes(bill.source) || bill.balanceUsd !== 0 || bill.estimated));
    const record = { provider, model: row.model, time: Date.parse(row.ts),
      input: q.input, cached: q.cached, cacheWrite: 0, output: q.output };
    if (invalid || (usage.has(key) && JSON.stringify(usage.get(key)) !== JSON.stringify(record))) usage.set(key, null);
    else usage.set(key, record);
  }
  for (const [key, record] of usage) {
    requests.delete(key);
    if (!record) { summary.excluded++; continue; }
    // A second copy of a ledger does not establish a second bill.
    putUnique(records, 'ledger:' + key + ':' + record.time, record);
  }
  summary.unconfirmed += requests.size;
}

function putUnique(records, key, record) {
  if (!records.has(key)) records.set(key, record);
  else if (JSON.stringify(records.get(key)) !== JSON.stringify(record)) records.set(key, null);
}

function aggregate(snapshot, records) {
  const { summary, byProvider, days } = snapshot;
  for (const record of records.values()) {
    const entry = byProvider.get(record?.provider);
    if (!entry || !Number.isFinite(record.time) || !validModel.test(record.model || '')) { summary.excluded++; continue; }
    const { input, cached, cacheWrite, output, model, provider } = record;
    const total = input + cached + cacheWrite + output;
    const day = usageDay(record.time);
    if (![input, cached, cacheWrite, output, total, summary.tokens + total].every(count) || !total ||
        !isAllowedDate(day) || (record.tokens != null && total !== record.tokens)) {
      summary.excluded++;
      continue;
    }
    for (const [k, n] of Object.entries({ input, cached, cacheWrite, output, total })) entry.tokens[k] += n;
    entry.requests++;
    summary.requests++;
    summary.tokens += total;
    const item = entry.models.get(model) || { name: model, tokens: 0, requests: 0 };
    item.tokens += total;
    item.requests++;
    entry.models.set(model, item);
    if (!days.has(day)) days.set(day, new Map());
    const providers = days.get(day);
    providers.set(provider, (providers.get(provider) || 0) + total);
  }
}

async function scan(dataDir, subs, home, previous, next) {
  const snapshot = emptySnapshot();
  const { summary, skipSessions, byProvider } = snapshot;
  const config = path.join(dataDir, 'claw-go.json');
  let spec;
  try {
    const stat = await fs.lstat(config);
    if (!stat.isFile() || stat.size > 1024 * 1024) throw Error('Invalid source manifest');
    spec = JSON.parse(await fs.readFile(config, 'utf8'));
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
  if (spec.version !== 1 || !Array.isArray(spec.subscriptions) || !Array.isArray(spec.sources)) throw Error('Invalid manifest');
  for (const binding of spec.subscriptions) {
    const sub = subs.find(s => s.id === binding.id && s.provider === binding.provider && s.keyRef === binding.keyRef);
    if (!uniqueGoSubscription(sub, subs) || !uniqueGoSubscription(binding, spec.subscriptions)) continue;
    byProvider.set(sub.provider, { id: sub.id, requests: 0, tokens: zero(), models: new Map() });
  }
  const records = new Map();
  const journalRoot = path.resolve(home, '.dsh', 'sessions');
  for (const id of spec.meteredSessions || []) skipSessions.add(id);
  // Exclude mirrored ACP journals already counted in the Claw ledger.
  const folders = await fs.readdir(journalRoot, { withFileTypes: true }).catch(() => []);
  for (const folder of folders) {
    if (!folder.isDirectory() || !/-\.claw-orchestrator-worktrees-swarm-/i.test(folder.name)) continue;
    for (const session of await fs.readdir(path.join(journalRoot, folder.name), { withFileTypes: true })) {
      if (session.isDirectory()) skipSessions.add(session.name);
    }
  }
  for (const journal of spec.journals || []) {
    const file = path.resolve(journalRoot, journal.path);
    if (!file.startsWith(journalRoot + path.sep) || !/^session\.v[34]\.jsonl\.zstd$/.test(path.basename(file))) {
      summary.partial = true;
      continue;
    }
    skipSessions.add(path.basename(path.dirname(file)));
    try {
      const decoded = await cachedRows(file, previous, next, readClawJournal);
      if (!decoded.readable || decoded.partial) summary.partial = true;
      for (const r of decoded.records) putUnique(records, 'message:' + r.id, r.provider === journal.provider ? r : null);
    } catch { summary.partial = true; }
  }
  const files = await listLedgers(dataDir, spec.sources, snapshot);
  for (const [file, provider] of files) {
    try {
      const rows = await cachedRows(file, previous, next, ledgerRows);
      recordLedger(records, rows, provider, summary);
    } catch { summary.partial = true; }
  }
  aggregate(snapshot, records);
  return snapshot;
}

// A short shared snapshot keeps the three independent UI requests in sync.
// A changed subscription mapping invalidates the result without rereading old ledgers.
export async function readClawGo(dataDir, subs, { home = os.homedir(), force = false } = {}) {
  if (!dataDir || !subs?.length) return null;
  const key = JSON.stringify([home, subs.map(({ id, provider, keyRef }) => [id, provider, keyRef])]);
  const old = snapshots.get(dataDir);
  if (old?.key === key && (old.pending || (!force && Date.now() < old.expires))) return old.result;
  const cache = { key, files: new Map(), pending: true };
  cache.result = scan(dataDir, subs, home, old?.files || new Map(), cache.files)
    .catch(() => {
      const snapshot = emptySnapshot();
      snapshot.summary.partial = true;
      return snapshot;
    })
    .finally(() => {
      cache.pending = false;
      cache.expires = Date.now() + 15000;
    });
  if (snapshots.size >= 8) snapshots.delete(snapshots.keys().next().value);
  snapshots.set(dataDir, cache);
  return cache.result;
}

// Overlay fresh API copies only. Keeping this separate from the max-per-day DSH
// archive prevents a refresh, account reassignment or removal from double counting.
export function addClawUsage(report, claw) {
  if (!claw) return report;
  const go = report.channels.find(channel => channel.id === 'opencode');
  if (!go) return report;
  const providers = { ...go.providers };
  const tokens = { ...go.tokens };
  const subs = go.subs.map(sub => {
    const extra = claw.byProvider.get(sub.provider);
    if (!extra || sub.id !== extra.id || sub.status === 'ambiguous') return sub;
    const amounts = { ...sub.tokens };
    for (const [key, value] of Object.entries(extra.tokens)) {
      amounts[key] = (amounts[key] || 0) + value;
      tokens[key] = (tokens[key] || 0) + value;
    }
    providers[sub.provider] = { sessions: 0, costCny: 0, ...providers[sub.provider], tokens: amounts };
    return { ...sub, tokens: amounts, dshTokens: sub.dshTokens ?? sub.tokens.total,
      claw: { tokens: extra.tokens, requests: extra.requests } };
  });
  const note = go.byom?.subscriptionId
    ? '本机会话、Claw 与反重力 BYOM 按订阅合计。金额仅估算会话成本，官网用量单列。'
    : '本机会话与 Claw 按订阅合计。金额仅估算会话成本，官网用量单列。';
  const updated = { ...go, subs, providers, tokens, claw: claw.summary, note };
  return { ...report, totalTokens: report.totalTokens + tokens.total - go.tokens.total,
    channels: report.channels.map(channel => channel === go ? updated : channel) };
}

export function addClawDays(series, claw) {
  for (const entry of series) {
    const providers = claw?.days.get(entry.date);
    if (!providers) continue;
    entry.opencodeByProvider = { ...entry.opencodeByProvider };
    entry.clawByProvider = Object.fromEntries(providers);
    for (const [provider, tokens] of providers) {
      entry.opencodeByProvider[provider] = (entry.opencodeByProvider[provider] || 0) + tokens;
      entry.opencodeTokens += tokens;
    }
  }
}
