import { promises as fs } from 'node:fs';
import { createReadStream } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import readline from 'node:readline';
import { expandHome } from './config.mjs';
import { codexAuthenticatedJson, CODEX_PROFILE_URL } from './adapters.mjs';
import { planMetaFor, windowKindFromSeconds } from './plan.mjs';
import { calendarDayRange, isAllowedDate, LIMITS, sanitizeNumber, usageDay } from './daily-history.mjs';
import { collectAntigravityUsage } from './antigravity.mjs';
import { collectGeminiWebUsage } from './gemini-web.mjs';
import { uniqueGoSubscription } from './claw-go.mjs';
import { resolveCodexByomAccount, resolveOpencodeByomSubscription } from './byom-bindings.mjs';

function num(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

// ---------------------------------------------------------------- 计划 / 窗口 / 多账号汇总（v1.8.x）

/** 窗口秒数 → {kind,key,label}；lib/plan.mjs 已按 18000/604800/2592000 等派生，这里只做防御式调用。 */
function windowKindFor(seconds) {
  if (!Number.isFinite(seconds) || seconds <= 0) return null;
  if (typeof windowKindFromSeconds !== 'function') return null;
  try {
    const info = windowKindFromSeconds(seconds);
    return info && typeof info === 'object' ? info : null;
  } catch {
    return null;
  }
}

/**
 * 统一 Codex 窗口形状：kind 由 limit_window_seconds 派生；已知秒数时以秒数为准重新派生 key/label，
 * 这样 7 天窗口即使被旧快照写成 「5 小时」也能纠正。未知秒数保留原 key/label，kind 为 custom。
 */
export function deriveCodexWindow(window) {
  if (!window || typeof window !== 'object') return window;
  const seconds = num(window.windowSeconds);
  const info = windowKindFor(seconds);
  if (!info) return { ...window, kind: window.kind || 'custom' };
  return {
    ...window,
    key: info.key || window.key,
    label: info.label || window.label,
    kind: info.kind || 'custom'
  };
}

/** history 快照的 key（'id:<account_id>'）→ account_id；其它 key（live / cfg:…）返回 null。 */
export function accountIdFromHistoryKey(key) {
  const text = typeof key === 'string' ? key : '';
  return text.startsWith('id:') && text.length > 3 ? text.slice(3) : null;
}

/** 账号短 id（前 8 位），只用于展示消歧，不是凭据。 */
export function shortAccountId(accountId) {
  const text = typeof accountId === 'string' ? accountId : '';
  return text.length > 8 ? text.slice(0, 8) : text;
}

/**
 * 同一显示名出现多个账号时追加短 accountId。
 * 单号或拿不到 id 时保持原名不变；返回 Map<索引, 展示名>。
 */
export function disambiguateNames(entries = []) {
  const list = (Array.isArray(entries) ? entries : []).map((entry, index) => ({
    index,
    id: entry && entry.id ? String(entry.id) : null,
    name: entry && entry.name ? String(entry.name).trim() : ''
  }));
  const counts = new Map();
  for (const item of list) counts.set(item.name, (counts.get(item.name) || 0) + 1);
  const out = new Map();
  for (const item of list) {
    const duplicated = (counts.get(item.name) || 0) > 1 && item.id;
    out.set(item.index, duplicated ? item.name + ' · ' + shortAccountId(item.id) : item.name);
  }
  return out;
}

/**
 * 给一张 Codex 卡补齐 accountId / planMeta / windows[].kind。
 * 返回新对象，不改动入参（buildSnapshot 的缓存与 stale 复用都依赖原对象）。
 */
export function decorateCodexProvider(provider, { accountId = null } = {}) {
  if (!provider || typeof provider !== 'object') return provider;
  const windows = Array.isArray(provider.windows) ? provider.windows.map(deriveCodexWindow) : [];
  let planMeta = provider.planMeta && typeof provider.planMeta === 'object' ? provider.planMeta : null;
  if (!planMeta && typeof planMetaFor === 'function') {
    try {
      planMeta = planMetaFor(provider.plan || null) || null;
    } catch {
      planMeta = null;
    }
  }
  return {
    ...provider,
    accountId: provider.accountId || accountId || null,
    planMeta,
    windows
  };
}

/** 一个账号的「登录/额度是否有效」：实时 ok，或 stale 但仍有历史快照（非 historyOnly 的历史遗留卡）。 */
function isActiveCodexAccount(provider, windows) {
  if (!provider) return false;
  if (provider.status === 'ok') return true;
  if (provider.status !== 'stale') return false;
  if (provider.historyOnly === true) return false; // 已不在登录/归档列表，只剩历史快照
  return windows.length > 0;
}

/**
 * /api/quota 根字段 codexSummary：多号同登时的账号汇总。
 * 多张 Codex 卡各自独立；这里把每张卡的 accountId/计划/窗口/更新时间收敛成前端可直接消费的一行。
 * active = status ok，或 stale 但有历史额度快照（historyOnly 不算，因为它已不登录）；
 * multi = active >= 2（多号同登判定）。
 */
export function buildCodexSummary(providers = []) {
  const accounts = [];
  let active = 0;
  for (const raw of Array.isArray(providers) ? providers : []) {
    if (!raw || raw.kind !== 'codex') continue;
    const accountId = raw.accountId || accountIdFromHistoryKey(raw.historyKey);
    const provider = decorateCodexProvider(raw, { accountId });
    const windows = (provider.windows || []).map((window) => ({
      key: window.key || null,
      kind: window.kind || 'custom',
      label: window.label || null,
      usedPercent: num(window.usedPercent),
      resetAt: window.resetAt || null
    }));
    // 既拿不到 account_id、也没有任何额度数据的错误占位卡（如登录态文件缺失）不算一个账号；
    // 有 account_id 或历史窗口的都计入，保证汇总行与卡片一一对应。
    if (!accountId && windows.length === 0) continue;
    if (isActiveCodexAccount(provider, windows)) active += 1;
    accounts.push({
      id: accountId,
      name: String(provider.name || '').replace(/^Codex · /, '') || 'Codex',
      plan: provider.plan || null,
      planName: (provider.planMeta && provider.planMeta.name) || null,
      status: typeof provider.status === 'string' ? provider.status : 'error',
      updatedAt: provider.fetchedAt || provider.checkedAt || null,
      windows
    });
  }
  // 同名多号时追加短 accountId，单号保持原名。
  const displayNames = disambiguateNames(accounts);
  return {
    total: accounts.length,
    active,
    multi: active >= 2,
    accounts: accounts.map((account, index) => ({ ...account, name: displayNames.get(index) }))
  };
}

/** 从 daily-history 的 days（或 {days} 对象）收集所有出现过的 codexByAccount 键，含已移除账号的孤儿键。 */
export function collectCodexByAccountKeys(days) {
  const source = days && typeof days === 'object' && days.days && typeof days.days === 'object' ? days.days : days;
  const keys = new Set();
  if (!source || typeof source !== 'object') return [];
  for (const entry of Object.values(source)) {
    const map = entry && entry.codexByAccount;
    if (!map || typeof map !== 'object') continue;
    for (const [key, value] of Object.entries(map)) {
      if (!key) continue;
      if (!(Number(value) > 0)) continue;
      keys.add(String(key));
    }
  }
  return [...keys];
}

/** 孤儿账号（只有 codexByAccount 历史、没有任何账号元信息）的展示名：短 id + 未知账号，不裸 UUID。 */
export function orphanAccountName(accountId) {
  const short = shortAccountId(accountId);
  return '未知账号 · ' + (short || 'codex');
}

/**
 * /api/daily 根字段 codexAccounts：{id,name,planName}，供热力图 tooltip 把 codexByAccount 的 key
 * 还原成账号名。历史快照（codex-history.json）提供已移除账号的名字与计划；当前账号优先用实时名字。
 * days（日存档的 days 或 {days}）里的孤儿键也会补进列表，保证 codexByAccount 键集合 ⊆ codexAccounts id 集合。
 */
export function buildDailyCodexAccounts({ accounts = [], history = null, days = null } = {}) {
  const byId = new Map();
  const historyAccounts = history && history.accounts && typeof history.accounts === 'object' ? history.accounts : {};
  for (const [key, entry] of Object.entries(historyAccounts)) {
    if (!entry || typeof entry !== 'object') continue;
    const id = accountIdFromHistoryKey(key);
    if (!id) continue;
    let planName = null;
    if (typeof planMetaFor === 'function') {
      try {
        const meta = planMetaFor(entry.plan || null);
        planName = (meta && meta.name) || null;
      } catch {
        planName = null;
      }
    }
    byId.set(id, { id, name: entry.name || 'Codex', planName });
  }
  for (const account of Array.isArray(accounts) ? accounts : []) {
    if (!account || !account.id) continue;
    const id = String(account.id);
    const existing = byId.get(id) || null;
    byId.set(id, {
      id,
      name: account.name || (existing && existing.name) || 'Codex',
      planName: (existing && existing.planName) || null
    });
  }
  // G8：孤儿键（有历史每日用量、但当前账号/历史快照都查不到）也要在 codexAccounts 里出现，
  // 否则 tooltip 只能回落裸 UUID。名字用「未知账号 · 短id」，并标 orphan=true 供前端说明。
  const dailyDays = days || (history && history.days && typeof history.days === 'object' ? history.days : null);
  for (const key of collectCodexByAccountKeys(dailyDays)) {
    if (byId.has(key)) continue;
    byId.set(key, { id: key, name: orphanAccountName(key), planName: null, orphan: true });
  }
  // 热力图 tooltip / 分账号区块标题也统一用消歧名（同名多号时加短 accountId）。
  const list = [...byId.values()];
  const displayNames = disambiguateNames(list);
  return list.map((account, index) => ({ ...account, name: displayNames.get(index) }));
}

/**
 * 某一天的 Codex 是否真的采到数据。false 表示「官方按天桶还没更新 / 没采到」，
 * 前端应显示「—」而不是伪造的 0（数据层给出缺失语义，不伪造数字）。
 */
export function codexDayHasData(entry) {
  if (!entry || typeof entry !== 'object') return false;
  if (Number(entry.codexTokens) > 0) return true;
  const map = entry.codexByAccount;
  return Boolean(map && typeof map === 'object' && Object.values(map).some((value) => Number(value) > 0));
}

/** 某天的 Codex 用量：没有采集数据返回 null（前端显示「—」），有数据返回数字。 */
export function codexDayTokensOrNull(entry) {
  return codexDayHasData(entry) ? Number(entry.codexTokens) || 0 : null;
}

/** 读取 Codex 官方账户级累计用量（wham/profiles/me），按 account_id 去重。 */
export async function collectCodexOfficialUsage({ accounts = [], fetchImpl = globalThis.fetch, now = Date.now } = {}) {
  const seen = new Set();
  const list = [];
  const failed = [];
  let total = 0;
  let peakDaily = 0;
  let duplicates = 0;
  const daily = new Map();
  // 续期摘要保留在 channel 上，历史记录不视为续期成功。
  const refresh = { attempted: 0, refreshed: 0, failed: 0, accounts: [] };

  for (const account of accounts) {
    if (!account || !account.authPath) continue;
    let auth;
    try {
      auth = JSON.parse(await fs.readFile(expandHome(account.authPath), 'utf8'));
    } catch {
      failed.push({ accountId: null, name: account.name || 'Codex', error: '读取登录态失败', refresh: null });
      continue;
    }
    const accountId = auth && auth.tokens && auth.tokens.account_id;
    if (!auth || !auth.tokens || !auth.tokens.access_token) {
      failed.push({ accountId: accountId || null, name: account.name || 'Codex', error: '登录态缺少 access_token', refresh: null });
      continue;
    }
    if (accountId) {
      if (seen.has(accountId)) {
        duplicates += 1;
        continue;
      }
      seen.add(accountId);
    }
    // 只有显式标记为托管（managed）且开启 autoRefresh 的账号才允许续期；live 永不续期。
    const allowRefresh = account.allowRefresh === true && account.live !== true;
    let json;
    let refreshInfo = null;
    try {
      const response = await codexAuthenticatedJson(CODEX_PROFILE_URL, {
        authPath: account.authPath,
        allowRefresh,
        live: account.live === true,
        fetchImpl,
        now
      });
      json = response.json;
      if (response.refresh) {
        refreshInfo = {
          attempted: response.refresh.attempted === true,
          refreshedAt: response.refresh.refreshedAt || null,
          expiresAt: response.refresh.expiresAt || null,
          rotated: response.refresh.rotated === true,
          code: response.refresh.code || null,
          lastError: response.refresh.lastError || null
        };
      }
    } catch (err) {
      let error;
      if (err && err.status === 0) error = (err && err.message) || '网络请求失败';
      else if (err && err.status) error = 'HTTP ' + err.status;
      else error = (err && err.message) || '网络请求失败';
      const errRefresh =
        err && err.refresh
          ? {
              attempted: err.refresh.attempted === true,
              refreshedAt: err.refresh.refreshedAt || null,
              expiresAt: err.refresh.expiresAt || null,
              rotated: err.refresh.rotated === true,
              code: err.refresh.code || null,
              lastError: err.refresh.lastError || null
            }
          : null;
      if (errRefresh && errRefresh.lastError) error += '（自动续期失败：' + errRefresh.lastError + '）';
      failed.push({ accountId: accountId || null, name: account.name || 'Codex', error, refresh: errRefresh });
      if (errRefresh && errRefresh.lastError) {
        refresh.failed += 1;
        refresh.accounts.push({ name: account.name || 'Codex', refreshedAt: null, code: errRefresh.code, lastError: errRefresh.lastError });
      }
      continue;
    }
    if (refreshInfo) {
      if (refreshInfo.attempted) refresh.attempted += 1;
      if (refreshInfo.refreshedAt) refresh.refreshed += 1;
      if (refreshInfo.lastError) refresh.failed += 1;
      if (refreshInfo.refreshedAt || refreshInfo.lastError) {
        refresh.accounts.push({ name: account.name || 'Codex', refreshedAt: refreshInfo.refreshedAt, code: refreshInfo.code, lastError: refreshInfo.lastError });
      }
    }
    const stats = json && json.stats;
    if (!stats) {
      failed.push({ accountId: accountId || null, name: account.name || 'Codex', error: '接口未返回 stats', refresh: refreshInfo });
      continue;
    }
    const accountDaily = [];
    for (const bucket of Array.isArray(stats.daily_usage_buckets) ? stats.daily_usage_buckets : []) {
      if (!bucket || !bucket.start_date) continue;
      const tokens = num(bucket.tokens) || 0;
      accountDaily.push({ date: bucket.start_date, tokens });
    }
    const raw = stats.lifetime_tokens;
    const lifetime = typeof raw === 'string' && raw.trim() ? Number(raw) : raw;
    if (!Number.isSafeInteger(lifetime) || lifetime < 0) {
      // 累计字段缺失时仍保留可用的按天记录，不能以 0 覆盖累计快照。
      failed.push({ accountId: accountId || null, name: account.name || 'Codex', error: '未返回有效的累计用量', daily: accountDaily, refresh: refreshInfo });
      continue;
    }
    const peak = num(stats.peak_daily_tokens) || 0;
    total += lifetime;
    peakDaily = Math.max(peakDaily, peak);
    for (const { date, tokens } of accountDaily) daily.set(date, (daily.get(date) || 0) + tokens);
    list.push({
      id: accountId || null,
      name: account.name || (json.profile && json.profile.display_name) || 'Codex',
      displayName: (json.profile && json.profile.display_name) || null,
      username: (json.profile && json.profile.username) || null,
      lifetimeTokens: lifetime,
      peakDailyTokens: peak,
      daily: accountDaily,
      refresh: refreshInfo
    });
  }

  return {
    total,
    peakDaily,
    accounts: list,
    failed,
    duplicates,
    daily: [...daily.entries()].map(([date, tokens]) => ({ date, tokens })),
    refresh
  };
}

function emptyTokens() {
  return { input: 0, cached: 0, cacheWrite: 0, output: 0, total: 0 };
}

function addTokens(target, source) {
  target.input += Number(source.input || 0);
  target.cached += Number(source.cached || 0);
  target.cacheWrite += Number(source.cacheWrite || 0);
  target.output += Number(source.output || 0);
  target.total += Number(source.total || 0);
}

async function walkFiles(dir, filter, out) {
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await walkFiles(full, filter, out);
    } else if (entry.isFile() && filter(entry.name)) {
      out.push(full);
    }
  }
}

// 进程内增量缓存：path -> { size, mtimeMs, entries }。
// entries 只保留 token_usage_record 的紧凑元组，未变化的 jsonl 不再重读；跨文件 response_id 去重仍在每次调用时按原扫描顺序完成。
const CODEX_FILE_CACHE_LIMIT = 600;
const codexFileCache = new Map();

/** 测试/诊断用：清空 Codex 增量文件缓存。 */
export function clearCodexUsageCache() {
  codexFileCache.clear();
}

function rememberCodexFile(cache, file, value) {
  cache.delete(file);
  cache.set(file, value);
  while (cache.size > CODEX_FILE_CACHE_LIMIT) {
    const oldest = cache.keys().next();
    if (oldest.done) break;
    cache.delete(oldest.value);
  }
}

async function readCodexTokenEntries(file) {
  const entries = [];
  const rl = readline.createInterface({ input: createReadStream(file), crlfDelay: Infinity });
  try {
    for await (const line of rl) {
      if (!line.includes('token_usage_record')) continue;
      let entry;
      try {
        entry = JSON.parse(line);
      } catch {
        continue;
      }
      if (entry.type !== 'token_usage_record') continue;
      const payload = entry.payload || {};
      const usage = payload.usage;
      if (!usage) continue;
      // [response_id, input, cached, cacheWrite, output, total_tokens]
      entries.push([
        payload.response_id || null,
        usage.input_tokens,
        usage.cached_input_tokens,
        usage.cache_write_input_tokens,
        usage.output_tokens,
        usage.total_tokens
      ]);
    }
  } finally {
    rl.close();
  }
  return entries;
}

/** 从 Codex 本地 rollout 日志统计 token（仅本机，去重同一 response）。 */
export async function collectCodexUsage({ home = os.homedir(), cache = codexFileCache } = {}) {
  const roots = [path.join(home, '.codex', 'sessions'), path.join(home, '.codex', 'archived_sessions')];
  const files = [];
  for (const root of roots) await walkFiles(root, (name) => name.endsWith('.jsonl'), files);

  const tokens = emptyTokens();
  const seen = new Set();
  let records = 0;

  for (const file of files) {
    let stat;
    try {
      stat = await fs.stat(file);
    } catch {
      continue;
    }
    const cached = cache.get(file);
    let entries;
    if (cached && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs) {
      entries = cached.entries;
      rememberCodexFile(cache, file, cached);
    } else {
      try {
        entries = await readCodexTokenEntries(file);
      } catch {
        cache.delete(file);
        continue;
      }
      rememberCodexFile(cache, file, { size: stat.size, mtimeMs: stat.mtimeMs, entries });
    }
    for (const entry of entries) {
      const [responseId, input, cachedInput, cacheWrite, output, totalTokens] = entry;
      if (responseId) {
        if (seen.has(responseId)) continue;
        seen.add(responseId);
      }
      records += 1;
      addTokens(tokens, {
        input,
        cached: cachedInput,
        cacheWrite,
        output,
        total: totalTokens ?? (Number(input || 0) + Number(output || 0))
      });
    }
  }

  return { tokens, records, files: files.length };
}

// ---------------------------------------------------------------- DSH projcache 文件级增量缓存
// /api/usage 的 collectDshUsage 与 /api/daily 的 collectDshDaily 各自扫描同一批 projcache JSON。
// 两个函数各持一个缓存：key=绝对路径，value={ path, size, mtimeMs, value }，value 只保留由该文件
// 派生的紧凑贡献（不保留原始 JSON 文本/对象）。命中要求 size 与 mtimeMs 均未变化，命中时移到
// Map 尾部（LRU），超过上限从最旧条目淘汰。每次调用仍按原 readdir 文件顺序聚合、按本次参数归类，
// 因此汇总、分类与 UTC+8 日期语义不变。
export const DSH_PROJCACHE_FILE_LIMIT = 2000;
// 冷读/失效文件的有界并发：旧实现一次 Promise.all 读入并解析全部文件，这里限制在途 stat/read 数量，
// 压低瞬时内存峰值，同时避免 1300+ 文件逐个串行 stat 的等待。
const DSH_PROJCACHE_IO_CONCURRENCY = 8;
const dshUsageFileCache = new Map();
const dshDailyFileCache = new Map();

/** 测试/诊断用：清空 collectDshUsage 的 projcache 文件缓存（可传入注入的 Map）。 */
export function clearDshUsageCache(cache = dshUsageFileCache) {
  cache.clear();
}

/** 测试/诊断用：清空 collectDshDaily 的 projcache 文件缓存（可传入注入的 Map）。 */
export function clearDshDailyCache(cache = dshDailyFileCache) {
  cache.clear();
}

/** 测试/诊断用：清空两个 DSH projcache 文件缓存。 */
export function clearDshProjcacheCaches() {
  dshUsageFileCache.clear();
  dshDailyFileCache.clear();
}

function rememberDshFile(cache, file, entry, limit) {
  cache.delete(file);
  cache.set(file, entry);
  const max = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : DSH_PROJCACHE_FILE_LIMIT;
  while (cache.size > max) {
    const oldest = cache.keys().next();
    if (oldest.done) break;
    cache.delete(oldest.value);
  }
}

async function loadDshProjcacheContribution(file, { cache, cacheLimit, extract }) {
  let stat;
  try {
    stat = await fs.stat(file);
  } catch {
    cache.delete(file);
    return null;
  }
  const cached = cache.get(file);
  if (cached && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs) {
    rememberDshFile(cache, file, cached, cacheLimit);
    return cached.value;
  }
  let record;
  try {
    record = JSON.parse(await fs.readFile(file, 'utf8'));
  } catch {
    cache.delete(file);
    return null;
  }
  const value = extract(record);
  // 只有读取前后 stat 一致时才缓存，避免把写入中的半截/旧内容绑定到新 mtime。
  try {
    const after = await fs.stat(file);
    if (after.size === stat.size && after.mtimeMs === stat.mtimeMs) {
      rememberDshFile(cache, file, { path: file, size: stat.size, mtimeMs: stat.mtimeMs, value }, cacheLimit);
    } else {
      cache.delete(file);
    }
  } catch {
    cache.delete(file);
  }
  return value;
}

/** 有界并发加载每个文件的贡献，结果数组仍按 files 原始顺序排列，供调用方顺序聚合。 */
async function loadDshProjcacheContributions(dir, files, options) {
  const results = new Array(files.length);
  let next = 0;
  const worker = async () => {
    while (next < files.length) {
      const index = next;
      next += 1;
      results[index] = await loadDshProjcacheContribution(path.join(dir, files[index]), options);
    }
  };
  const workers = Math.min(DSH_PROJCACHE_IO_CONCURRENCY, files.length);
  await Promise.all(Array.from({ length: workers }, () => worker()));
  return results;
}

function originalGoSession(record) {
  const { identity, rows } = record?.record || {};
  const cost = rows?.whalePetCost?.val?.route?.provider;
  const selected = rows?.modelSelection?.val?.lastUsed?.provider;
  return !!identity?.createdAt && !identity.inheritedEventCount && typeof cost === 'string' &&
    cost.startsWith('opencode') && selected === cost;
}

function extractDshUsageContribution(record) {
  const rows = record && record.record && record.record.rows;
  if (!rows) return null;
  const cost = rows.whalePetCost && rows.whalePetCost.val;
  const modelSelection = rows.modelSelection && rows.modelSelection.val;
  const route = (cost && cost.route) || (modelSelection && modelSelection.lastUsed) || {};
  const provider = typeof route.provider === 'string' ? route.provider : '';
  const channel = provider.startsWith('deepseek') ? 'deepseek' : provider.startsWith('opencode') ? 'opencodeGo' : null;
  if (!channel) return null;

  const usage = rows.tokenUsage && rows.tokenUsage.val && rows.tokenUsage.val.totals;
  const tokens = usage
    ? {
        input: Number(usage.uncachedInputTokens || 0),
        cached: Number(usage.cacheReadTokens || 0),
        cacheWrite: Number(usage.cacheWriteTokens || 0),
        output: Number(usage.outputTokens || 0),
        total:
          Number(usage.uncachedInputTokens || 0) +
          Number(usage.cacheReadTokens || 0) +
          Number(usage.cacheWriteTokens || 0) +
          Number(usage.outputTokens || 0)
      }
    : null;
  const costContribution =
    cost && cost.totals
      ? {
          costCny: Number(cost.totals.peakCny || 0) + Number(cost.totals.offPeakCny || 0),
          priced: Number(cost.totals.pricedRequests || 0),
          unpriced: Number(cost.totals.unpricedRequests || 0)
        }
      : null;
  return {
    channel,
    provider,
    original: originalGoSession(record),
    tokens,
    cost: costContribution,
    hasSession: Boolean(usage || cost)
  };
}

/** 从 DSH 会话投影缓存统计各 provider 的 token 与本地成本估算（CNY）。 */
export async function collectDshUsage({
  home = os.homedir(),
  skipSessions,
  legacyOnly = false,
  cache = dshUsageFileCache,
  cacheLimit = DSH_PROJCACHE_FILE_LIMIT
} = {}) {
  const dir = path.join(home, '.dsh', 'storages', 'session_projcache', 'sessions');
  let files = [];
  try {
    files = (await fs.readdir(dir)).filter((name) => name.endsWith('.json'));
  } catch {
    files = [];
  }

  const channels = {
    deepseek: { tokens: emptyTokens(), costCny: 0, priced: 0, unpriced: 0, sessions: 0, providers: {} },
    opencodeGo: { tokens: emptyTokens(), costCny: 0, priced: 0, unpriced: 0, sessions: 0, providers: {} }
  };

  if (skipSessions?.size) files = files.filter(file => !skipSessions.has(file.slice(0, -5)));
  const contributions = await loadDshProjcacheContributions(dir, files, {
    cache,
    cacheLimit,
    extract: extractDshUsageContribution
  });
  for (const contribution of contributions) {
    if (!contribution || (legacyOnly && !contribution.original)) continue;
    const target = channels[contribution.channel];
    const cost = contribution.cost;
    if (contribution.tokens) addTokens(target.tokens, contribution.tokens);
    if (cost) {
      target.costCny += cost.costCny;
      target.priced += cost.priced;
      target.unpriced += cost.unpriced;
    }
    if (contribution.hasSession) target.sessions += 1;
    target.providers[contribution.provider] =
      target.providers[contribution.provider] || { sessions: 0, tokens: emptyTokens(), costCny: 0 };
    target.providers[contribution.provider].sessions += 1;
    if (cost) target.providers[contribution.provider].costCny += cost.costCny;
    if (contribution.tokens) addTokens(target.providers[contribution.provider].tokens, contribution.tokens);
  }

  return channels;
}

function emptyChannelTokens() {
  return { input: 0, cached: 0, cacheWrite: 0, output: 0, total: 0 };
}

// 账号的日快照和长期归档可能覆盖同一天。与每日存档一致，同账号同日只取较大值。
// 只接受明确归到这个 ID 的记录，不能从全渠道或全机日志中推算某个账号的用量。
function codexArchiveDays(id, snapshot, days, current) {
  const byDate = new Map();
  const add = (date, tokens) => {
    const n = sanitizeNumber(tokens, LIMITS.tokens);
    if (Number.isSafeInteger(n) && isAllowedDate(date)) byDate.set(date, Math.max(n, byDate.get(date) || 0));
  };
  for (const rows of [snapshot?.daily, current]) {
    if (Array.isArray(rows)) for (const row of rows) add(row?.date, row?.tokens);
  }
  for (const [date, day] of Object.entries(days || {})) add(date, day?.codexByAccount?.[id]);
  return byDate;
}

// 只为本轮实际查询失败的账号补数。已移除的账号、未知归属、重复登录均不额外计入。
function codexAccountsWithHistory(official, archive) {
  const accounts = Array.isArray(official?.accounts) ? [...official.accounts] : [];
  const unavailable = [];
  if (!archive) return { accounts, unavailable };
  const seen = new Set(accounts.map((account) => account.id));
  for (const { accountId: id, name, daily } of official?.failed || []) {
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const saved = archive.lifetime?.[id];
    if (Number.isSafeInteger(saved?.lifetime) && saved.lifetime >= 0) {
      accounts.push({
        id, name, displayName: saved.displayName, cached: true, fetchedAt: saved.updatedAt,
        lifetimeTokens: saved.lifetime, peakDailyTokens: saved.peak
      });
      continue;
    }
    const byDate = codexArchiveDays(id, archive.daily?.[id], archive.days, daily);
    const dates = [...byDate.keys()].sort();
    const lifetimeTokens = [...byDate.values()].reduce((sum, value) => sum + value, 0);
    if (!dates.length || !Number.isSafeInteger(lifetimeTokens)) {
      unavailable.push(name || 'Codex 账号');
      continue;
    }
    accounts.push({
      id, name, cached: true, source: 'daily-archive', lifetimeTokens,
      archive: { days: dates.length, firstDate: dates[0], lastDate: dates.at(-1) }
    });
  }
  return { accounts, unavailable };
}

// BYOM 是调用来源，并非账号。只把拆分结果叠加到新生成的展示行，避免写入只增不减的旧归档。
function routeDays(usage) {
  if (!usage?.byom?.codex?.requests && !usage?.byom?.opencode?.requests) return null;
  return {
    native: Object.fromEntries(usage.daily || []),
    codex: usage.byom.codex.daily,
    opencode: usage.byom.opencode.daily
  };
}

function nativeDay(date, archived, routes) {
  const native = routes.native[date] || 0;
  const routed = (routes.codex[date] || 0) + (routes.opencode[date] || 0);
  // 旧快照可能采到同一天的部分 BYOM。超出本机完整用量的独立历史不能擅自下调。
  return routed && archived <= native + routed ? native : archived;
}

function nativeArchive(archive, days, routes) {
  if (!archive || !routes || !days) return archive;
  let delta = 0;
  const dates = [];
  for (const [date, day] of Object.entries(days)) {
    const old = Number(day?.antigravityTokens || 0);
    const amount = nativeDay(date, old, routes);
    delta += amount - old;
    if (amount) dates.push(date);
  }
  if (!delta) return archive;
  dates.sort();
  return { ...archive, tokens: Math.max(0, archive.tokens + delta), days: dates.length,
    firstDate: dates[0] || null, lastDate: dates.at(-1) || null };
}

export function applyAntigravityDays(series, routes, bindings = null) {
  if (!routes) return;
  const codexAccountId = bindings?.codexAccountId || null;
  const opencodeProvider = bindings?.opencodeProvider || null;
  for (const day of series) {
    const date = day.date;
    const codex = routes.codex[date] || 0;
    const go = routes.opencode[date] || 0;
    if (!codex && !go) continue;
    day.antigravityTokens = nativeDay(date, day.antigravityTokens || 0, routes);
    if (codex && !day.codexByomTokens) {
      day.codexByomTokens = codex;
      day.codexByomLocal = !codexDayHasData(day);
      if (codexAccountId) day.codexByomAccountId = codexAccountId;
      if (day.codexByomLocal) {
        day.codexTokens = codex;
        if (codexAccountId) {
          day.codexByAccount = { ...day.codexByAccount, [codexAccountId]: codex };
        }
      }
    }
    if (go) {
      const target = opencodeProvider || 'antigravity-byom';
      const previous = opencodeProvider
        ? (day.byomByProvider?.[target] || 0)
        : (day.opencodeByProvider?.['antigravity-byom'] || 0);
      const delta = go - previous;
      if (delta) {
        day.opencodeByProvider = { ...day.opencodeByProvider, [target]: (day.opencodeByProvider?.[target] || 0) + delta };
        if (opencodeProvider) day.byomByProvider = { ...day.byomByProvider, [target]: go };
        day.opencodeTokens = (day.opencodeTokens || 0) + delta;
      }
    }
  }
}

export function buildUsageReport({
  goAccounting = null,
  codex,
  dsh,
  codexOfficial = null,
  codexArchive = null,
  deepseekOfficial = null,
  deepseekLifetimeTokens = null,
  deepseekArchive = null,
  opencodeSubscriptions = [],
  antigravity = null,
  antigravityArchive = null,
  antigravityEnabled = false,
  geminiWeb = null,
  geminiWebArchive = null,
  geminiWebEnabled = false,
  geminiWebPlan = 'pro',
  byomBindings = null
}) {
  const deepseek = dsh.deepseek;
  const opencode = { ...dsh.opencodeGo };
  if (goAccounting) {
    opencode.providers = Object.fromEntries([...goAccounting.byProvider].map(([provider, entry]) =>
      [provider, { ...entry, costCny: dsh.opencodeGo.providers?.[provider]?.costCny || 0 }]));
    opencode.tokens = emptyChannelTokens();
    opencode.sessions = 0;
  }
  const archivedTokens = Number(deepseekArchive?.tokens ?? deepseekLifetimeTokens);
  const hasDeepseekArchive = Number.isFinite(archivedTokens) && archivedTokens > 0;
  const splitDeepseek = Boolean(deepseekArchive?.accounts);
  const partialDeepseek = splitDeepseek && deepseekArchive.accounts.some(a => a.status !== 'ok');
  const hasDeepseekLogs = !splitDeepseek && deepseek.tokens.total > 0;

  const round2 = (value) => Math.round(value * 100) / 100;

  const { accounts: codexAccountList, unavailable } = codexAccountsWithHistory(codexOfficial, codexArchive);
  const count = codexAccountList.length;
  const fromDays = codexAccountList.filter((account) => account.source === 'daily-archive').length;
  const liveCodexAccounts = codexAccountList.filter((account) => !account.cached);
  const staleCodexAccounts = codexAccountList.filter((account) => account.cached);
  const liveCodexTotal = liveCodexAccounts.reduce((sum, account) => sum + Number(account.lifetimeTokens || 0), 0);
  const staleCodexTotal = staleCodexAccounts.reduce((sum, account) => sum + Number(account.lifetimeTokens || 0), 0);

  // 按最终显示的账号求和。没有可归属的账号数据时保留本机日志，不与账号累计相加。
  const codexTokens = count
    ? { input: null, cached: null, cacheWrite: null, output: null, total: liveCodexTotal + staleCodexTotal }
    : { ...codex.tokens };
  const routedCodex = antigravity?.byom?.codex;
  const routedGo = antigravity?.byom?.opencode;
  if (!count && routedCodex?.requests) addTokens(codexTokens, routedCodex.tokens);
  const boundCodex = routedCodex?.requests
    ? resolveCodexByomAccount(byomBindings, codexAccountList)
    : null;
  const codexAccountsOut = boundCodex
    ? codexAccountList.map((account) => account === boundCodex
      ? {
          ...account,
          byom: {
            requests: routedCodex.requests,
            tokens: { ...routedCodex.tokens },
            models: routedCodex.models,
            includedInLocal: !count
          }
        }
      : account)
    : codexAccountList;

  const subscriptions = (
    opencodeSubscriptions.length
      ? opencodeSubscriptions
      : [{ id: 'default', name: 'OpenCode Go', provider: 'opencode-go' }]
  );
  const opencodeSubs = subscriptions.map((sub) => {
    const unique = uniqueGoSubscription(sub, subscriptions);
    const entry = unique && Object.hasOwn(opencode.providers || {}, sub.provider) ? opencode.providers[sub.provider] : null;
    return {
      id: sub.id,
      name: sub.name,
      provider: sub.provider,
      ...(unique ? {} : { status: 'ambiguous' }),
      ...(entry?.legacyTokens ? { legacyTokens: entry.legacyTokens } : {}),
      tokens: entry ? entry.tokens : emptyChannelTokens(),
      costCny: round2(entry ? Number(entry.costCny || 0) : 0),
      sessions: entry ? entry.sessions : 0
    };
  });

  // 未被任何订阅认领的 opencode* 路由（例如临时用过的 opencode 按量付费路由）
  // 单独归成一项，保证「OpenCode Go 合计 = 各订阅之和 + 其它」不会对不上。
  const knownProviders = new Set(opencodeSubs.filter(sub => !sub.status).map(sub => sub.provider));
  const leftovers = Object.entries(opencode.providers || {}).filter(([provider]) => !knownProviders.has(provider));
  if (leftovers.length) {
    const rest = emptyChannelTokens();
    let restCost = 0;
    let restSessions = 0;
    for (const [, entry] of leftovers) {
      addTokens(rest, entry.tokens);
      restCost += Number(entry.costCny || 0);
      restSessions += Number(entry.sessions || 0);
    }
    opencodeSubs.push({
      id: 'other',
      name: `其它路由（${leftovers.map(([provider]) => provider).join(' / ')}）`,
      provider: null,
      tokens: rest,
      costCny: round2(restCost),
      sessions: restSessions
    });
  }

  const channels = [
    {
      id: 'codex',
      name: 'Codex',
      kind: 'subscription',
      tokens: codexTokens,
      ...(routedCodex?.requests ? {
        byom: {
          ...routedCodex,
          includedInLocal: !count,
          ...(boundCodex ? {
            accountId: boundCodex.id,
            accountName: boundCodex.displayName || boundCodex.name || 'Codex'
          } : {})
        }
      } : {}),
      costCny: null,
      sessions: count || codex.records,
      source: !count ? 'local' : !fromDays ? 'official' : fromDays === count ? 'archive' : 'mixed',
      accounts: codexAccountsOut,
      unavailableAccounts: unavailable,
      liveAccounts: liveCodexAccounts.length,
      staleAccounts: staleCodexAccounts.length,
      staleTokens: staleCodexTotal,
      duplicateLogins: codexOfficial?.duplicates || 0,
      refresh: codexOfficial && codexOfficial.refresh ? codexOfficial.refresh : null,
      note: count
        ? staleCodexAccounts.length
          ? `按账号合计，其中 ${staleCodexAccounts.length - fromDays} 个取累计快照，${fromDays} 个取按日归档`
          : '官方账户累计（订阅套餐内，无按量费用）'
        : '本机 Codex 会话日志（可能不完整；订阅套餐内，无按量费用）'
    },
    {
      id: 'deepseek',
      name: 'DeepSeek',
      kind: 'api',
      tokens: hasDeepseekArchive || !hasDeepseekLogs
        ? {
            input: null,
            cached: null,
            cacheWrite: null,
            output: null,
            total: hasDeepseekArchive ? archivedTokens : null
          }
        : deepseek.tokens,
      costCny: partialDeepseek ? null
        : deepseekOfficial ? deepseekOfficial.spentCny : hasDeepseekLogs ? round2(deepseek.costCny) : null,
      sessions: partialDeepseek ? null
        : deepseekOfficial?.requests30d ?? (splitDeepseek ? null : deepseek.sessions),
      accounts: deepseekArchive?.accounts || [],
      source: hasDeepseekArchive ? 'archive' : hasDeepseekLogs ? 'local' : 'unavailable',
      spentCny: partialDeepseek ? null : deepseekOfficial?.spentCny ?? null,
      archive: deepseekArchive,
      providers: deepseek.providers,
      note: hasDeepseekArchive
        ? '累计用量来自本机已保存的逐日记录'
        : hasDeepseekLogs ? '用量来自本机会话日志' : '暂无 DeepSeek 归档或会话日志'
    },
    {
      id: 'opencode',
      name: 'OpenCode Go',
      kind: 'subscription',
      tokens: opencode.tokens,
      costCny: round2(opencode.costCny),
      sessions: opencode.sessions,
      providers: opencode.providers,
      subs: opencodeSubs,
      note: 'OpenCode Go 套餐内；多订阅时此项为各订阅之和；金额是按模型价格的等效估算，不是实际扣费'
    }
  ];

  // 「OpenCode Go 合计 = 各订阅之和」：订阅之外残留的 opencode* 路由单独成一项，
  // 不混进 OpenCode Go 的数字里，但仍在总合计中。
  const opencodeChannel = channels.find((channel) => channel.id === 'opencode');
  const leftoverSubs = opencodeSubs.filter((sub) => !sub.provider);
  opencodeChannel.scope = 'subscriptions';
  if (goAccounting) {
    opencodeChannel.attribution = 'message';
    opencodeChannel.partial = goAccounting.partial;
  }
  if (Object.keys(opencode.providers || {}).length) {
    const entries = Object.entries(opencode.providers).filter(([provider]) => knownProviders.has(provider));
    opencodeChannel.providers = Object.fromEntries(entries);
    opencodeChannel.tokens = emptyChannelTokens();
    for (const [, entry] of entries) addTokens(opencodeChannel.tokens, entry.tokens);
    opencodeChannel.sessions = entries.reduce((sum, [, entry]) => sum + entry.sessions, 0);
    opencodeChannel.costCny = round2(entries.reduce((sum, [, entry]) => sum + Number(entry.costCny || 0), 0));
  }
  if (leftoverSubs.length) {
    const leftoverTokens = leftoverSubs.reduce((sum, sub) => sum + Number(sub.tokens.total || 0), 0);
    const leftoverCost = leftoverSubs.reduce((sum, sub) => sum + Number(sub.costCny || 0), 0);
    channels.push({
      id: 'opencode-other',
      name: 'OpenCode 其它路由',
      kind: 'subscription',
      tokens: { input: null, cached: null, cacheWrite: null, output: null, total: leftoverTokens },
      costCny: round2(leftoverCost),
      sessions: leftoverSubs.reduce((sum, sub) => sum + Number(sub.sessions || 0), 0),
      note: '无法唯一对应 Go 订阅的路由，单独计入总量'
    });
  }

  // 同名的 DSH provider 不能证明是同一把密钥。独立来源不参与订阅匹配或价格估算。
  if (routedGo?.requests) {
    opencodeChannel.tokens = { ...opencodeChannel.tokens };
    addTokens(opencodeChannel.tokens, routedGo.tokens);
    const boundGoSpec = resolveOpencodeByomSubscription(byomBindings, subscriptions);
    const boundGoIndex = boundGoSpec
      ? opencodeChannel.subs.findIndex((sub) =>
          sub.id === boundGoSpec.id && sub.provider === boundGoSpec.provider && !sub.status)
      : -1;
    if (boundGoIndex >= 0) {
      const boundGoSub = opencodeChannel.subs[boundGoIndex];
      const subTokens = { ...boundGoSub.tokens };
      addTokens(subTokens, routedGo.tokens);
      const nextSubs = [...opencodeChannel.subs];
      nextSubs[boundGoIndex] = {
        ...boundGoSub,
        dshTokens: boundGoSub.dshTokens ?? boundGoSub.tokens.total,
        tokens: subTokens,
        byom: {
          requests: routedGo.requests,
          tokens: { ...routedGo.tokens },
          models: routedGo.models
        }
      };
      opencodeChannel.subs = nextSubs;
      const currentProviders = opencodeChannel.providers || {};
      const providerEntry = currentProviders[boundGoSub.provider] || {
        sessions: 0,
        costCny: 0,
        tokens: emptyChannelTokens()
      };
      const providerTokens = { ...(providerEntry.tokens || emptyChannelTokens()) };
      addTokens(providerTokens, routedGo.tokens);
      opencodeChannel.providers = {
        ...currentProviders,
        [boundGoSub.provider]: { ...providerEntry, tokens: providerTokens }
      };
      opencodeChannel.byom = {
        ...routedGo,
        subscriptionId: boundGoSub.id,
        subscriptionName: boundGoSub.name,
        provider: boundGoSub.provider
      };
      opencodeChannel.note = `OpenCode Go 含反重力 BYOM（已计入 ${boundGoSub.name}），金额只估算 DSH 会话。`;
    } else {
      opencodeChannel.byom = routedGo;
      opencodeChannel.note = 'OpenCode Go 含反重力 BYOM，未指定订阅，金额只估算 DSH 会话。';
    }
  }

  antigravityArchive = nativeArchive(antigravityArchive, codexArchive?.days, routeDays(antigravity));
  const agLiveTotal = Number(antigravity?.tokens?.total || 0);
  const agArchivedTotal = Number(antigravityArchive?.tokens || 0);
  if (antigravityEnabled || agLiveTotal > 0 || agArchivedTotal > 0) {
    const useArchive = agArchivedTotal > agLiveTotal;
    const total = Math.max(agLiveTotal, agArchivedTotal);
    channels.push({
      id: 'antigravity',
      name: 'Antigravity',
      kind: 'subscription',
      tokens: useArchive
        ? { input: null, cached: null, cacheWrite: null, output: null, total }
        : {
            input: antigravity?.tokens?.input ?? 0,
            cached: antigravity?.tokens?.cached ?? 0,
            cacheWrite: antigravity?.tokens?.cacheWrite ?? 0,
            output: antigravity?.tokens?.output ?? 0,
            total
          },
      costCny: null,
      sessions: Number(antigravity?.sessions || 0),
      requests: Number(antigravity?.requests || 0),
      source: useArchive ? 'archive' : agLiveTotal > 0 ? (antigravity?.source || 'local') : 'unavailable',
      archive: antigravityArchive,
      models: Array.isArray(antigravity?.models) ? antigravity.models : [],
      byPool: antigravity?.byPool || null,
      accounts: Array.isArray(antigravity?.byAccount) ? antigravity.byAccount : [],
      note: 'Google Antigravity 本机会话统计（订阅套餐内，无按量费用）'
    });
  }

  const gwLiveTotal = Number(geminiWeb?.tokens?.total || 0);
  const gwArchivedTotal = Number(geminiWebArchive?.tokens || 0);
  if (geminiWebEnabled || gwLiveTotal > 0 || gwArchivedTotal > 0) {
    const total = Math.max(gwLiveTotal, gwArchivedTotal);
    channels.push({
      id: 'gemini-web',
      name: 'Gemini 网页端',
      kind: 'subscription',
      tokens: { input: null, cached: null, cacheWrite: null, output: null, total },
      costCny: null,
      plan: geminiWebPlan,
      sessions: Number(geminiWeb?.activeDays || 0),
      requests: Number(geminiWeb?.requests || 0),
      prompts: Number(geminiWeb?.prompts || 0),
      deepResearch: Number(geminiWeb?.deepResearch || 0),
      images: Number(geminiWeb?.images || 0),
      source: gwArchivedTotal > gwLiveTotal ? 'archive' : geminiWeb?.source || 'manual',
      archive: geminiWebArchive,
      accounts: Array.isArray(geminiWeb?.accounts) ? geminiWeb.accounts : [],
      note: 'gemini.google.com 网页端（本地记账/油猴估算，与 Antigravity 客户端独立统计）'
    });
  }

  const totalTokens = channels.reduce((sum, channel) => sum + Number(channel.tokens.total || 0), 0);
  return {
    generatedAt: new Date().toISOString(),
    totalTokens,
    channels
  };
}

export async function collectUsage({
  home = os.homedir(),
  skipSessions,
  goAccounting = null,
  codexAccounts = [],
  codexArchive = null,
  deepseekOfficial = null,
  deepseekLifetimeTokens = null,
  deepseekArchive = null,
  opencodeSubscriptions = [],
  antigravityEnabled = false,
  antigravityArchive = null,
  antigravity = null,
  geminiWebEnabled = false,
  geminiWebArchive = null,
  geminiWeb = null,
  geminiWebPlan = 'pro',
  geminiWebAccounts = null,
  dataDir = null,
  byomBindings = null
} = {}) {
  const [codex, dsh, codexOfficial, agData, gwData] = await Promise.all([
    collectCodexUsage({ home }),
    collectDshUsage({ home, skipSessions }),
    codexAccounts.length
      ? collectCodexOfficialUsage({ accounts: codexAccounts })
      : Promise.resolve({ total: 0, peakDaily: 0, accounts: [], duplicates: 0, daily: [] }),
    antigravity !== null
      ? Promise.resolve(antigravity)
      : antigravityEnabled
        ? collectAntigravityUsage({ home })
        : Promise.resolve(null),
    geminiWeb !== null
      ? Promise.resolve(geminiWeb)
      : geminiWebEnabled && dataDir
        ? collectGeminiWebUsage(dataDir, geminiWebAccounts)
        : Promise.resolve(null)
  ]);
  return buildUsageReport({
    goAccounting: await goAccounting,
    codex,
    dsh,
    codexOfficial,
    codexArchive,
    deepseekOfficial,
    deepseekLifetimeTokens,
    deepseekArchive,
    opencodeSubscriptions,
    antigravity: agData,
    antigravityArchive,
    antigravityEnabled,
    geminiWeb: gwData,
    geminiWebArchive,
    geminiWebEnabled,
    geminiWebPlan,
    byomBindings
  });
}

function extractDshDailyContribution(record) {
  const rows = record && record.record && record.record.rows;
  const identity = record && record.record && record.record.identity;
  if (!rows || !identity || !identity.createdAt) return null;
  const cost = rows.whalePetCost && rows.whalePetCost.val;
  const modelSelection = rows.modelSelection && rows.modelSelection.val;
  const route = (cost && cost.route) || (modelSelection && modelSelection.lastUsed) || {};
  const provider = typeof route.provider === 'string' ? route.provider : '';
  const kind = provider.startsWith('deepseek') ? 'deepseek' : provider.startsWith('opencode') ? 'opencode' : null;
  if (!kind) return null;
  const usage = rows.tokenUsage && rows.tokenUsage.val && rows.tokenUsage.val.totals;
  const tokens = usage
    ? Number(usage.uncachedInputTokens || 0) +
      Number(usage.cacheReadTokens || 0) +
      Number(usage.cacheWriteTokens || 0) +
      Number(usage.outputTokens || 0)
    : 0;
  const costCny = cost && cost.totals ? Number(cost.totals.peakCny || 0) + Number(cost.totals.offPeakCny || 0) : 0;
  // 日期由 identity.createdAt 派生（usageDay 固定 UTC+8），只与文件内容有关，可安全缓存。
  // opencodeProviders 的归类依赖调用参数，故这里只存原始 provider，聚合时再按本次参数分类。
  return { date: usageDay(identity.createdAt), provider, kind, tokens, costCny, original: originalGoSession(record) };
}

/** 从 DSH 会话按天聚合 DeepSeek / OpenCode Go 的 token 与成本。 */
export async function collectDshDaily({
  home = os.homedir(),
  skipSessions,
  legacyOnly = false,
  opencodeProviders = [],
  cache = dshDailyFileCache,
  cacheLimit = DSH_PROJCACHE_FILE_LIMIT
} = {}) {
  const dir = path.join(home, '.dsh', 'storages', 'session_projcache', 'sessions');
  let files = [];
  try {
    files = (await fs.readdir(dir)).filter((name) => name.endsWith('.json'));
  } catch {
    files = [];
  }
  const series = new Map();

  if (skipSessions?.size) files = files.filter(file => !skipSessions.has(file.slice(0, -5)));
  const contributions = await loadDshProjcacheContributions(dir, files, {
    cache,
    cacheLimit,
    extract: extractDshDailyContribution
  });
  for (const contribution of contributions) {
    if (!contribution || (legacyOnly && !contribution.original)) continue;
    const { provider, tokens, costCny, date } = contribution;
    const channel =
      contribution.kind === 'deepseek'
        ? 'deepseek'
        : opencodeProviders.length && !opencodeProviders.includes(provider)
          ? 'opencodeOther'
          : 'opencode';
    if (!series.has(date)) {
      series.set(date, {
        date,
        deepseekTokens: 0,
        deepseekCostCny: 0,
        opencodeTokens: 0,
        opencodeCostCny: 0,
        opencodeOtherTokens: 0,
        opencodeOtherCostCny: 0,
        opencodeByProvider: {}
      });
    }
    const entry = series.get(date);
    if (channel === 'deepseek') {
      entry.deepseekTokens += tokens;
      entry.deepseekCostCny += costCny;
    } else if (channel === 'opencodeOther') {
      entry.opencodeOtherTokens += tokens;
      entry.opencodeOtherCostCny += costCny;
    } else {
      entry.opencodeTokens += tokens;
      entry.opencodeCostCny += costCny;
      if (provider) {
        const key = String(provider);
        entry.opencodeByProvider[key] = (entry.opencodeByProvider[key] || 0) + tokens;
      }
    }
  }
  return series;
}

export async function collectDailyUsage({
  home = os.homedir(),
  skipSessions,
  codexAccounts = [],
  days = 30,
  deepseekDaily = null,
  opencodeProviders = [],
  antigravityEnabled = false,
  antigravityDaily = null,
  forArchive = false,
  geminiWebEnabled = false,
  geminiWebDaily = null,
  dataDir = null,
  fetchImpl = globalThis.fetch,
  now = Date.now(),
  // { [accountId]: { name, fetchedAt, daily: [{date, tokens}] } } —— 失效账号的历史按天快照
  codexDailySnapshots = {}
} = {}) {
  const [codexOfficial, dshSeries, agUsage, gwUsage] = await Promise.all([
    codexAccounts.length
      ? collectCodexOfficialUsage({ accounts: codexAccounts, fetchImpl })
      : Promise.resolve({ daily: [], accounts: [], failed: [], total: 0, duplicates: 0, refresh: null }),
    collectDshDaily({ home, opencodeProviders, skipSessions }),
    antigravityDaily !== null
      ? Promise.resolve({ daily: antigravityDaily })
      : antigravityEnabled
        ? collectAntigravityUsage({ home })
        : Promise.resolve(null),
    geminiWebDaily !== null
      ? Promise.resolve({ daily: geminiWebDaily })
      : geminiWebEnabled && dataDir
        ? collectGeminiWebUsage(dataDir)
        : Promise.resolve(null)
  ]);

  // 失效账号（拿不到实时按天数据）用上次成功同步的快照补上，保证热力图是「所有账号之和」
  const staleCodex = [];
  const freshSnapshots = {};
  const dailyAccounts = [...codexOfficial.accounts];
  const seenIds = new Set(dailyAccounts.map((account) => account.id).filter(Boolean));
  for (const account of codexOfficial.accounts || []) {
    if (!account.id) continue;
    freshSnapshots[account.id] = {
      name: account.name || account.displayName || 'Codex',
      fetchedAt: new Date().toISOString(),
      daily: (account.daily || []).map((item) => ({ date: item.date, tokens: Number(item.tokens) || 0 }))
    };
  }
  for (const miss of codexOfficial.failed || []) {
    const key = miss.accountId;
    if (key && seenIds.has(key)) continue;
    if (key) seenIds.add(key);
    const snap = key ? codexDailySnapshots[key] : null;
    const byDate = codexArchiveDays(key, snap, null, miss.daily);
    if (!key || !byDate.size) {
      staleCodex.push({ name: miss.name, noData: true, error: miss.error, refresh: miss.refresh || null });
      continue;
    }
    // 同时补回总量和账号归属，否则长期存档只有总量，丢失按账号补数的依据。
    const daily = Array.from(byDate, ([date, tokens]) => ({ date, tokens }));
    dailyAccounts.push({ id: key, name: miss.name, daily });
    for (const item of daily) codexOfficial.daily.push(item);
    freshSnapshots[key] = miss.daily?.length
      ? { name: miss.name, fetchedAt: new Date().toISOString(), daily }
      : snap;
    staleCodex.push({ name: miss.name, noData: false, fetchedAt: snap?.fetchedAt, error: miss.error, refresh: miss.refresh || null });
  }

  const series = new Map();
  const ensure = (date) => {
    if (!series.has(date)) {
      series.set(date, {
        date,
        codexTokens: 0,
        codexByAccount: {},
        deepseekTokens: 0,
        deepseekCostCny: 0,
        opencodeTokens: 0,
        opencodeCostCny: 0,
        opencodeOtherTokens: 0,
        opencodeOtherCostCny: 0,
        antigravityTokens: 0,
        geminiWebTokens: 0
      });
    }
    return series.get(date);
  };

  for (const bucket of codexOfficial.daily || []) {
    ensure(bucket.date).codexTokens += Number(bucket.tokens || 0);
  }
  // Codex 明细：按账号记，方便以后只看某个账号或账号被移除后仍能追溯
  for (const account of dailyAccounts) {
    if (!account || !account.daily) continue;
    const key = account.id || account.name || 'codex';
    for (const item of account.daily) {
      if (!item || !item.date) continue;
      const target = ensure(item.date);
      if (!target.codexByAccount) target.codexByAccount = {};
      target.codexByAccount[key] = (target.codexByAccount[key] || 0) + (Number(item.tokens) || 0);
    }
  }
  for (const [date, entry] of dshSeries) {
    const target = ensure(date);
    // 先用本机日志兜底（官方只给最近 30 天，更早的日子靠它）
    target.deepseekTokens += entry.deepseekTokens;
    target.deepseekCostCny += entry.deepseekCostCny;
    target.opencodeTokens += entry.opencodeTokens;
    target.opencodeCostCny += entry.opencodeCostCny;
    if (entry.opencodeByProvider) {
      for (const [provider, tokens] of Object.entries(entry.opencodeByProvider)) {
        const current = target.opencodeByProvider || (target.opencodeByProvider = {});
        current[provider] = (current[provider] || 0) + tokens;
      }
    }
    target.opencodeOtherTokens += entry.opencodeOtherTokens;
    target.opencodeOtherCostCny += entry.opencodeOtherCostCny;
  }
  if (Array.isArray(deepseekDaily)) {
    for (const day of deepseekDaily) {
      if (!day || !day.date) continue;
      const target = ensure(day.date);
      if (Number.isFinite(day.tokens)) target.deepseekTokens = day.tokens;
      if (Number.isFinite(day.costCny)) target.deepseekCostCny = day.costCny;
    }
  }
  if (agUsage && agUsage.daily) {
    const entries = agUsage.daily instanceof Map
      ? agUsage.daily.entries()
      : Array.isArray(agUsage.daily)
        ? agUsage.daily.map((item) => [item?.date, item?.tokens])
        : Object.entries(agUsage.daily);
    for (const [date, tokens] of entries) {
      if (!date || !(Number(tokens) > 0)) continue;
      ensure(date).antigravityTokens += Number(tokens);
    }
  }
  if (gwUsage && gwUsage.daily) {
    const entries = gwUsage.daily instanceof Map
      ? gwUsage.daily.entries()
      : Array.isArray(gwUsage.daily)
        ? gwUsage.daily.map((item) => [item?.date, item?.tokens])
        : Object.entries(gwUsage.daily);
    for (const [date, tokens] of entries) {
      if (!date || !(Number(tokens) > 0)) continue;
      ensure(date).geminiWebTokens += Number(tokens);
    }
  }

  const dates = calendarDayRange(usageDay(now), days);
  const emptyDay = (date) => ({
    date,
    codexTokens: 0,
    deepseekTokens: 0,
    deepseekCostCny: 0,
    opencodeTokens: 0,
    opencodeCostCny: 0,
    opencodeOtherTokens: 0,
    opencodeOtherCostCny: 0,
    antigravityTokens: 0,
    geminiWebTokens: 0
  });
  const sorted = dates.map((date) => {
    const entry = series.get(date);
    if (!entry) return emptyDay(date);
    return {
      ...entry,
      deepseekCostCny: forArchive ? entry.deepseekCostCny : Math.round(entry.deepseekCostCny * 100) / 100,
      opencodeCostCny: Math.round(entry.opencodeCostCny * 100) / 100,
      opencodeOtherCostCny: Math.round(entry.opencodeOtherCostCny * 100) / 100
    };
  });

  const routes = routeDays(agUsage);
  if (!forArchive) applyAntigravityDays(sorted, routes);
  const totals = sorted.reduce(
    (acc, entry) => ({
      codexTokens: acc.codexTokens + entry.codexTokens,
      deepseekTokens: acc.deepseekTokens + entry.deepseekTokens,
      deepseekCostCny: Math.round((acc.deepseekCostCny + entry.deepseekCostCny) * 100) / 100,
      opencodeTokens: acc.opencodeTokens + entry.opencodeTokens,
      opencodeCostCny: Math.round((acc.opencodeCostCny + entry.opencodeCostCny) * 100) / 100,
      opencodeOtherTokens: acc.opencodeOtherTokens + entry.opencodeOtherTokens,
      opencodeOtherCostCny: Math.round((acc.opencodeOtherCostCny + entry.opencodeOtherCostCny) * 100) / 100,
      antigravityTokens: acc.antigravityTokens + (entry.antigravityTokens || 0),
      geminiWebTokens: acc.geminiWebTokens + (entry.geminiWebTokens || 0)
    }),
    {
      codexTokens: 0,
      deepseekTokens: 0,
      deepseekCostCny: 0,
      opencodeTokens: 0,
      opencodeCostCny: 0,
      opencodeOtherTokens: 0,
      opencodeOtherCostCny: 0,
      antigravityTokens: 0,
      geminiWebTokens: 0
    }
  );

  return {
    days,
    series: sorted,
    ...(forArchive ? { antigravityRoutes: routes } : {}),
    totals,
    deepseekSource: deepseekDaily?.some((day) => Number.isFinite(day?.tokens)) ? 'official' : 'local',
    codexAccounts: dailyAccounts.map((account) => ({
      id: account.id,
      name: account.displayName || account.name || 'Codex',
      lifetimeTokens: account.lifetimeTokens
    })),
    codexStale: staleCodex,
    codexDailySnapshots: freshSnapshots
  };
}
