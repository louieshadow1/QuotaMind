/**
 * Google Antigravity（谷歌反重力）本地只读适配器。
 *
 * 数据来源（全部纯本地只读，不接触凭据、不伪造请求头、不调用未公开接口）：
 * 1. 额度查询（fetchAntigravityUsage）：
 *    - 优先尝试官方第一方公开 CLI `agy usage --json`（仅在本机已安装 agy 时执行）；
 *    - 若未安装 agy CLI，自动回退读取本机 Antigravity 主题守护进程实时落盘的
 *      `~/.gemini/antigravity/codex-theme/user/quota-samples.json`，还原各模型池的
 *      5 小时与 7 天已用/剩余比例及重置时间。
 * 2. Token 用量与按天统计（collectAntigravityUsage）：
 *    - 只读扫描桌面端和 CLI 的 conversations/*.db（使用 Node 内置 node:sqlite）；
 *    - 兼容回退 `~/.gemini/antigravity/theme-patch/.cache/sidecar-token-analytics-index.json`。
 */
import { promises as fs, existsSync } from 'node:fs';
import { execFile } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { UnconfiguredError } from './adapters.mjs';
import { expandHome } from './config.mjs';
import { usageDay } from './daily-history.mjs';
import { createRouteLedger } from './antigravity-routes.mjs';

const execFileAsync = promisify(execFile);

const MAX_TIME_MS = 8.64e15;
const STALE_SAMPLE_MS = 24 * 60 * 60 * 1000;

const POOL_DEFINITIONS = Object.freeze({
  gemini: Object.freeze({
    id: 'gemini',
    label: 'Gemini 共享池',
    windowPrefix: 'Gemini',
    defaultModels: Object.freeze(['Gemini Neon', 'Gemini Carbon', 'Gemini Helium', 'Gemini Hydrogen', 'Orchestrator']),
    order: 10
  }),
  'gemini-pro': Object.freeze({
    id: 'gemini-pro',
    label: 'Gemini Pro / 旗舰池',
    windowPrefix: 'Gemini Pro',
    defaultModels: Object.freeze(['Gemini Pro']),
    order: 15
  }),
  'gemini-neon': Object.freeze({
    id: 'gemini-neon',
    label: 'Gemini Neon 池',
    windowPrefix: 'Gemini Neon',
    defaultModels: Object.freeze(['Gemini Neon']),
    order: 20
  }),
  'gemini-carbon': Object.freeze({
    id: 'gemini-carbon',
    label: 'Gemini Carbon 池',
    windowPrefix: 'Gemini Carbon',
    defaultModels: Object.freeze(['Gemini Carbon']),
    order: 25
  }),
  'gemini-flash': Object.freeze({
    id: 'gemini-flash',
    label: 'Gemini 轻量池',
    windowPrefix: 'Gemini Flash',
    defaultModels: Object.freeze(['Gemini Helium', 'Gemini Hydrogen']),
    order: 30
  }),
  'claude-gpt': Object.freeze({
    id: 'claude-gpt',
    label: 'Claude / 第三方池',
    windowPrefix: 'Claude / GPT',
    defaultModels: Object.freeze(['Claude Opus 5.5', 'Claude Sonnet 5.5']),
    order: 40
  })
});

export const POOL_CATALOG = Object.freeze({
  gemini: POOL_DEFINITIONS.gemini,
  'gemini-shared': POOL_DEFINITIONS.gemini,
  'gemini-pro': POOL_DEFINITIONS['gemini-pro'],
  'gemini-neon': POOL_DEFINITIONS['gemini-neon'],
  'gemini-carbon': POOL_DEFINITIONS['gemini-carbon'],
  'gemini-flash': POOL_DEFINITIONS['gemini-flash'],
  'gemini-helium': POOL_DEFINITIONS['gemini-flash'],
  'gemini-hydrogen': POOL_DEFINITIONS['gemini-flash'],
  'claude-gpt': POOL_DEFINITIONS['claude-gpt'],
  claude: POOL_DEFINITIONS['claude-gpt'],
  '3p': POOL_DEFINITIONS['claude-gpt'],
  'third-party': POOL_DEFINITIONS['claude-gpt'],
  anthropic: POOL_DEFINITIONS['claude-gpt']
});

function clampPercent(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  return Math.max(0, Math.min(100, Math.round(n * 10) / 10));
}

function toIso(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value <= 0) return null;
    const ms = value < 1e12 ? value * 1000 : value;
    if (Math.abs(ms) > MAX_TIME_MS) return null;
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) return toIso(Number(trimmed));
    const d = new Date(trimmed);
    if (Number.isNaN(d.getTime()) || Math.abs(d.getTime()) > MAX_TIME_MS) return null;
    return d.toISOString();
  }
  return null;
}

function normalizePoolSlug(raw) {
  return String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[\s/_]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
}

function resolvePoolMeta(rawKey, rawLabel = null) {
  const candidates = [rawKey, rawLabel].filter((v) => typeof v === 'string' && v.trim());
  for (const candidate of candidates) {
    const slug = normalizePoolSlug(candidate);
    if (slug && POOL_CATALOG[slug]) {
      return { ...POOL_CATALOG[slug], known: true };
    }
  }
  const fallbackLabel = String(rawLabel || rawKey || '模型池').trim() || '模型池';
  const fallbackId = normalizePoolSlug(rawKey || rawLabel) || 'pool';
  return {
    id: fallbackId,
    label: fallbackLabel,
    windowPrefix: fallbackLabel,
    defaultModels: [],
    order: 1000,
    known: false
  };
}

function extractModels(source, meta) {
  const rawList =
    (Array.isArray(source?.models) && source.models) ||
    (Array.isArray(source?.model_ids) && source.model_ids) ||
    (Array.isArray(source?.model_names) && source.model_names) ||
    null;
  if (rawList) {
    const cleaned = [];
    const seen = new Set();
    for (const item of rawList) {
      const name = typeof item === 'string' ? item.trim() : '';
      if (!name || seen.has(name)) continue;
      seen.add(name);
      cleaned.push(name);
    }
    if (cleaned.length) {
      return { models: cleaned, modelsInferred: false };
    }
  }
  if (meta.defaultModels && meta.defaultModels.length) {
    return { models: [...meta.defaultModels], modelsInferred: true };
  }
  return { models: [], modelsInferred: false };
}

function buildPoolWindow({ key, label, usedPercent, resetAt, windowSeconds }) {
  const used = clampPercent(usedPercent);
  if (used === null) return null;
  return {
    key,
    label,
    usedPercent: used,
    remainingPercent: clampPercent(100 - used),
    resetAt: resetAt || null,
    windowSeconds: Number.isFinite(Number(windowSeconds)) ? Number(windowSeconds) : null
  };
}

function finalizePool(entry) {
  const allBuckets = [entry.fiveHour, entry.weekly, ...entry.extraWindows].filter(Boolean);
  let lowest = null;
  for (const bucket of allBuckets) {
    if (bucket.remainingPercent === null || bucket.remainingPercent === undefined) continue;
    if (lowest === null || bucket.remainingPercent < lowest) lowest = bucket.remainingPercent;
  }
  return {
    id: entry.id,
    label: entry.label,
    models: entry.models,
    modelsInferred: entry.modelsInferred,
    fiveHour: entry.fiveHour,
    weekly: entry.weekly,
    extraWindows: entry.extraWindows,
    lowestRemainingPercent: lowest,
    updatedAt: entry.updatedAt || null
  };
}

function defaultSamplesPath(home = os.homedir()) {
  return path.join(home, '.gemini', 'antigravity', 'codex-theme', 'user', 'quota-samples.json');
}

function defaultAccountsPath(home = os.homedir()) {
  return path.join(home, '.gemini', 'antigravity', 'codex-theme', 'user', 'accounts.json');
}

function defaultTimelinePath(home = os.homedir()) {
  return path.join(home, '.gemini', 'antigravity', 'codex-theme', 'user', 'account-timeline.json');
}

function defaultConversationsDir(home = os.homedir()) {
  return path.join(home, '.gemini', 'antigravity', 'conversations');
}

function defaultSidecarIndexPath(home = os.homedir()) {
  return path.join(home, '.gemini', 'antigravity', 'theme-patch', '.cache', 'sidecar-token-analytics-index.json');
}

const GOOGLE_PLAN_MAP = Object.freeze({
  pro: 'Google AI Pro',
  ultra: 'Google AI Ultra',
  free: 'Gemini 免费版'
});

/** 格式化 Google 套餐名（绝不把邮箱或 'antigravity' 当作套餐展示）。 */
export function formatGooglePlanName(rawPlan, fallbackPlan = null) {
  const cleanRaw = typeof rawPlan === 'string' ? rawPlan.trim() : '';
  if (cleanRaw && !cleanRaw.includes('@') && cleanRaw.toLowerCase() !== 'antigravity') {
    const mapped = GOOGLE_PLAN_MAP[cleanRaw.toLowerCase()];
    return mapped || cleanRaw;
  }
  const cleanFallback = typeof fallbackPlan === 'string' ? fallbackPlan.trim() : '';
  if (cleanFallback && !cleanFallback.includes('@') && cleanFallback.toLowerCase() !== 'antigravity') {
    const mapped = GOOGLE_PLAN_MAP[cleanFallback.toLowerCase()];
    return mapped || cleanFallback;
  }
  return null;
}

const EFFORT_SUFFIX_RE = /\s*\((?:extra\s*high|x-?high|high|medium|low|minimal)\)\s*$/i;

function modelFamily(text) {
  const s = String(text || '').toLowerCase();
  if (!s) return '';
  if (s.includes('orchestrator')) return 'orchestrator';
  if (s.includes('neon')) return 'neon';
  if (s.includes('carbon')) return 'carbon';
  if (s.includes('helium')) return 'helium';
  if (s.includes('hydrogen')) return 'hydrogen';
  if (s.includes('opus')) return 'opus';
  if (s.includes('sonnet')) return 'sonnet';
  if (s.includes('haiku')) return 'haiku';
  if (s.includes('claude')) return 'claude';
  if (s.includes('gpt')) return 'gpt';
  if (s.includes('flash')) return 'flash';
  if (s.includes('gemini')) return 'gemini';
  return '';
}

function canonicalizeModelName(raw) {
  const stripped = String(raw || '').replace(EFFORT_SUFFIX_RE, '').trim();
  if (!stripped) return '';
  const lower = stripped.toLowerCase();
  const compact = lower.replace(/[\s_-]+/g, ' ').trim();
  if (compact === 'gemini 4 neon' || compact === 'gemini neon') return 'Gemini Neon';
  if (compact === 'gemini 4 carbon' || compact === 'gemini carbon') return 'Gemini Carbon';
  if (compact === 'gemini 4 helium' || compact === 'gemini helium') return 'Gemini Helium';
  if (compact === 'gemini 4 hydrogen' || compact === 'gemini hydrogen') return 'Gemini Hydrogen';
  if (lower.startsWith('orchestrator')) {
    if (lower.includes('neon')) return 'Orchestrator (Neon)';
    if (lower.includes('carbon')) return 'Orchestrator (Carbon)';
    return 'Orchestrator';
  }
  if (compact === 'claude opus 5 5' || compact === 'claude opus 5.5') return 'Claude Opus 5.5';
  if (compact === 'claude sonnet 5 5' || compact === 'claude sonnet 5.5') return 'Claude Sonnet 5.5';
  return stripped;
}

/** 规范化 Antigravity 模型显示名（剔除思考强度后缀并校验 client/response 同族）。 */
export function normalizeAntigravityModel(clientLabel, responseVer) {
  const client = typeof clientLabel === 'string' ? clientLabel.trim() : '';
  const resp = typeof responseVer === 'string' ? responseVer.trim() : '';
  if (!client && !resp) return '';
  let picked = client || resp;
  if (client && resp) {
    const cf = modelFamily(client);
    const rf = modelFamily(resp);
    if (cf && rf && cf !== rf) {
      picked = resp;
    }
  }
  return canonicalizeModelName(picked);
}

/** 按模型名与原始 ID 归类 Antigravity 算力池：gemini / claude-gpt / other。 */
export function classifyAntigravityPool(modelName = '', rawId = '') {
  const name = String(modelName || '').toLowerCase();
  const raw = String(rawId || '').toLowerCase();
  const combined = `${raw} ${name}`;
  if (
    raw.includes('/') ||
    raw.includes('ag-mp-') ||
    raw.includes('ag-ext-') ||
    /\b(?:deepseek|qwen|glm|kimi|minimax|doubao|mistral|llama|grok|openrouter|wb2api)\b/i.test(combined) ||
    combined.includes('wb2api') ||
    combined.includes('openrouter')
  ) {
    return 'other';
  }
  if (/(?:claude|gpt|opus|sonnet|haiku|120b)/i.test(combined)) {
    return 'claude-gpt';
  }
  if (/(?:gemini|neon|hydrogen|carbon|argon|helium|orchestrator|flash|pro)/i.test(combined)) {
    return 'gemini';
  }
  return 'other';
}

function buildGroupsToPools(rawGroups, fetchedIso, keyPrefix = 'ag') {
  const poolMap = new Map();
  const windows = [];
  for (let i = 0; i < rawGroups.length; i += 1) {
    const g = rawGroups[i];
    if (!g || typeof g !== 'object') continue;
    const rawKey = g.pool || g.group_id || g.id || g.key || '';
    const rawLabel = g.label || g.name || '';
    const meta = resolvePoolMeta(rawKey, rawLabel || `模型池 ${i + 1}`);
    const groupPrefix = meta.known ? meta.windowPrefix : String(rawLabel || rawKey || `模型池 ${i + 1}`).trim();
    const { models, modelsInferred } = extractModels(g, meta);

    let poolEntry = poolMap.get(meta.id);
    if (!poolEntry) {
      poolEntry = {
        id: meta.id,
        label: meta.label,
        order: meta.order,
        seq: i,
        models,
        modelsInferred,
        fiveHour: null,
        weekly: null,
        extraWindows: [],
        updatedAt: fetchedIso
      };
      poolMap.set(meta.id, poolEntry);
    } else if (!modelsInferred && models.length) {
      poolEntry.models = models;
      poolEntry.modelsInferred = false;
    }

    const buckets = Array.isArray(g.buckets) && g.buckets.length ? g.buckets : [g];
    for (let j = 0; j < buckets.length; j += 1) {
      const b = buckets[j];
      if (!b || typeof b !== 'object') continue;
      const rem = b.remaining_fraction ?? b.remainingFraction;
      const remPctRaw = b.remaining_percent ?? b.remainingPct;
      let usedPercent = null;
      if (rem !== undefined && rem !== null && Number.isFinite(Number(rem))) {
        usedPercent = clampPercent((1 - Math.max(0, Math.min(1, Number(rem)))) * 100);
      } else if (remPctRaw !== undefined && remPctRaw !== null && Number.isFinite(Number(remPctRaw))) {
        usedPercent = clampPercent(100 - Number(remPctRaw));
      } else if (b.used_percent !== undefined && b.used_percent !== null) {
        usedPercent = clampPercent(b.used_percent);
      }
      if (usedPercent === null) continue;

      const periodRaw = String(b.label || b.window || b.period || b.bucket_type || b.id || '').trim();
      const lowerPeriod = periodRaw.toLowerCase();
      let periodKind = 'extra';
      let periodLabel = periodRaw;
      let windowSeconds = Number.isFinite(Number(b.window_seconds ?? b.windowSeconds))
        ? Number(b.window_seconds ?? b.windowSeconds)
        : null;
      if (/5h|5\s*hour|session|short/i.test(lowerPeriod)) {
        periodKind = 'fiveHour';
        periodLabel = '5 小时';
        windowSeconds = 18000;
      } else if (/7d|week|7\s*day/i.test(lowerPeriod)) {
        periodKind = 'weekly';
        periodLabel = '7 天';
        windowSeconds = 604800;
      }

      const label = periodLabel && periodLabel !== groupPrefix ? `${groupPrefix} · ${periodLabel}` : groupPrefix;
      const resetAt = toIso(b.reset_time || b.resetTime || b.reset_at || b.resetAt);
      const winKey = `${keyPrefix}-${i}-${j}`;
      windows.push({
        key: winKey,
        kind: 'custom',
        label,
        windowSeconds,
        usedPercent,
        resetAt
      });

      const bucketEntry = buildPoolWindow({
        key: winKey,
        label: periodLabel || groupPrefix,
        usedPercent,
        resetAt,
        windowSeconds
      });
      if (bucketEntry) {
        if (periodKind === 'fiveHour' && !poolEntry.fiveHour) {
          poolEntry.fiveHour = bucketEntry;
        } else if (periodKind === 'weekly' && !poolEntry.weekly) {
          poolEntry.weekly = bucketEntry;
        } else {
          poolEntry.extraWindows.push(bucketEntry);
        }
      }
    }
  }
  const pools = [...poolMap.values()]
    .filter((entry) => entry.fiveHour || entry.weekly || entry.extraWindows.length)
    .sort((a, b) => a.order - b.order || a.seq - b.seq)
    .map(finalizePool);
  return { pools, windows };
}

function buildPoolsFromSampleEntries(rows) {
  const latestByPool = new Map();
  let newestTs = 0;
  let latestPlan = null;
  for (const row of rows) {
    const rawLabel = row.label || row.poolLabel || null;
    const meta = resolvePoolMeta(row.key, rawLabel);
    const ts = Number(row.ts || 0);
    const prev = latestByPool.get(meta.id);
    if (!prev || ts >= Number(prev.sample.ts || 0)) {
      latestByPool.set(meta.id, { meta, sample: row });
    }
    if (ts >= newestTs) {
      newestTs = ts;
      const candidatePlan = row.plan || row.tier;
      if (typeof candidatePlan === 'string' && candidatePlan.trim()) {
        latestPlan = candidatePlan.trim();
      }
    }
  }

  const orderedEntries = [...latestByPool.values()].sort(
    (a, b) => a.meta.order - b.meta.order || a.meta.id.localeCompare(b.meta.id)
  );

  const windows = [];
  const pools = [];
  for (const { meta, sample } of orderedEntries) {
    const fiveHourRem = clampPercent(sample.fiveHourPct);
    const weeklyRem = clampPercent(sample.weeklyPct);
    const { models, modelsInferred } = extractModels(sample, meta);
    const sampleTs = Number(sample.ts || 0);
    const sampleIso = sampleTs > 0 ? new Date(sampleTs).toISOString() : null;

    let fiveHour = null;
    let weekly = null;

    if (fiveHourRem !== null) {
      const usedPercent = clampPercent(100 - fiveHourRem);
      const resetAt = toIso(sample.fiveHourReset);
      const winKey = `${meta.id}-5h`;
      windows.push({
        key: winKey,
        kind: 'custom',
        label: `${meta.windowPrefix} · 5 小时`,
        windowSeconds: 18000,
        usedPercent,
        resetAt
      });
      fiveHour = buildPoolWindow({
        key: winKey,
        label: '5 小时',
        usedPercent,
        resetAt,
        windowSeconds: 18000
      });
    }
    if (weeklyRem !== null) {
      const usedPercent = clampPercent(100 - weeklyRem);
      const resetAt = toIso(sample.weeklyReset);
      const winKey = `${meta.id}-7d`;
      windows.push({
        key: winKey,
        kind: 'custom',
        label: `${meta.windowPrefix} · 7 天`,
        windowSeconds: 604800,
        usedPercent,
        resetAt
      });
      weekly = buildPoolWindow({
        key: winKey,
        label: '7 天',
        usedPercent,
        resetAt,
        windowSeconds: 604800
      });
    }

    if (fiveHour || weekly) {
      pools.push(
        finalizePool({
          id: meta.id,
          label: meta.label,
          models,
          modelsInferred,
          fiveHour,
          weekly,
          extraWindows: [],
          updatedAt: sampleIso
        })
      );
    }
  }

  return { pools, windows, newestTs, latestPlan };
}

function accountIdFromEmail(email) {
  const clean = typeof email === 'string' ? email.trim().toLowerCase() : '';
  return clean ? `ag:${clean}` : 'ag:default';
}

function sanitizeSafeLabel(raw, maxLen = 80) {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.trim().slice(0, maxLen);
  return cleaned || null;
}

/** 只读提取本机 Antigravity 主题插件 accounts.json 中的脱敏元数据（绝不读取/返回凭据字段）。 */
export async function readAntigravityLocalAccounts({ home = os.homedir(), accountsPath = null } = {}) {
  const file = accountsPath ? expandHome(accountsPath) : defaultAccountsPath(home);
  let parsed = null;
  try {
    parsed = JSON.parse(await fs.readFile(file, 'utf8'));
  } catch {
    return [];
  }
  const rawAccounts = Array.isArray(parsed?.accounts) ? parsed.accounts : [];
  if (!rawAccounts.length) return [];
  const activeId = typeof parsed?.activeId === 'string' ? parsed.activeId.trim() : null;
  const out = [];
  for (const item of rawAccounts) {
    if (!item || typeof item !== 'object') continue;
    const rawId = sanitizeSafeLabel(item.id, 120);
    const email = sanitizeSafeLabel(item.email, 160);
    if (!rawId && !email) continue;
    const rawPlan = sanitizeSafeLabel(item.planName || item.plan || item.tier, 80);
    const accountStatus = sanitizeSafeLabel(item.accountStatus || item.status, 40) || null;
    const updatedAt = toIso(item.updatedAt ?? item.updated_at ?? item.lastQuota?.fetchedAt ?? item.lastQuota?.updatedAt);
    let lastQuota = null;
    const rawGroups = Array.isArray(item.lastQuota?.groups) ? item.lastQuota.groups : null;
    if (rawGroups && rawGroups.length) {
      const { pools, windows } = buildGroupsToPools(rawGroups, updatedAt, 'ag-local');
      if (pools.length || windows.length) {
        lastQuota = {
          updatedAt,
          pools,
          windows
        };
      }
    }
    out.push({
      id: rawId || accountIdFromEmail(email),
      email,
      planName: formatGooglePlanName(rawPlan, null),
      rawPlan,
      accountStatus,
      updatedAt,
      active: Boolean(activeId && rawId && rawId === activeId),
      lastQuota
    });
  }
  return out;
}

/** 探测本机官方 agy CLI 可执行文件路径（不执行任何进程）。 */
export function resolveAgyBinary({ home = os.homedir(), agyPath = null, env = process.env } = {}) {
  const candidates = [];
  if (typeof agyPath === 'string' && agyPath.trim()) {
    candidates.push(expandHome(agyPath.trim()));
  }
  if (process.platform === 'win32') {
    const localAppData = env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
    const appData = env.APPDATA || path.join(home, 'AppData', 'Roaming');
    candidates.push(
      path.join(localAppData, 'agy', 'bin', 'agy.exe'),
      path.join(localAppData, 'agy', 'bin', 'agy.cmd'),
      path.join(localAppData, 'Programs', 'antigravity', 'bin', 'agy.exe'),
      path.join(localAppData, 'Programs', 'antigravity', 'bin', 'agy.cmd'),
      path.join(localAppData, 'Programs', 'antigravity', 'resources', 'bin', 'agy.exe'),
      path.join(localAppData, 'Programs', 'antigravity', 'resources', 'bin', 'agy.cmd'),
      path.join(home, '.local', 'bin', 'agy.exe'),
      path.join(appData, 'npm', 'agy.cmd')
    );
  } else {
    candidates.push(
      path.join(home, '.local', 'bin', 'agy'),
      '/usr/local/bin/agy',
      '/opt/homebrew/bin/agy',
      '/Applications/Antigravity.app/Contents/Resources/bin/agy'
    );
  }
  const pathEnv = (env && (env.PATH || env.Path)) || '';
  if (typeof pathEnv === 'string' && pathEnv.trim()) {
    const names = process.platform === 'win32' ? ['agy.exe', 'agy.cmd'] : ['agy'];
    for (const rawDir of pathEnv.split(path.delimiter)) {
      const dir = rawDir.trim().replace(/^"+|"+$/g, '');
      if (!dir) continue;
      for (const binName of names) {
        candidates.push(path.join(dir, binName));
      }
    }
  }
  for (const candidate of candidates) {
    try {
      if (candidate && existsSync(candidate)) return candidate;
    } catch {
      /* ignore */
    }
  }
  return null;
}

/** 解析官方 `agy usage --json` 输出为标准 provider 结构。 */
export function parseAgyUsageOutput(stdoutText, { now = Date.now(), name = 'Google Antigravity', fallbackPlan = null } = {}) {
  const trimmed = String(stdoutText || '').trim();
  if (!trimmed) throw new Error('agy usage 未返回内容');
  let parsed = null;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    const start = trimmed.indexOf('{');
    const end = trimmed.lastIndexOf('}');
    if (start >= 0 && end > start) {
      parsed = JSON.parse(trimmed.slice(start, end + 1));
    }
  }
  if (!parsed || typeof parsed !== 'object') {
    throw new Error('agy usage 返回的不是合法 JSON');
  }
  if (parsed.status && String(parsed.status).toUpperCase() !== 'SUCCESS') {
    throw new Error(`agy usage 返回状态 ${parsed.status}`);
  }
  const rawGroups = Array.isArray(parsed.groups)
    ? parsed.groups
    : Array.isArray(parsed.quota_groups)
      ? parsed.quota_groups
      : Array.isArray(parsed.buckets)
        ? parsed.buckets
        : Array.isArray(parsed.data?.groups)
          ? parsed.data.groups
          : Array.isArray(parsed.command?.data?.groups)
            ? parsed.command.data.groups
            : Array.isArray(parsed.result?.groups)
              ? parsed.result.groups
              : [];

  const fetchedIso = new Date(now).toISOString();
  const { pools, windows } = buildGroupsToPools(rawGroups, fetchedIso, 'ag');

  if (!windows.length) {
    throw new Error('agy usage 未返回可识别的配额窗口');
  }

  const rawEmail =
    parsed.email ??
    parsed.command?.data?.email ??
    parsed.data?.email ??
    parsed.result?.email ??
    null;
  const email = typeof rawEmail === 'string' && rawEmail.trim() ? rawEmail.trim() : null;
  const rawPlan =
    parsed.plan ??
    parsed.tier ??
    parsed.command?.data?.plan ??
    parsed.data?.plan ??
    parsed.result?.plan ??
    null;
  const plan = typeof rawPlan === 'string' && rawPlan.trim() ? rawPlan.trim() : email || 'Antigravity';
  const planName = formatGooglePlanName(rawPlan, fallbackPlan);
  return {
    id: 'antigravity',
    name,
    kind: 'antigravity',
    status: 'ok',
    source: 'agy-cli',
    account: email,
    plan,
    planName,
    credits: null,
    windows,
    pools,
    fetchedAt: fetchedIso,
    notes: ['数据来自官方 agy usage CLI（实时）']
  };
}

/** 解析本地 quota-samples.json 为标准 provider 结构（保留最新活跃账号字段，并输出全量 accounts）。 */
export function parseQuotaSamples(samples, { now = Date.now(), name = 'Google Antigravity', fallbackPlan = null } = {}) {
  if (!Array.isArray(samples) || !samples.length) return null;

  const valid = samples
    .filter((row) => row && typeof row === 'object' && typeof row.key === 'string' && row.key.trim())
    .sort((a, b) => Number(a.ts || 0) - Number(b.ts || 0));
  if (!valid.length) return null;

  const latest = valid[valid.length - 1];
  const activeEmail = typeof latest.email === 'string' && latest.email.trim() ? latest.email.trim() : null;

  const groupedByEmail = new Map();
  for (const row of valid) {
    const email = typeof row.email === 'string' && row.email.trim() ? row.email.trim() : null;
    const key = email ? email.toLowerCase() : 'default';
    let bucket = groupedByEmail.get(key);
    if (!bucket) {
      bucket = { email, rows: [] };
      groupedByEmail.set(key, bucket);
    }
    bucket.rows.push(row);
  }

  const activeKey = activeEmail ? activeEmail.toLowerCase() : 'default';
  const accounts = [];
  let primaryBuilt = null;

  for (const [key, bucket] of groupedByEmail.entries()) {
    const built = buildPoolsFromSampleEntries(bucket.rows);
    if (!built.windows.length) continue;
    const isActive = key === activeKey;
    const fetchedMs = built.newestTs > 0 ? built.newestTs : now;
    const fetchedIso = new Date(fetchedMs).toISOString();
    const accountPlan = built.latestPlan || bucket.email || 'Antigravity';
    const accountPlanName = formatGooglePlanName(built.latestPlan, fallbackPlan);
    const entry = {
      id: accountIdFromEmail(bucket.email),
      email: bucket.email,
      name: bucket.email || 'Antigravity',
      active: isActive,
      source: 'local-samples',
      plan: accountPlan,
      planName: accountPlanName,
      status: 'ok',
      updatedAt: fetchedIso,
      fetchedAt: fetchedIso,
      pools: built.pools,
      windows: built.windows
    };
    accounts.push(entry);
    if (isActive) {
      primaryBuilt = { ...built, fetchedMs, fetchedIso, plan: accountPlan, planName: accountPlanName };
    }
  }

  if (!primaryBuilt) {
    // 若最新行本身无可用百分比，退回整体构建
    const fallbackRows = activeEmail
      ? valid.filter((row) => !row.email || String(row.email).trim() === activeEmail)
      : valid;
    const built = buildPoolsFromSampleEntries(fallbackRows);
    if (!built.windows.length) return null;
    const fetchedMs = built.newestTs > 0 ? built.newestTs : now;
    primaryBuilt = {
      ...built,
      fetchedMs,
      fetchedIso: new Date(fetchedMs).toISOString(),
      plan: built.latestPlan || activeEmail || 'Antigravity',
      planName: formatGooglePlanName(built.latestPlan, fallbackPlan)
    };
  }

  accounts.sort((a, b) => Number(b.active) - Number(a.active) || Date.parse(b.updatedAt || 0) - Date.parse(a.updatedAt || 0));

  const ageMs = Math.max(0, now - primaryBuilt.fetchedMs);
  const notes = ['数据来自本机 Antigravity 额度采样（只读）'];
  if (ageMs > STALE_SAMPLE_MS) {
    notes.push('采样已超过 24 小时，打开 Antigravity 客户端后会自动刷新');
  }

  return {
    id: 'antigravity',
    name,
    kind: 'antigravity',
    status: 'ok',
    source: 'local-samples',
    account: activeEmail,
    plan: primaryBuilt.plan,
    planName: primaryBuilt.planName,
    credits: null,
    windows: primaryBuilt.windows,
    pools: primaryBuilt.pools,
    accounts,
    fetchedAt: primaryBuilt.fetchedIso,
    notes
  };
}

/**
 * Build the platform-safe command for `agy usage --json`.
 * Node's execFile rejects .cmd/.bat directly on Windows (spawn EINVAL), so route
 * batch launchers through ComSpec with verbatim arguments.
 */
export function buildAgyUsageInvocation(binary, { platform = process.platform, comspec = process.env.ComSpec || 'cmd.exe' } = {}) {
  const bin = String(binary || '');
  if (platform === 'win32' && /\.(?:cmd|bat)$/i.test(bin)) {
    return {
      command: comspec || 'cmd.exe',
      args: ['/d', '/s', '/c', `""${bin}" usage --json"`],
      options: { windowsVerbatimArguments: true }
    };
  }
  return { command: bin, args: ['usage', '--json'], options: {} };
}

function mergeAntigravityAccounts({ primary = null, sampleAccounts = [], localAccounts = [], configuredAccounts = [], fallbackPlan = null }) {
  const byKey = new Map();
  const upsert = (entry, priority) => {
    const email = sanitizeSafeLabel(entry.email, 160);
    const id = sanitizeSafeLabel(entry.id, 120) || accountIdFromEmail(email);
    const key = email ? `email:${email.toLowerCase()}` : `id:${id.toLowerCase()}`;
    const existing = byKey.get(key);
    const planName = formatGooglePlanName(entry.planName || entry.plan, fallbackPlan);
    if (!existing) {
      byKey.set(key, {
        ...entry,
        id,
        email,
        name: sanitizeSafeLabel(entry.name, 80) || email || 'Antigravity',
        planName,
        priority
      });
      return;
    }
    const next = priority > existing.priority ? { ...existing, ...entry } : { ...entry, ...existing };
    next.id = existing.priority >= priority ? existing.id : id;
    next.email = existing.email || email;
    next.name =
      (entry.configuredName && entry.configuredName.trim()) ||
      (existing.configuredName && existing.configuredName.trim()) ||
      (existing.priority >= priority ? existing.name : entry.name) ||
      next.email ||
      'Antigravity';
    next.active = Boolean(existing.active || entry.active);
    next.planName = existing.planName || planName || null;
    next.priority = Math.max(existing.priority, priority);
    if (existing.configuredName || entry.configuredName) {
      next.configuredName = entry.configuredName || existing.configuredName;
    }
    if (!next.pools?.length && (existing.pools?.length || entry.pools?.length)) {
      const donor = existing.pools?.length ? existing : entry;
      next.pools = donor.pools;
      next.windows = donor.windows;
      next.status = donor.status;
      next.source = donor.source;
      next.updatedAt = donor.updatedAt;
      next.fetchedAt = donor.fetchedAt;
    }
    byKey.set(key, next);
  };

  if (primary) {
    const fallbackEmail = !primary.account
      ? sampleAccounts.find((s) => s.active && s.email)?.email ||
        (sampleAccounts.length === 1 ? sampleAccounts[0].email : null) ||
        localAccounts.find((l) => l.active && l.email)?.email ||
        (localAccounts.length === 1 ? localAccounts[0].email : null)
      : null;
    const primaryEmail = primary.account || fallbackEmail || null;
    const primaryEntry = {
      id: accountIdFromEmail(primaryEmail),
      email: primaryEmail,
      name: primaryEmail || primary.name || 'Antigravity',
      active: true,
      source: primary.source,
      plan: primary.plan,
      planName: formatGooglePlanName(primary.planName || primary.plan, fallbackPlan),
      status: primary.status || 'ok',
      updatedAt: primary.fetchedAt || null,
      fetchedAt: primary.fetchedAt || null,
      pools: Array.isArray(primary.pools) ? primary.pools : [],
      windows: Array.isArray(primary.windows) ? primary.windows : []
    };
    upsert(primaryEntry, 40);
  }
  for (const sa of sampleAccounts) {
    upsert(primary ? { ...sa, active: false } : sa, 30);
  }
  for (const la of localAccounts) {
    const hasPools = Boolean(la.lastQuota && la.lastQuota.pools?.length);
    upsert(
      {
        id: la.id,
        email: la.email,
        name: la.email || 'Antigravity',
        active: primary ? false : Boolean(la.active),
        source: 'local-accounts',
        plan: la.rawPlan || la.planName || null,
        planName: la.planName,
        status: hasPools ? 'ok' : 'unconfigured',
        updatedAt: la.updatedAt,
        fetchedAt: la.lastQuota?.updatedAt || la.updatedAt,
        pools: hasPools ? la.lastQuota.pools : [],
        windows: hasPools ? la.lastQuota.windows : [],
        notes: hasPools ? [] : ['尚未检测到该账号的本机采样']
      },
      hasPools ? 20 : 12
    );
  }
  for (const ca of Array.isArray(configuredAccounts) ? configuredAccounts : []) {
    if (!ca || typeof ca !== 'object') continue;
    const email = sanitizeSafeLabel(ca.email, 160);
    const id = sanitizeSafeLabel(ca.id, 120) || accountIdFromEmail(email);
    const cfgName = sanitizeSafeLabel(ca.name, 60);
    const cfgPlan = sanitizeSafeLabel(ca.plan, 60);
    upsert(
      {
        id,
        email,
        name: cfgName || email || 'Antigravity',
        configuredName: cfgName,
        active: false,
        source: 'configured',
        plan: cfgPlan,
        planName: formatGooglePlanName(cfgPlan, null),
        status: 'unconfigured',
        updatedAt: null,
        fetchedAt: null,
        pools: [],
        windows: [],
        notes: ['尚未检测到该账号的本机采样']
      },
      10
    );
  }

  const list = [...byKey.values()].map(({ priority, configuredName, ...rest }) => rest);
  if (list.length === 1) list[0].active = true;
  if (list.length > 1 && !list.some((item) => item.active)) list[0].active = true;
  list.sort((a, b) => Number(b.active) - Number(a.active) || Date.parse(b.updatedAt || 0) - Date.parse(a.updatedAt || 0));
  return list;
}

/** 读取 Google Antigravity 实时额度（优先 agy CLI，其次本机只读采样文件，并合并多账号）。 */
export async function fetchAntigravityUsage({
  home = os.homedir(),
  name = 'Google Antigravity',
  agyPath = null,
  samplesPath = null,
  accountsPath = null,
  configuredAccounts = [],
  fallbackPlan = null,
  execFileImpl = execFileAsync,
  now = Date.now(),
  env = process.env
} = {}) {
  const binary = resolveAgyBinary({ home, agyPath, env });
  let cliError = null;
  let cliResult = null;
  if (binary) {
    try {
      const invocation = buildAgyUsageInvocation(binary);
      const { stdout } = await execFileImpl(invocation.command, invocation.args, {
        encoding: 'utf8',
        timeout: 8000,
        windowsHide: true,
        maxBuffer: 2 * 1024 * 1024,
        ...invocation.options
      });
      cliResult = parseAgyUsageOutput(stdout, { now, name, fallbackPlan });
    } catch (err) {
      cliError = err && err.message ? String(err.message).slice(0, 120) : 'agy usage 调用失败';
    }
  }

  const file = samplesPath ? expandHome(samplesPath) : defaultSamplesPath(home);
  let samples = null;
  try {
    samples = JSON.parse(await fs.readFile(file, 'utf8'));
  } catch {
    samples = null;
  }
  const fromSamples = parseQuotaSamples(samples, { now, name, fallbackPlan });
  const localAccounts = await readAntigravityLocalAccounts({ home, accountsPath });
  const sampleAccounts = Array.isArray(fromSamples?.accounts) ? fromSamples.accounts : [];

  let primary = cliResult || fromSamples;
  if (!primary) {
    const localWithQuota = localAccounts.find((acc) => acc.lastQuota && acc.lastQuota.pools?.length);
    if (localWithQuota) {
      const fetchedIso = localWithQuota.lastQuota.updatedAt || localWithQuota.updatedAt || new Date(now).toISOString();
      primary = {
        id: 'antigravity',
        name,
        kind: 'antigravity',
        status: 'ok',
        source: 'local-accounts',
        account: localWithQuota.email,
        plan: localWithQuota.rawPlan || localWithQuota.planName || 'Antigravity',
        planName: formatGooglePlanName(localWithQuota.rawPlan || localWithQuota.planName, fallbackPlan),
        credits: null,
        windows: localWithQuota.lastQuota.windows,
        pools: localWithQuota.lastQuota.pools,
        fetchedAt: fetchedIso,
        notes: ['数据来自本机 Antigravity 账号缓存（只读）']
      };
    }
  }

  if (primary) {
    if (primary === fromSamples && cliError) {
      primary.notes = [...(primary.notes || []), '官方 agy CLI 本次不可用，已回退至本机最新采样'];
    }
    const mergedAccounts = mergeAntigravityAccounts({
      primary,
      sampleAccounts,
      localAccounts,
      configuredAccounts,
      fallbackPlan
    });
    primary.planName = formatGooglePlanName(primary.planName || primary.plan, fallbackPlan);
    primary.accounts = mergedAccounts;
    return primary;
  }

  if (cliError) {
    throw new Error('官方 agy usage 调用失败，且本机尚无 Antigravity 额度采样记录');
  }
  throw new UnconfiguredError(
    '尚未检测到 Antigravity 额度数据：请先打开 Google Antigravity（并启用本地额度采样）或安装官方 agy CLI'
  );
}

// ---------------------------------------------------------------- 本地只读 Token 用量（SQLite + 索引回退）

function parseProto(buf) {
  const out = new Map();
  if (!buf || !buf.length) return out;
  let i = 0;
  while (i < buf.length) {
    let tag = 0;
    let shift = 0;
    while (i < buf.length) {
      const b = buf[i++];
      tag |= (b & 0x7f) << shift;
      if (!(b & 0x80)) break;
      shift += 7;
    }
    const fn = tag >>> 3;
    const wt = tag & 7;
    if (fn <= 0 || fn > 10000) break;
    if (wt === 0) {
      let val = 0;
      let s = 0;
      while (i < buf.length) {
        const b = buf[i++];
        val += (b & 0x7f) * Math.pow(2, s);
        if (!(b & 0x80)) break;
        s += 7;
      }
      out.set(fn, val);
    } else if (wt === 2) {
      let len = 0;
      let s = 0;
      while (i < buf.length) {
        const b = buf[i++];
        len |= (b & 0x7f) << s;
        if (!(b & 0x80)) break;
        s += 7;
      }
      if (len < 0 || i + len > buf.length) break;
      out.set(fn, buf.subarray(i, i + len));
      i += len;
    } else if (wt === 1) {
      if (i + 8 > buf.length) break;
      out.set(fn, buf.subarray(i, i + 8));
      i += 8;
    } else if (wt === 5) {
      if (i + 4 > buf.length) break;
      out.set(fn, buf.subarray(i, i + 4));
      i += 4;
    } else {
      break;
    }
  }
  return out;
}

function extractMaxStepIdx(raw) {
  if (typeof raw === 'number') return raw >= 0 ? raw : -1;
  if (!raw || typeof raw.length !== 'number' || raw.length === 0) return -1;
  let i = 0;
  let maxVal = -1;
  while (i < raw.length) {
    let val = 0;
    let s = 0;
    while (i < raw.length) {
      const b = raw[i++];
      val += (b & 0x7f) * Math.pow(2, s);
      if (!(b & 0x80)) break;
      s += 7;
    }
    if (val > maxVal) maxVal = val;
  }
  return maxVal;
}

function extractStepStartMs(metaBuf) {
  if (!(metaBuf instanceof Uint8Array) || !metaBuf.length) return 0;
  const meta = parseProto(metaBuf);
  const tsBytes = meta.get(1);
  if (!(tsBytes instanceof Uint8Array)) return 0;
  const ts = parseProto(tsBytes);
  const sec = Number(ts.get(1) || 0);
  const nanos = Number(ts.get(2) || 0);
  return sec > 0 ? sec * 1000 + Math.floor(nanos / 1e6) : 0;
}

function decodeSafeUtf8(raw) {
  if (!(raw instanceof Uint8Array) || !raw.length) return '';
  try {
    return Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength)
      .toString('utf8')
      .replace(/[\u0000-\u001f\u007f]/g, '')
      .trim();
  } catch {
    return '';
  }
}

function parseGenUsage(buf) {
  if (!(buf instanceof Uint8Array) || !buf.length) return null;
  const top = parseProto(buf);
  const chatBytes = top.get(1);
  if (!(chatBytes instanceof Uint8Array)) return null;
  const chat = parseProto(chatBytes);
  const usageBytes = chat.get(4);
  if (!(usageBytes instanceof Uint8Array)) return null;
  const usage = parseProto(usageBytes);
  const input = Math.max(0, Number(usage.get(2) || 0));
  const output = Math.max(0, Number(usage.get(3) || 0));
  const cacheWrite = Math.max(0, Number(usage.get(4) || 0));
  const cached = Math.max(0, Number(usage.get(5) || 0));
  const total = input + cacheWrite + cached + output;
  if (!Number.isFinite(total) || total <= 0) return null;
  const clientModelLabel = decodeSafeUtf8(chat.get(21));
  const responseModelVer = decodeSafeUtf8(chat.get(19));
  const model = normalizeAntigravityModel(clientModelLabel, responseModelVer);
  const rawModel = responseModelVer || clientModelLabel || '';
  const pool = classifyAntigravityPool(model || clientModelLabel, responseModelVer);
  return {
    input,
    cached,
    cacheWrite,
    output,
    total,
    maxStepIdx: extractMaxStepIdx(top.get(2)),
    model,
    rawModel,
    responseModelVer,
    pool
  };
}

let cachedDatabaseSync = undefined;
async function loadDatabaseSync() {
  if (cachedDatabaseSync !== undefined) return cachedDatabaseSync;
  try {
    const mod = await import('node:sqlite');
    cachedDatabaseSync = typeof mod.DatabaseSync === 'function' ? mod.DatabaseSync : null;
  } catch {
    cachedDatabaseSync = null;
  }
  return cachedDatabaseSync;
}

function emptyPoolTotals() {
  return { requests: 0, input: 0, cached: 0, cacheWrite: 0, output: 0, total: 0 };
}

function emptyUsageResult() {
  return {
    tokens: { input: 0, cached: 0, cacheWrite: 0, output: 0, total: 0 },
    sessions: 0,
    requests: 0,
    daily: new Map(),
    models: [],
    byPool: {
      gemini: emptyPoolTotals(),
      'claude-gpt': emptyPoolTotals(),
      other: emptyPoolTotals()
    },
    source: 'none'
  };
}

function addIntoBucket(bucket, parsed) {
  bucket.requests += 1;
  bucket.input += parsed.input;
  bucket.cached += parsed.cached;
  bucket.cacheWrite += parsed.cacheWrite;
  bucket.output += parsed.output;
  bucket.total += parsed.total;
}

async function readAccountTimeline(home, timelinePath) {
  const file = timelinePath ? expandHome(timelinePath) : defaultTimelinePath(home);
  try {
    const raw = JSON.parse(await fs.readFile(file, 'utf8'));
    if (!Array.isArray(raw)) return [];
    return raw
      .filter((row) => row && typeof row.email === 'string' && row.email.trim() && Number.isFinite(Number(row.sinceMs)))
      .map((row) => ({ email: row.email.trim(), sinceMs: Number(row.sinceMs) }))
      .sort((a, b) => a.sinceMs - b.sinceMs);
  } catch {
    return [];
  }
}

function attributeEmailByTimeline(timeline, ms) {
  if (!timeline.length) return null;
  let picked = timeline[0].email;
  for (const entry of timeline) {
    if (entry.sinceMs <= ms) picked = entry.email;
    else break;
  }
  return picked;
}

/** 读取本机 Antigravity 会话库（只读 SQLite，失败时回退 sidecar 索引缓存），返回总用量、模型分布、池分布与按账号归因。 */
export async function collectAntigravityUsage({
  home = os.homedir(),
  conversationsDir = null,
  cliConversationsDir = null,
  sidecarIndexPath = null,
  timelinePath = null,
  DatabaseSyncImpl = undefined
} = {}) {
  const result = emptyUsageResult();
  const dir = conversationsDir ? expandHome(conversationsDir) : defaultConversationsDir(home);
  const cliDir = cliConversationsDir ? expandHome(cliConversationsDir)
    : conversationsDir ? null : path.join(home, '.gemini', 'antigravity-cli', 'conversations');
  const ledger = createRouteLedger();
  const [DatabaseSync, timeline] = await Promise.all([
    DatabaseSyncImpl !== undefined ? DatabaseSyncImpl : loadDatabaseSync(),
    readAccountTimeline(home, timelinePath)
  ]);

  const modelMap = new Map();
  const accountMap = new Map();
  const readDbIds = new Set();
  if (DatabaseSync) {
    const files = [];
    for (const folder of new Set([dir, cliDir].filter(Boolean))) {
      const names = await fs.readdir(folder).catch(() => []);
      for (const name of names) if (name.endsWith('.db')) files.push(path.join(folder, name));
    }
    const seen = new Set();
    for (const fullPath of files) {
      const conversation = path.basename(fullPath).toLowerCase();
      let stat = null;
      try {
        stat = await fs.stat(fullPath);
      } catch {
        continue;
      }
      let db = null;
      try {
        db = new DatabaseSync(fullPath, { readOnly: true, timeout: 200 });
        const tables = new Set(
          db
            .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('gen_metadata', 'steps')")
            .all()
            .map((row) => row.name)
        );
        if (!tables.has('gen_metadata')) continue;
        const rows = db.prepare('SELECT idx, data FROM gen_metadata ORDER BY idx ASC').all();
        if (!rows.length) continue;

        const stepTimes = new Map();
        let latestStepMs = 0;
        if (tables.has('steps')) {
          for (const sr of db.prepare('SELECT idx, metadata FROM steps').all()) {
            const ms = extractStepStartMs(sr.metadata);
            if (ms > 0) {
              stepTimes.set(sr.idx, ms);
              if (ms > latestStepMs) latestStepMs = ms;
            }
          }
        }
        const fallbackMs = latestStepMs || stat.mtimeMs || Date.now();
        let fileRequests = 0;
        for (const row of rows) {
          const parsed = parseGenUsage(row.data);
          if (!parsed) continue;
          // 纯 BYOM 会话也已被 SQLite 覆盖，禁止 sidecar 再按 Google 补一次。
          readDbIds.add(conversation);
          const id = conversation + ':' + row.idx;
          if (seen.has(id)) continue;
          seen.add(id);
          const ms = (parsed.maxStepIdx >= 0 && stepTimes.get(parsed.maxStepIdx)) || fallbackMs;
          const date = usageDay(ms);
          // 只信响应的实际路由，客户端显示名可能与原生 GPT 完全相同。
          if (ledger.record(parsed.responseModelVer, id, date, parsed)) continue;
          fileRequests += 1;
          result.tokens.input += parsed.input;
          result.tokens.cached += parsed.cached;
          result.tokens.cacheWrite += parsed.cacheWrite;
          result.tokens.output += parsed.output;
          result.tokens.total += parsed.total;
          result.daily.set(date, (result.daily.get(date) || 0) + parsed.total);

          const poolKey = parsed.pool && result.byPool[parsed.pool] ? parsed.pool : 'other';
          addIntoBucket(result.byPool[poolKey], parsed);

          if (parsed.model) {
            let modelEntry = modelMap.get(parsed.model);
            if (!modelEntry) {
              modelEntry = { model: parsed.model, pool: poolKey, ...emptyPoolTotals() };
              modelMap.set(parsed.model, modelEntry);
            }
            addIntoBucket(modelEntry, parsed);
          }

          if (timeline.length) {
            const email = attributeEmailByTimeline(timeline, ms);
            if (email) {
              const accKey = email.toLowerCase();
              let accEntry = accountMap.get(accKey);
              if (!accEntry) {
                accEntry = {
                  email,
                  requests: 0,
                  sessionsSet: new Set(),
                  tokens: { input: 0, cached: 0, cacheWrite: 0, output: 0, total: 0 },
                  modelMap: new Map()
                };
                accountMap.set(accKey, accEntry);
              }
              accEntry.requests += 1;
              accEntry.sessionsSet.add(fullPath);
              accEntry.tokens.input += parsed.input;
              accEntry.tokens.cached += parsed.cached;
              accEntry.tokens.cacheWrite += parsed.cacheWrite;
              accEntry.tokens.output += parsed.output;
              accEntry.tokens.total += parsed.total;
              if (parsed.model) {
                let am = accEntry.modelMap.get(parsed.model);
                if (!am) {
                  am = { model: parsed.model, pool: poolKey, ...emptyPoolTotals() };
                  accEntry.modelMap.set(parsed.model, am);
                }
                addIntoBucket(am, parsed);
              }
            }
          }
        }
        if (fileRequests > 0) {
          result.sessions += 1;
          result.requests += fileRequests;
          result.source = 'local-sqlite';
        }
      } catch {
        /* 单个库被占用或结构不匹配时跳过，下面索引缓存可兜底 */
      } finally {
        if (db) {
          try {
            db.close();
          } catch {
            /* ignore */
          }
        }
      }
    }
  }

  // 若某个会话库未能用 SQLite 读取（例如 Node < 22.13 或被独占锁），回退读 sidecar 缓存索引
  const indexFile = sidecarIndexPath ? expandHome(sidecarIndexPath) : defaultSidecarIndexPath(home);
  try {
    const index = JSON.parse(await fs.readFile(indexFile, 'utf8'));
    const entries = index && index.entries && typeof index.entries === 'object' ? index.entries : null;
    if (entries) {
      for (const [entryPath, entry] of Object.entries(entries)) {
        const conversation = path.basename(entryPath).toLowerCase();
        if (readDbIds.has(conversation)) continue;
        const calls = Array.isArray(entry?.c) ? entry.c : [];
        let entryReqs = 0;
        for (const call of calls) {
          if (!Array.isArray(call) || call.length < 7) continue;
          const tsSec = Number(call[1] || 0);
          const input = Math.max(0, Number(call[4] || 0));
          const cached = Math.max(0, Number(call[5] || 0));
          const output = Math.max(0, Number(call[6] || 0));
          const total = input + cached + output;
          if (!Number.isFinite(total) || total <= 0) continue;
          entryReqs += 1;
          result.tokens.input += input;
          result.tokens.cached += cached;
          result.tokens.output += output;
          result.tokens.total += total;
          result.byPool.other.requests += 1;
          result.byPool.other.input += input;
          result.byPool.other.cached += cached;
          result.byPool.other.output += output;
          result.byPool.other.total += total;
          if (tsSec > 0) {
            const ms = tsSec * 1000;
            const date = usageDay(ms);
            result.daily.set(date, (result.daily.get(date) || 0) + total);
            if (timeline.length) {
              const email = attributeEmailByTimeline(timeline, ms);
              if (email) {
                const accKey = email.toLowerCase();
                let accEntry = accountMap.get(accKey);
                if (!accEntry) {
                  accEntry = {
                    email,
                    requests: 0,
                    sessionsSet: new Set(),
                    tokens: { input: 0, cached: 0, cacheWrite: 0, output: 0, total: 0 },
                    modelMap: new Map()
                  };
                  accountMap.set(accKey, accEntry);
                }
                accEntry.requests += 1;
                accEntry.sessionsSet.add(entryPath);
                accEntry.tokens.input += input;
                accEntry.tokens.cached += cached;
                accEntry.tokens.output += output;
                accEntry.tokens.total += total;
              }
            }
          }
        }
        if (entryReqs > 0) {
          readDbIds.add(conversation);
          result.sessions += 1;
          result.requests += entryReqs;
          if (result.source === 'none') result.source = 'local-cache';
        }
      }
    }
  } catch {
    /* 索引不存在时忽略 */
  }

  result.byom = ledger.snapshot();
  result.models = [...modelMap.values()].sort((a, b) => b.total - a.total);
  if (timeline.length && accountMap.size) {
    result.byAccount = [...accountMap.values()]
      .map((acc) => ({
        email: acc.email,
        requests: acc.requests,
        sessions: acc.sessionsSet.size,
        tokens: acc.tokens,
        models: [...acc.modelMap.values()].sort((a, b) => b.total - a.total)
      }))
      .sort((a, b) => b.tokens.total - a.tokens.total);
  }

  return result;
}

/** 面向 /api/config 的脱敏状态探测（绝不返回绝对路径或凭据）。 */
export async function inspectAntigravitySources({
  home = os.homedir(),
  agyPath = null,
  samplesPath = null,
  accountsPath = null,
  conversationsDir = null
} = {}) {
  const hasAgyCli = Boolean(resolveAgyBinary({ home, agyPath }));
  let hasSamples = false;
  let sampleAccount = null;
  let sampleUpdatedAt = null;
  const discoveredByKey = new Map();
  const sampleFile = samplesPath ? expandHome(samplesPath) : defaultSamplesPath(home);
  try {
    const parsed = parseQuotaSamples(JSON.parse(await fs.readFile(sampleFile, 'utf8')));
    if (parsed) {
      hasSamples = true;
      sampleAccount = parsed.account || null;
      sampleUpdatedAt = parsed.fetchedAt || null;
      for (const acc of Array.isArray(parsed.accounts) ? parsed.accounts : []) {
        if (!acc.email) continue;
        const key = acc.email.toLowerCase();
        discoveredByKey.set(key, {
          email: acc.email,
          name: acc.name || acc.email,
          planName: acc.planName || null,
          source: 'local-samples',
          updatedAt: acc.updatedAt || null,
          active: Boolean(acc.active)
        });
      }
    }
  } catch {
    /* ignore */
  }
  const localAccounts = await readAntigravityLocalAccounts({ home, accountsPath });
  for (const la of localAccounts) {
    if (!la.email) continue;
    const key = la.email.toLowerCase();
    const existing = discoveredByKey.get(key);
    if (existing) {
      if (!existing.planName && la.planName) existing.planName = la.planName;
      if (la.active) existing.active = true;
    } else {
      discoveredByKey.set(key, {
        email: la.email,
        name: la.email,
        planName: la.planName || null,
        source: 'local-accounts',
        updatedAt: la.updatedAt || null,
        active: Boolean(la.active)
      });
    }
  }
  let conversationCount = 0;
  const convDir = conversationsDir ? expandHome(conversationsDir) : defaultConversationsDir(home);
  try {
    conversationCount = (await fs.readdir(convDir)).filter((name) => name.endsWith('.db')).length;
  } catch {
    conversationCount = 0;
  }
  const discoveredAccounts = [...discoveredByKey.values()].sort(
    (a, b) => Number(b.active) - Number(a.active) || Date.parse(b.updatedAt || 0) - Date.parse(a.updatedAt || 0)
  );
  return {
    hasAgyCli,
    hasSamples,
    sampleAccount,
    sampleUpdatedAt,
    conversationCount,
    discoveredAccounts
  };
}
