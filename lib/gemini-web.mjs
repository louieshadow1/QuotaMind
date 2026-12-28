/**
 * Google Gemini 网页端（gemini.google.com）官网用量窗口与本地记账。
 *
 * 设计定位（与 Google Antigravity 客户端严格区分）：
 * - 官网窗口仅读取浏览器 /usage 页面展示的百分比与重置时间，和本地估算分开保存；
 * - 本模块提供纯本地、零凭据接触的追踪方式：
 *   1. 按所选套餐提供可调的本地记账参考值；
 *   2. 支持面板内一键 +1 / 录入估算 Token / 重置今日计数；
 *   3. 支持可选本机油猴脚本（仅在浏览器页面内统计提交次数与可见字数估算，通过
 *      GM_xmlhttpRequest + 本机同步令牌推送到 127.0.0.1，不接触 Cookie 或登录态）；
 *   4. 所有计数与估算 Token 原子落盘于 data/gemini-web-state.json，并同步并入
 *      data/daily-history.json（geminiWebTokens 字段），长期保留不丢失。
 */
import { promises as fs } from 'node:fs';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { usageDay, writeHistoryFile, isValidDate, withHistoryLock } from './daily-history.mjs';
import { readAllGeminiOfficial } from './gemini-official.mjs';
import { parseGeminiUsage } from '../public/gemini-quota.js';

const USAGE_OFFSET_MS = 8 * 60 * 60 * 1000;
const MAX_COUNT = 100000;
const MAX_TOKENS = 1e12;
const MAX_EVENT_IDS = 400;

/** 网页端 Gemini 套餐参考限额（用户可在设置中自定义覆盖）。 */
export const GEMINI_WEB_PLANS = Object.freeze({
  pro: {
    id: 'pro',
    name: 'Google AI Pro',
    shortName: 'AI Pro',
    tier: 'pro',
    note: '网页端参考限额（gemini.google.com · 每日按 UTC+8 午夜归零）',
    limits: {
      prompts: 100,
      deepResearch: 20,
      images: 100
    },
    periods: {
      prompts: { label: 'Pro / Thinking · 今日', seconds: 86400 },
      deepResearch: { label: 'Deep Research · 今日', seconds: 86400 },
      images: { label: '图像生成 · 今日', seconds: 86400 }
    }
  },
  ultra: {
    id: 'ultra',
    name: 'Google AI Ultra',
    shortName: 'AI Ultra',
    tier: 'pro',
    note: '网页端参考限额（gemini.google.com · 每日按 UTC+8 午夜归零）',
    limits: {
      prompts: 500,
      deepResearch: 200,
      images: 1000
    },
    periods: {
      prompts: { label: 'Pro / Thinking · 今日', seconds: 86400 },
      deepResearch: { label: 'Deep Research · 今日', seconds: 86400 },
      images: { label: '图像生成 · 今日', seconds: 86400 }
    }
  },
  free: {
    id: 'free',
    name: 'Gemini 免费版',
    shortName: 'Free',
    tier: 'free',
    note: '网页端免费档参考限额（gemini.google.com）',
    limits: {
      prompts: 5,
      deepResearch: 5,
      images: 10
    },
    periods: {
      prompts: { label: 'Pro / Thinking · 今日', seconds: 86400 },
      deepResearch: { label: 'Deep Research · 本月', seconds: 2592000 },
      images: { label: '图像生成 · 今日', seconds: 86400 }
    }
  }
});

export const GEMINI_WEB_BUCKETS = Object.freeze(['prompts', 'deepResearch', 'images']);

export function resolveGeminiWebPlan(planId) {
  const key = String(planId || 'pro').trim().toLowerCase();
  return GEMINI_WEB_PLANS[key] || GEMINI_WEB_PLANS.pro;
}

export function resolveGeminiWebLimits(planId, customLimits = null) {
  const plan = resolveGeminiWebPlan(planId);
  const out = { ...plan.limits };
  if (customLimits && typeof customLimits === 'object' && !Array.isArray(customLimits)) {
    for (const bucket of GEMINI_WEB_BUCKETS) {
      const n = Math.floor(Number(customLimits[bucket]));
      if (Number.isFinite(n) && n > 0 && n <= MAX_COUNT) out[bucket] = n;
    }
  }
  return out;
}

/** 计算当前 UTC+8 对应日期的次日午夜（ISO 字符串），用于网页端每日参考重置倒计时。 */
export function nextUsageMidnightIso(now = Date.now()) {
  const today = usageDay(now);
  const [y, m, d] = today.split('-').map(Number);
  const nextUtcMs = Date.UTC(y, m - 1, d + 1, 0, 0, 0) - USAGE_OFFSET_MS;
  return new Date(nextUtcMs).toISOString();
}

/** 计算当前 UTC+8 对应月份的次月 1 日午夜（ISO 字符串）。 */
export function nextUsageMonthIso(now = Date.now()) {
  const today = usageDay(now);
  const [y, m] = today.split('-').map(Number);
  const nextUtcMs = Date.UTC(y, m, 1, 0, 0, 0) - USAGE_OFFSET_MS;
  return new Date(nextUtcMs).toISOString();
}

export function geminiWebStatePath(dataDir) {
  return path.join(String(dataDir), 'gemini-web-state.json');
}

function emptyDayRecord() {
  return { prompts: 0, deepResearch: 0, images: 0, tokens: 0 };
}

function clampInt(raw, max) {
  const n = Math.floor(Number(raw));
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.min(max, n);
}

function sanitizeAccountId(raw) {
  if (typeof raw !== 'string') return 'default';
  const clean = raw.trim().slice(0, 80);
  if (!clean || !/^[a-zA-Z0-9._:-]+$/.test(clean)) return 'default';
  return clean;
}

function normalizeAuthIndex(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0 || n > 99) return null;
  return n;
}

/** 归一化 Gemini 网页端多账号配置，始终保留主账号 default (authIndex: 0)。 */
export function normalizeGeminiWebAccounts(cfg = {}) {
  const isArray = Array.isArray(cfg);
  const basePlan = isArray ? 'pro' : (cfg?.plan || 'pro');
  const baseLimits = isArray ? null : (cfg?.limits || null);
  const rawAccounts = isArray ? cfg : (Array.isArray(cfg?.accounts) ? cfg.accounts : []);

  const defaultPlanDef = resolveGeminiWebPlan(basePlan);
  const defaultEntry = {
    id: 'default',
    name: '主账号',
    authIndex: 0,
    plan: defaultPlanDef.id,
    limits: resolveGeminiWebLimits(defaultPlanDef.id, baseLimits),
    isDefault: true
  };

  const extra = [];
  const seenIds = new Set(['default']);

  for (const item of rawAccounts) {
    if (!item || typeof item !== 'object') continue;
    const rawId = typeof item.id === 'string' ? item.id.trim() : '';
    const authIdx = normalizeAuthIndex(item.authIndex);
    const cleanName = typeof item.name === 'string' ? item.name.trim().slice(0, 60) : '';
    const hasPlan = item.plan !== undefined && item.plan !== null && String(item.plan).trim() !== '';
    const itemPlan = hasPlan ? resolveGeminiWebPlan(item.plan).id : null;
    const hasLimits = item.limits && typeof item.limits === 'object' && !Array.isArray(item.limits);

    if (rawId === 'default' || authIdx === 0) {
      if (cleanName) defaultEntry.name = cleanName;
      if (itemPlan) defaultEntry.plan = itemPlan;
      defaultEntry.limits = resolveGeminiWebLimits(defaultEntry.plan, hasLimits ? item.limits : baseLimits);
      continue;
    }

    if (!rawId || !/^[a-zA-Z0-9._:-]+$/.test(rawId) || seenIds.has(rawId)) continue;
    if (authIdx === null) continue;
    seenIds.add(rawId);
    const resolvedPlan = itemPlan || defaultPlanDef.id;
    extra.push({
      id: rawId,
      name: cleanName || `账号 ${authIdx}`,
      authIndex: authIdx,
      plan: resolvedPlan,
      limits: resolveGeminiWebLimits(resolvedPlan, hasLimits ? item.limits : null),
      isDefault: false
    });
  }

  return [defaultEntry, ...extra].sort((a, b) => {
    if (a.authIndex !== b.authIndex) return a.authIndex - b.authIndex;
    return Number(b.isDefault) - Number(a.isDefault);
  });
}

/** 按 accountId 或 authIndex 解析目标 Gemini 网页端账号 id。 */
export function resolveGeminiWebAccountId(cfg, { accountId = null, authIndex = null } = {}) {
  const accounts = normalizeGeminiWebAccounts(cfg);
  if (accountId === null && authIndex === null) return 'default';
  let target = null;
  if (accountId !== null) {
    if (typeof accountId !== 'string') return null;
    target = accounts.find((account) => account.id === accountId.trim());
    if (!target) return null;
  }
  if (authIndex !== null) {
    if (typeof authIndex !== 'number' && !(typeof authIndex === 'string' && /^\d{1,2}$/.test(authIndex))) return null;
    const idx = normalizeAuthIndex(authIndex);
    const matches = accounts.filter((account) => account.authIndex === idx);
    if (matches.length !== 1 || (target && matches[0].id !== target.id)) return null;
    target = matches[0];
  }
  return target.id;
}

function normalizeDaysMap(rawDays) {
  const days = {};
  const input = rawDays && typeof rawDays === 'object' && !Array.isArray(rawDays) ? rawDays : {};
  for (const [date, entry] of Object.entries(input)) {
    if (!isValidDate(date) || !entry || typeof entry !== 'object') continue;
    const normalized = {
      prompts: clampInt(entry.prompts, MAX_COUNT),
      deepResearch: clampInt(entry.deepResearch, MAX_COUNT),
      images: clampInt(entry.images, MAX_COUNT),
      tokens: clampInt(entry.tokens, MAX_TOKENS)
    };
    if (normalized.prompts || normalized.deepResearch || normalized.images || normalized.tokens) {
      days[date] = normalized;
    }
  }
  return days;
}

function normalizeAccountLedger(raw) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const seenEventIds = Array.isArray(input.seenEventIds)
    ? input.seenEventIds.filter((id) => typeof id === 'string' && id.trim()).slice(-MAX_EVENT_IDS)
    : [];
  return {
    lastSyncAt: typeof input.lastSyncAt === 'string' ? input.lastSyncAt : null,
    lastSyncSource: typeof input.lastSyncSource === 'string' ? input.lastSyncSource : null,
    seenEventIds,
    days: normalizeDaysMap(input.days)
  };
}

export function normalizeGeminiWebState(raw) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const accounts = {};
  if (input.accounts && typeof input.accounts === 'object' && !Array.isArray(input.accounts)) {
    for (const [id, ledger] of Object.entries(input.accounts)) {
      const cleanId = sanitizeAccountId(id);
      accounts[cleanId] = normalizeAccountLedger(ledger);
    }
  } else {
    accounts.default = normalizeAccountLedger(input);
  }
  if (!accounts.default) {
    accounts.default = normalizeAccountLedger(null);
  }
  const def = accounts.default;
  return {
    version: 2,
    updatedAt: typeof input.updatedAt === 'string' ? input.updatedAt : null,
    lastSyncAt: def.lastSyncAt,
    lastSyncSource: def.lastSyncSource,
    seenEventIds: [...def.seenEventIds],
    days: { ...def.days },
    accounts
  };
}

export async function readGeminiWebState(dataDir) {
  try {
    const raw = await fs.readFile(geminiWebStatePath(dataDir), 'utf8');
    return normalizeGeminiWebState(JSON.parse(raw));
  } catch {
    return normalizeGeminiWebState(null);
  }
}

export async function writeGeminiWebState(dataDir, state) {
  const normalized = normalizeGeminiWebState(state);
  normalized.updatedAt = new Date().toISOString();
  await writeHistoryFile(geminiWebStatePath(dataDir), normalized);
  return normalized;
}

/**
 * 记录一次网页端 Gemini 用量增量（按账号隔离，支持 eventId 幂等去重）。
 */
export async function recordGeminiWebUsage(dataDir, values) {
  // 同一文件保存所有账号。跨标签页的读取、去重和写入必须在同一把锁内。
  return withHistoryLock(geminiWebStatePath(dataDir), () => updateGeminiWebUsage(dataDir, values));
}

async function updateGeminiWebUsage(
  dataDir,
  {
    accountId = 'default',
    date = null,
    prompts = 0,
    deepResearch = 0,
    images = 0,
    tokens = 0,
    mode = 'delta', // 'delta' | 'set' | 'reset'
    source = 'manual',
    eventId = null,
    now = Date.now()
  } = {}
) {
  const cleanAccountId = sanitizeAccountId(accountId);
  const state = await readGeminiWebState(dataDir);
  if (!state.accounts[cleanAccountId]) {
    state.accounts[cleanAccountId] = normalizeAccountLedger(null);
  }
  const ledger = state.accounts[cleanAccountId];
  const targetDate = date && isValidDate(date) ? date : usageDay(now);
  const cleanEventId = typeof eventId === 'string' && eventId.trim() ? eventId.trim().slice(0, 80) : null;

  if (cleanEventId && ledger.seenEventIds.includes(cleanEventId)) {
    return {
      state,
      accountId: cleanAccountId,
      date: targetDate,
      duplicate: true,
      day: ledger.days[targetDate] || emptyDayRecord()
    };
  }

  const current = ledger.days[targetDate] ? { ...ledger.days[targetDate] } : emptyDayRecord();
  if (mode === 'reset') {
    current.prompts = 0;
    current.deepResearch = 0;
    current.images = 0;
    if (tokens === 0) current.tokens = 0;
  } else if (mode === 'set') {
    if (prompts !== undefined && prompts !== null) current.prompts = clampInt(prompts, MAX_COUNT);
    if (deepResearch !== undefined && deepResearch !== null) current.deepResearch = clampInt(deepResearch, MAX_COUNT);
    if (images !== undefined && images !== null) current.images = clampInt(images, MAX_COUNT);
    if (tokens !== undefined && tokens !== null) current.tokens = clampInt(tokens, MAX_TOKENS);
  } else {
    current.prompts = clampInt(current.prompts + clampInt(prompts, MAX_COUNT), MAX_COUNT);
    current.deepResearch = clampInt(current.deepResearch + clampInt(deepResearch, MAX_COUNT), MAX_COUNT);
    current.images = clampInt(current.images + clampInt(images, MAX_COUNT), MAX_COUNT);
    current.tokens = clampInt(current.tokens + clampInt(tokens, MAX_TOKENS), MAX_TOKENS);
  }

  if (current.prompts || current.deepResearch || current.images || current.tokens) {
    ledger.days[targetDate] = current;
  } else {
    delete ledger.days[targetDate];
  }

  if (cleanEventId) {
    ledger.seenEventIds = [...ledger.seenEventIds, cleanEventId].slice(-MAX_EVENT_IDS);
  }
  ledger.lastSyncAt = new Date(now).toISOString();
  ledger.lastSyncSource = source === 'userscript' ? 'userscript' : 'manual';

  if (cleanAccountId === 'default') {
    state.days = { ...ledger.days };
    state.seenEventIds = [...ledger.seenEventIds];
    state.lastSyncAt = ledger.lastSyncAt;
    state.lastSyncSource = ledger.lastSyncSource;
  }

  const saved = await writeGeminiWebState(dataDir, state);
  const savedLedger = saved.accounts[cleanAccountId] || normalizeAccountLedger(null);
  return {
    state: saved,
    accountId: cleanAccountId,
    date: targetDate,
    duplicate: false,
    day: savedLedger.days[targetDate] || emptyDayRecord()
  };
}

/** 汇总网页端 Gemini 累计与按日 Token（跨所有账号求和，并保留 accounts 分项）。 */
export async function collectGeminiWebUsage(dataDir, accountsCfg = null) {
  const state = await readGeminiWebState(dataDir);
  const configured = accountsCfg ? normalizeGeminiWebAccounts(accountsCfg) : [];
  const metaById = new Map(configured.map((acc) => [acc.id, acc]));
  const allIds = [];
  const seen = new Set();
  for (const acc of configured) {
    seen.add(acc.id);
    allIds.push(acc.id);
  }
  for (const id of Object.keys(state.accounts || {})) {
    if (!seen.has(id)) {
      seen.add(id);
      allIds.push(id);
    }
  }
  if (!allIds.length) allIds.push('default');

  const daily = new Map();
  let totalTokens = 0;
  let totalPrompts = 0;
  let totalDeepResearch = 0;
  let totalImages = 0;
  const activeDates = new Set();
  let latestSyncAt = null;
  let anyUserscript = false;
  const accounts = [];

  for (const id of allIds) {
    const ledger = state.accounts[id] || normalizeAccountLedger(null);
    const meta = metaById.get(id);
    let accTokens = 0;
    let accPrompts = 0;
    let accDr = 0;
    let accImages = 0;
    let accActiveDays = 0;
    for (const [date, entry] of Object.entries(ledger.days)) {
      const tokens = Number(entry.tokens || 0);
      const prompts = Number(entry.prompts || 0);
      const dr = Number(entry.deepResearch || 0);
      const images = Number(entry.images || 0);
      if (tokens > 0) {
        daily.set(date, (daily.get(date) || 0) + tokens);
        accTokens += tokens;
        totalTokens += tokens;
      }
      if (tokens > 0 || prompts > 0 || dr > 0 || images > 0) {
        accActiveDays += 1;
        activeDates.add(date);
      }
      accPrompts += prompts;
      accDr += dr;
      accImages += images;
      totalPrompts += prompts;
      totalDeepResearch += dr;
      totalImages += images;
    }
    if (ledger.lastSyncSource === 'userscript') anyUserscript = true;
    if (ledger.lastSyncAt && (!latestSyncAt || ledger.lastSyncAt > latestSyncAt)) {
      latestSyncAt = ledger.lastSyncAt;
    }
    const accSource =
      ledger.lastSyncSource === 'userscript' ? 'userscript' : accTokens > 0 || accActiveDays > 0 ? 'manual' : 'none';
    accounts.push({
      id,
      name: meta?.name || (id === 'default' ? '主账号' : id),
      authIndex: meta?.authIndex ?? (id === 'default' ? 0 : null),
      plan: meta?.plan || 'pro',
      tokens: { input: null, cached: null, cacheWrite: null, output: null, total: accTokens },
      requests: accPrompts + accDr + accImages,
      prompts: accPrompts,
      deepResearch: accDr,
      images: accImages,
      activeDays: accActiveDays,
      source: accSource,
      lastSyncAt: ledger.lastSyncAt
    });
  }

  return {
    tokens: { input: null, cached: null, cacheWrite: null, output: null, total: totalTokens },
    requests: totalPrompts + totalDeepResearch + totalImages,
    prompts: totalPrompts,
    deepResearch: totalDeepResearch,
    images: totalImages,
    activeDays: activeDates.size,
    daily,
    accounts,
    source: anyUserscript ? 'userscript' : totalTokens > 0 || activeDates.size > 0 ? 'manual' : 'none',
    lastSyncAt: latestSyncAt
  };
}

function buildGeminiWebAccountQuota(account, ledger, official, now) {
  const planDef = resolveGeminiWebPlan(account.plan);
  const resolvedLimits = resolveGeminiWebLimits(planDef.id, account.limits);
  const today = usageDay(now);
  const monthPrefix = today.slice(0, 7);
  const todayEntry = ledger.days[today] || emptyDayRecord();

  const monthDeepResearch = Object.entries(ledger.days)
    .filter(([date]) => date.startsWith(monthPrefix))
    .reduce((sum, [, entry]) => sum + Number(entry.deepResearch || 0), 0);

  const dayReset = nextUsageMidnightIso(now);
  const monthReset = nextUsageMonthIso(now);

  const countFor = (bucket) =>
    planDef.periods[bucket].seconds >= 2592000 && bucket === 'deepResearch'
      ? monthDeepResearch
      : Number(todayEntry[bucket] || 0);

  const windows = GEMINI_WEB_BUCKETS.map((bucket) => {
    const usedCount = countFor(bucket);
    const limitCount = resolvedLimits[bucket];
    const usedPercent = limitCount > 0 ? Math.max(0, Math.min(100, Math.round((usedCount / limitCount) * 1000) / 10)) : 0;
    const period = planDef.periods[bucket];
    return {
      key: account.isDefault ? `gemini-web-${bucket}` : `gemini-web-${account.id}-${bucket}`,
      kind: 'custom',
      bucket,
      label: period.label,
      windowSeconds: period.seconds,
      usedPercent,
      usedCount,
      limitCount,
      resetAt: period.seconds >= 2592000 ? monthReset : dayReset
    };
  });

  const sourceNote =
    ledger.lastSyncSource === 'userscript'
      ? '已接入油猴脚本本地估算同步（可随时手动微调）'
      : '本地记账上限仅供参考，官网算力窗口独立同步';

  return {
    id: account.id,
    name: account.name,
    authIndex: account.authIndex,
    isDefault: Boolean(account.isDefault),
    source: ledger.lastSyncSource || 'manual',
    plan: planDef.id,
    planMeta: {
      id: planDef.id,
      name: planDef.name,
      tier: planDef.tier,
      expectedWindows: [],
      note: planDef.note
    },
    official: official || null,
    today: {
      date: today,
      ...todayEntry
    },
    limits: resolvedLimits,
    windows,
    fetchedAt: ledger.lastSyncAt || new Date(now).toISOString(),
    notes: [sourceNote]
  };
}

/** 构建 /api/quota 使用的标准 provider 卡片结构（含多账号 accounts 列表，顶层兼容主账号）。 */
export async function fetchGeminiWebQuota({
  dataDir,
  plan = 'pro',
  limits = null,
  accounts = null,
  name = 'Gemini 网页端',
  now = Date.now()
} = {}) {
  const normalizedAccounts = normalizeGeminiWebAccounts({ plan, limits, accounts });
  const [state, officialMap] = await Promise.all([readGeminiWebState(dataDir), readAllGeminiOfficial(dataDir, now)]);
  const accountEntries = normalizedAccounts.map((acc) => {
    const ledger = state.accounts[acc.id] || normalizeAccountLedger(null);
    const official = officialMap[acc.id] || null;
    return buildGeminiWebAccountQuota(acc, ledger, official, now);
  });
  const primary = accountEntries.find((entry) => entry.isDefault) || accountEntries[0];

  return {
    id: 'gemini-web',
    name,
    kind: 'gemini-web',
    status: 'ok',
    official: primary.official,
    source: primary.source,
    plan: primary.plan,
    planMeta: primary.planMeta,
    credits: null,
    today: primary.today,
    limits: primary.limits,
    windows: primary.windows,
    accounts: accountEntries,
    fetchedAt: primary.fetchedAt,
    notes: primary.notes
  };
}

/** 确保存在本机专用的油猴同步令牌（存于 data/secrets.json，绝不泄露到 /api/config）。 */
export async function ensureGeminiWebSyncToken(store) {
  const existing = await store.getSecret('GEMINI_WEB_SYNC_TOKEN');
  if (existing && existing.length >= 16) return existing;
  const fresh = 'gw_' + randomBytes(24).toString('hex');
  await store.setSecret('GEMINI_WEB_SYNC_TOKEN', fresh);
  return fresh;
}

// 在用户脚本沙箱内运行。只看用量页的已呈现文字，聊天页只沿用本地计数。
function watchGeminiQuota(parse, postSync, getAuthIndex) {
  let pathKey = '';
  let loadedAt = 0;
  let previous = '';
  let sent = '';
  let sending = false;
  let retryAt = 0;
  function sample() {
    const url = new URL(location.href);
    const usage = /^\/(?:u\/\d+\/)?usage\/?$/.test(url.pathname);
    if (!usage) {
      pathKey = '';
      return;
    }
    const authIndex = getAuthIndex(url);
    const nextKey = url.pathname + ':' + authIndex;
    const now = Date.now();
    if (pathKey !== nextKey) {
      pathKey = nextKey;
      loadedAt = now;
      sent = previous = '';
      retryAt = 0;
    }
    // 只有用户从面板打开的专用用量页才自动刷新。切到聊天或其它页面立即停止。
    if (url.hash === '#quotamind' && now - loadedAt >= 300000 && !document.hasFocus()) {
      loadedAt = now;
      location.reload();
      return;
    }
    if (sending || now < retryAt) return;
    const area = document.querySelector('main, [role="main"]') || document.body;
    const official = parse(area?.innerText, now);
    if (!official) {
      previous = '';
      return;
    }
    // 相对重置时间在每次采样时会有秒级差异，不能用它作内容签名。
    const key = JSON.stringify([official.fiveHour, official.weekly].map(w => w && [w.usedPercent, !!w.resetAt]));
    if (previous !== key) {
      previous = key;
      return;
    }
    // 等候异步呈现。相同页面不靠重复发送来伪造新鲜度。
    if (sent === key || ((!official.fiveHour || !official.weekly) && now - loadedAt < 10000)) return;
    sending = true;
    postSync({ official, authIndex }, ok => {
      sending = false;
      if (ok) sent = key;
      else retryAt = Date.now() + 30000;
    });
  }
  sample();
  setInterval(sample, 2500);
}

/** 生成面向 Tampermonkey / Violentmonkey 的本机双重同步脚本。 */
export function buildGeminiWebUserscript({ port = 8799, syncToken = '' } = {}) {
  const safePort = Number.isInteger(Number(port)) && Number(port) > 0 ? Number(port) : 8799;
  const endpoint = `http://127.0.0.1:${safePort}/api/gemini-web/sync`;
  return `// ==UserScript==
// @name         额度一念 · Gemini 网页端用量同步
// @namespace    https://127.0.0.1/quota-board
// @version      2.1.0
// @description  仅向本机额度一念同步 Gemini 用量页的两个窗口、聊天次数与 Token 估算，不发送原文。
// @match        https://gemini.google.com/*
// @noframes
// @grant        GM_xmlhttpRequest
// @connect      127.0.0.1
// @run-at       document-idle
// ==/UserScript==

(function () {
  'use strict';

  const ENDPOINT = ${JSON.stringify(endpoint)};
  const SYNC_TOKEN = ${JSON.stringify(String(syncToken || ''))};

  let lastSubmitAt = 0;
  let lastReplyDigest = '';

  function getAuthIndex(url) {
    const u = url || new URL(location.href);
    const pathMatch = u.pathname.match(/^\\/u\\/(\\d+)(?:\\/|$)/);
    if (pathMatch) return Number.parseInt(pathMatch[1], 10);
    const queryVal = u.searchParams.get('authuser');
    if (queryVal && /^\\d+$/.test(queryVal)) return Number.parseInt(queryVal, 10);
    return 0;
  }

  function estimateTokens(text) {
    const s = String(text || '').trim();
    if (!s) return 0;
    let cjk = 0;
    for (let i = 0; i < s.length; i += 1) {
      const code = s.charCodeAt(i);
      if ((code >= 0x4e00 && code <= 0x9fff) || (code >= 0x3400 && code <= 0x4dbf)) cjk += 1;
    }
    const other = s.length - cjk;
    return Math.max(1, Math.round(cjk * 1.5 + other / 4));
  }

  function detectBucket(promptText) {
    const pageText = (document.body?.innerText || '').slice(0, 1500);
    if (/deep\\s*research/i.test(promptText) || /deep\\s*research/i.test(pageText) && /研究计划|research plan/i.test(pageText)) {
      return 'deepResearch';
    }
    if (/^(画|生成|绘制).*(图|插画|海报|照片)|\\b(generate|create|draw)\\s+(an?\\s+)?image\\b/i.test(promptText.trim())) {
      return 'images';
    }
    return 'prompts';
  }

  function postSync(payload, done = () => {}) {
    if (typeof GM_xmlhttpRequest !== 'function') return done(false);
    GM_xmlhttpRequest({
      method: 'POST',
      url: ENDPOINT,
      headers: {
        'Content-Type': 'application/json',
        'X-Gemini-Sync-Token': SYNC_TOKEN
      },
      data: JSON.stringify(payload),
      timeout: 5000,
      onload: res => done(res.status === 200),
      onerror: () => done(false),
      onabort: () => done(false),
      ontimeout: () => done(false)
    });
  }

  function readPromptText() {
    const editor =
      document.querySelector('rich-textarea .ql-editor') ||
      document.querySelector('[contenteditable="true"][role="textbox"]') ||
      document.querySelector('textarea');
    return editor ? String(editor.innerText || editor.value || '').trim() : '';
  }

  function scheduleReplyEstimate(eventPrefix, authIndex) {
    setTimeout(() => {
      const replies = document.querySelectorAll('model-response, .model-response-text, message-content');
      const last = replies.length ? replies[replies.length - 1] : null;
      const text = last ? String(last.innerText || '').trim() : '';
      if (!text) return;
      const digest = text.length + ':' + text.slice(0, 48) + ':' + text.slice(-32);
      if (digest === lastReplyDigest) return;
      lastReplyDigest = digest;
      const est = estimateTokens(text);
      if (est > 0) {
        postSync({
          tokens: est,
          source: 'userscript',
          eventId: eventPrefix + '-reply-' + text.length,
          authIndex
        });
      }
    }, 8000);
  }

  function onUserSubmit() {
    const now = Date.now();
    if (now - lastSubmitAt < 1200) return;
    const text = readPromptText();
    if (!text) return;
    lastSubmitAt = now;
    const authIndex = getAuthIndex();
    const bucket = detectBucket(text);
    const estInput = estimateTokens(text);
    const eventPrefix = 'gw-' + now;
    postSync({
      [bucket]: 1,
      tokens: estInput,
      source: 'userscript',
      eventId: eventPrefix,
      authIndex
    });
    scheduleReplyEstimate(eventPrefix, authIndex);
  }

  (${watchGeminiQuota.toString()})(${parseGeminiUsage.toString()}, postSync, getAuthIndex);

  document.addEventListener(
    'keydown',
    (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
        const target = e.target;
        if (target && (target.matches?.('textarea, [contenteditable="true"]') || target.closest?.('rich-textarea'))) {
          onUserSubmit();
        }
      }
    },
    true
  );

  document.addEventListener(
    'click',
    (e) => {
      const btn = e.target?.closest?.('button[aria-label*="Send"], button[aria-label*="发送"], button.send-button');
      if (btn && !btn.disabled) onUserSubmit();
    },
    true
  );
})();
`;
}
