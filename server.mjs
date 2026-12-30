import http from 'node:http';
import net from 'node:net';
import { timingSafeEqual, randomBytes, createHash } from 'node:crypto';
import { promises as fs, readFileSync, openSync } from 'node:fs';
import { execFileSync, spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createStore, expandHome, ConfigWriteError } from './lib/config.mjs';
import { withFileLock } from './lib/file-lock.mjs';
import { createGoOfficialEstimateReader } from './lib/go-official-estimate.mjs';
import { goAccounting, reconcileGoDays, opencodeModelUsageForSubscriptions } from './lib/opencode-model-service.mjs';
import { readClawGo, addClawDays, addClawUsage } from './lib/claw-go.mjs';
import { readByomBindings, resolveCodexByomAccount, resolveOpencodeByomSubscription } from './lib/byom-bindings.mjs';
import { describeOpencodeGoKeyProblem, isOpencodeGoKey } from './lib/opencode-key.mjs';
import {
  parseWinInetProxy,
  pickProxyAddress,
  maskProxyUrl,
  normalizeBypassList,
  DEFAULT_PROXY_BYPASS,
  decideProxyPlan
} from './lib/proxy.mjs';
import {
  HttpError,
  UnconfiguredError,
  RELAY_TYPES,
  fetchCodexUsage,
  fetchDeepSeekBalance,
  fetchDeepSeekPlatform,
  fetchOpencodeGoUsage,
  fetchRelay,
  resolveOpencodeGoKey
} from './lib/adapters.mjs';
import {
  fetchAntigravityUsage,
  collectAntigravityUsage,
  inspectAntigravitySources
} from './lib/antigravity.mjs';
import {
  GEMINI_WEB_PLANS,
  GEMINI_WEB_BUCKETS,
  resolveGeminiWebPlan,
  resolveGeminiWebLimits,
  normalizeGeminiWebAccounts,
  resolveGeminiWebAccountId,
  readGeminiWebState,
  recordGeminiWebUsage,
  collectGeminiWebUsage,
  fetchGeminiWebQuota,
  ensureGeminiWebSyncToken,
  buildGeminiWebUserscript
} from './lib/gemini-web.mjs';
import { saveGeminiOfficial } from './lib/gemini-official.mjs';
import { fetchGeminiOfficialViaCdp } from './lib/gemini-cdp.mjs';
import {
  archivedCodexAccounts,
  codexAccountAllowsRefresh,
  inspectCodexAuthFile,
  liveCodexAccount,
  readCodexAccountId,
  scanCodexAuthFiles
} from './lib/codex.mjs';
import {
  normalizeHistory,
  mergeSeriesIntoHistory,
  historyRange,
  buildSeriesFromHistory,
  usageDay,
  parseImportData,
  IMPORT_CHANNELS,
  readHistory,
  readHistoryFile,
  deepseekSecondPath,
  writeHistory,
  writeHistoryFile,
  importDays,
  historyFilePath,
  withHistoryLock as withHistoryFileLock
} from './lib/daily-history.mjs';
import {
  collectUsage,
  collectDailyUsage,
  applyAntigravityDays,
  accountIdFromHistoryKey,
  buildCodexSummary,
  buildDailyCodexAccounts,
  decorateCodexProvider,
  disambiguateNames
} from './lib/usage.mjs';

/** 读 data/config.json 里的 proxy 设置（不给就用 auto）。 */
function readProxySetting() {
  const dataDir = process.env.QUOTA_BOARD_DATA
    ? path.resolve(process.env.QUOTA_BOARD_DATA)
    : path.resolve('data');
  try {
    const config = JSON.parse(readFileSync(path.join(dataDir, 'config.json'), 'utf8'));
    if (typeof config.proxy === 'string') return config.proxy;
  } catch {
    /* 首次启动还没有配置文件 */
  }
  return 'auto';
}

/** 环境变量优先，其次读 Windows 系统代理（HKCU Internet Settings：开关 + 地址）。 */
function readWinInetProxy() {
  const fromEnv =
    process.env.HTTPS_PROXY ||
    process.env.https_proxy ||
    process.env.HTTP_PROXY ||
    process.env.http_proxy ||
    process.env.ALL_PROXY ||
    process.env.all_proxy;
  const envRaw = { enable: null, server: fromEnv || null };
  if (process.platform !== 'win32') return envRaw;
  try {
    const out = execFileSync(
      'reg',
      ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'],
      { encoding: 'utf8', timeout: 4000 }
    );
    const parsed = parseWinInetProxy(out);
    return { enable: parsed.enable, server: fromEnv || parsed.server };
  } catch {
    return envRaw;
  }
}

/** 读 config 里的代理旁路列表（走代理但需要直连的域名后缀）。 */
function readProxyBypass() {
  const dataDir = process.env.QUOTA_BOARD_DATA
    ? path.resolve(process.env.QUOTA_BOARD_DATA)
    : path.resolve('data');
  try {
    const config = JSON.parse(readFileSync(path.join(dataDir, 'config.json'), 'utf8'));
    if (config && config.proxyBypass !== undefined) return normalizeBypassList(config.proxyBypass);
  } catch {
    /* 首次启动还没有配置文件 */
  }
  return DEFAULT_PROXY_BYPASS;
}

/** 判断代理端口是否能连上（代理软件是否在跑），不看系统代理开关。 */
function tcpReachable(proxyUrl, timeoutMs = 600) {
  const masked = maskProxyUrl(proxyUrl);
  const idx = masked.lastIndexOf(':');
  if (idx <= 0) return Promise.resolve(false);
  const host = masked.slice(0, idx).replace(/^\[|\]$/g, '');
  const port = Number(masked.slice(idx + 1));
  if (!Number.isFinite(port) || port <= 0) return Promise.resolve(false);
  return new Promise((resolve) => {
    const socket = net.connect({ host, port, timeout: timeoutMs });
    const done = (ok) => {
      socket.destroy();
      resolve(ok);
    };
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
  });
}

/** 直连是否可达（系统代理关闭但代理软件在跑时，用来判断要不要绕道代理）。 */
async function directReachable(url, timeoutMs = 2500) {
  try {
    const res = await fetch(url, {
      method: 'GET',
      redirect: 'manual',
      headers: { 'User-Agent': 'quota-board/1.0' },
      signal: AbortSignal.timeout(timeoutMs)
    });
    res.body?.cancel?.().catch(() => {});
    return true;
  } catch {
    return false;
  }
}

/**
 * 决定是否用代理，以及哪些域名要直连。
 *
 * Windows 系统代理由「开关」和「地址」两部分组成。用户关掉开关后代理软件往往仍在监听端口，
 * 此时 opencode.ai 经代理会被重置（ECONNRESET / 超时），而 chatgpt.com 又必须走代理才能连上。
 * 因此：开关关闭时不盲从地址，先探直连；再用 NO_PROXY 把直连更稳的域名排除在代理之外。
 * 返回 { proxy, noProxy } 或 null（直连）。
 */
async function decideProxy(setting, { probeDirect = directReachable, probePort = tcpReachable } = {}) {
  const winInet = readWinInetProxy();
  // 用 pickProxyAddress 而不是 resolveWinInetProxy：即使系统代理开关是关的，
  // 也要探到「代理端口在不在跑」，才能判断 chatgpt 直连不通时能否借道代理。
  const candidate = pickProxyAddress(winInet.server);
  const plan = decideProxyPlan({
    setting,
    winInet,
    bypass: readProxyBypass(),
    // 只有需要判断「代理端口是否在跑」时才真的去连（显式地址/开关打开时不必探测）
    proxyPortReachable: candidate && winInet.enable !== 1 ? await probePort(candidate) : Boolean(candidate),
    directReachableOk: candidate && winInet.enable !== 1 ? await probeDirect('https://chatgpt.com/') : false
  });
  if (plan.action === 'direct') return null;
  return { proxy: plan.proxy, noProxy: plan.noProxy };
}

/** 启动参数里的端口（--port / PORT），用于等待重启出来的子进程就绪。 */
function proxyTargetPort() {
  const idx = process.argv.indexOf('--port');
  if (idx > -1 && process.argv[idx + 1]) {
    const port = Number(process.argv[idx + 1]);
    if (Number.isFinite(port) && port > 0) return port;
  }
  const envPort = Number(process.env.PORT);
  return Number.isFinite(envPort) && envPort > 0 ? envPort : 8799;
}

/** 轮询等待端口可访问，用来确认重启出来的子进程已经就绪。 */
async function waitForPort(port, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const ok = await new Promise((resolve) => {
      const req = http.get({ host: '127.0.0.1', port, path: '/api/version', timeout: 1000 }, (res) => {
        res.resume();
        resolve(true);
      });
      req.on('error', () => resolve(false));
      req.on('timeout', () => {
        req.destroy();
        resolve(false);
      });
    });
    if (ok) return true;
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  return false;
}

/**
 * Node 的 fetch 只在启动时读 HTTP(S)_PROXY（NODE_USE_ENV_PROXY=1 / --use-env-proxy），进程内设置无效。
 * 检测到系统代理时，在监听端口之前用同样的参数重启自身，由子进程接管端口：
 * 无论从 start.cmd、桌面快捷方式还是直接 node server.mjs 启动，都能自动带上代理。
 * 返回 true 表示子进程已就绪（父进程直接退出），false 表示照常启动。
 */
async function ensureProxy() {
  if (process.env.NODE_USE_ENV_PROXY === '1' || process.execArgv.includes('--use-env-proxy')) return false;
  const setting = readProxySetting();
  if (setting === '') return false;
  const decision = await decideProxy(setting);
  if (!decision) return false;
  const proxy = decision.proxy;
  const noProxy = decision.noProxy;
  if (!proxy) return false;
  if (process.env.QUOTA_BOARD_PROXY_REEXEC === '1') {
    // 已经重启过一次仍未生效：不再循环，只提示。
    console.warn('[quota-board] 已带代理变量重启，但 Node 未能启用 fetch 代理（Node 版本过旧？）');
    return false;
  }
  let logFd = 'ignore';
  try {
    logFd = openSync(path.join(process.cwd(), 'server.log'), 'a');
  } catch {
    logFd = 'ignore';
  }
  let child;
  let spawnError = null;
  let childExited = false;
  try {
    child = spawn(process.execPath, process.argv.slice(1), {
      cwd: process.cwd(),
      detached: true,
      windowsHide: true,
      stdio: ['ignore', logFd, logFd],
      env: {
        ...process.env,
        NODE_USE_ENV_PROXY: '1',
        HTTP_PROXY: process.env.HTTP_PROXY || proxy,
        HTTPS_PROXY: process.env.HTTPS_PROXY || proxy,
        NO_PROXY: process.env.NO_PROXY || noProxy,
        QUOTA_BOARD_PROXY_REEXEC: '1'
      }
    });
    child.on('error', (err) => {
      spawnError = err;
    });
    child.on('exit', () => {
      childExited = true;
    });
    child.unref();
  } catch {
    console.warn('[quota-board] 代理自启动失败，请检查启动权限和代理设置。');
    return false;
  }
  console.log('[quota-board] 已配置代理，正在重启接管端口…');
  const ready = await waitForPort(proxyTargetPort(), 8000);
  if (ready && !spawnError) return true;
  try {
    if (child && !childExited) child.kill();
  } catch {
    /* ignore */
  }
  console.warn(
    '[quota-board] 代理子进程没有就绪（' +
      (spawnError ? '无法启动' : childExited ? '子进程退出' : '端口超时') +
      '），本次按无代理启动'
  );
  return false;
}

const ROOT_DIR = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(ROOT_DIR, 'public');
const MAX_BODY_BYTES = 64 * 1024;
const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const JSON_CONTENT_TYPE_RE = /^application\/json(?:\s*;|$)/i;

/**
 * 写请求来源校验（P1-04 CSRF）：
 * - POST/PUT/PATCH 必须 Content-Type: application/json（否则 415），杜绝 text/plain 简单请求；
 * - DELETE 无 body 时（前端/脚本只带方法）不强制 Content-Type，有 body 时必须 JSON；
 * - 带 Origin 的请求必须与 Host 同源（否则 403）；Sec-Fetch-Site: cross-site 一律 403；
 * - 无 Origin 的本地脚本请求放行（但上面已要求必须是 JSON）。
 */
export function assertWriteRequestSafe(req, hostHeader, writeToken = '') {
  const method = String(req.method || 'GET').toUpperCase();
  if (!WRITE_METHODS.has(method)) return;
  // P2：可选写令牌（env QUOTA_BOARD_WRITE_TOKEN）。设置为非空时，写请求必须带匹配的 X-Auth-Token。
  const expected = typeof writeToken === 'string' ? writeToken.trim() : '';
  if (expected) {
    const provided = String(req.headers['x-auth-token'] || '').trim();
    if (provided !== expected) {
      throw new HttpError(401, '写请求需要有效的 X-Auth-Token（服务端已启用写令牌）');
    }
  }
  const contentType = String(req.headers['content-type'] || '').trim();
  const hasBody =
    Number(req.headers['content-length'] || 0) > 0 || Boolean(req.headers['transfer-encoding']);
  if (method !== 'DELETE' || hasBody) {
    if (!JSON_CONTENT_TYPE_RE.test(contentType)) {
      throw new HttpError(415, '写请求必须使用 Content-Type: application/json');
    }
  }
  assertSameOriginRequest(req, hostHeader);
}

function assertSameOriginRequest(req, hostHeader) {
  const origin = req.headers.origin;
  if (origin !== undefined) {
    const host = String(hostHeader || '').trim().toLowerCase();
    let requestOrigin;
    let expectedOrigin;
    try {
      requestOrigin = new URL(String(origin).trim()).origin;
      if (host) expectedOrigin = new URL(`http://${host}`).origin;
    } catch {}
    if (!expectedOrigin || requestOrigin !== expectedOrigin) {
      throw new HttpError(403, '请求来源与本机面板不同源');
    }
  }
  const site = String(req.headers['sec-fetch-site'] || '').trim().toLowerCase();
  if (site === 'cross-site') {
    throw new HttpError(403, '请求来自跨站上下文');
  }
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon'
};

const PUBLIC_ASSETS = new Set([
  'index.html', 'app.js', 'style.css', 'icon.ico', 'theme-boot.js',
  'widget.html', 'widget.js', 'widget.css', 'go-model-limits.json', 'go-quota-estimate.js', 'gemini-quota.js',
  'vendor/echarts.min.js', 'vendor/lucide.min.js', 'vendor/README.md',
  'vendor/licenses/echarts-LICENSE.txt', 'vendor/licenses/echarts-NOTICE.txt', 'vendor/licenses/lucide-LICENSE.txt'
]);

const caches = new WeakMap();
const usageCaches = new WeakMap();
const dailyCaches = new WeakMap();
const quotaRefreshes = new WeakMap();

/**
 * P2：/api 已知路由的「路径 → 允许方法」表。
 * 用途：已知路由 + 错误方法 → 405 + Allow；OPTIONS 预检 → 204 + Allow（不再 404）。
 */
const API_ROUTES = [
  { test: (p) => p === '/api/version' || p === '/api/health' || p === '/api/config', methods: ['GET'] },
  { test: (p) => p === '/api/theme', methods: ['GET', 'PUT'] },
  { test: (p) => p === '/api/codex/scan', methods: ['GET'] },
  { test: (p) => p === '/api/codex/accounts', methods: ['POST'] },
  { test: (p) => p.startsWith('/api/codex/accounts/'), methods: ['PUT', 'DELETE'] },
  { test: (p) => p === '/api/codex/live', methods: ['PUT'] },
  { test: (p) => p.startsWith('/api/codex/history/'), methods: ['DELETE'] },
  { test: (p) => p === '/api/quota' || p === '/api/usage' || p === '/api/daily', methods: ['GET'] },
  { test: (p) => p === '/api/settings', methods: ['POST'] },
  { test: (p) => p === '/api/daily/import', methods: ['POST'] },
  { test: (p) => p === '/api/relays', methods: ['POST'] },
  { test: (p) => p.startsWith('/api/relays/') && p.endsWith('/token'), methods: ['PUT'] },
  { test: (p) => p.startsWith('/api/relays/'), methods: ['DELETE'] },
  { test: (p) => p === '/api/opencode-go-key', methods: ['PUT', 'DELETE'] },
  { test: (p) => p === '/api/opencode-go/model-usage', methods: ['GET'] },
  { test: (p) => p === '/api/opencode-go/subscriptions', methods: ['POST'] },
  { test: (p) => /^\/api\/opencode-go\/subscriptions\/[^/]+$/.test(p), methods: ['PUT', 'DELETE'] },
  { test: (p) => p === '/api/deepseek-key' || p === '/api/deepseek-platform-token', methods: ['PUT', 'DELETE'] },
  { test: (p) => /^\/api\/deepseek-platform-token\/(primary|secondary)$/.test(p), methods: ['PUT', 'DELETE'] },
  { test: (p) => p === '/api/antigravity', methods: ['PUT'] },
  { test: (p) => p === '/api/antigravity/accounts', methods: ['GET', 'POST'] },
  { test: (p) => /^\/api\/antigravity\/accounts\/[^/]+$/.test(p), methods: ['PUT', 'DELETE'] },
  { test: (p) => p === '/api/gemini-web', methods: ['PUT'] },
  { test: (p) => p === '/api/gemini-web/accounts', methods: ['GET', 'POST'] },
  { test: (p) => /^\/api\/gemini-web\/accounts\/[^/]+$/.test(p), methods: ['PUT', 'DELETE'] },
  { test: (p) => p === '/api/gemini-web/sync', methods: ['POST'] },
  { test: (p) => p === '/api/gemini-web/sync-cdp', methods: ['POST'] },
  { test: (p) => p === '/api/gemini-web/userscript.user.js', methods: ['GET'] },
  { test: (p) => isCodexDeviceLoginPath(p), methods: ['GET', 'POST', 'DELETE'] }
];

function allowedMethodsFor(pathname) {
  for (const route of API_ROUTES) if (route.test(pathname)) return route.methods;
  return [];
}

/** P2：绝对路径脱敏（home → ~/...；非 home 的绝对路径只留末级，避免泄露本机目录结构）。 */
function redactPath(value) {
  if (typeof value !== 'string' || !value) return value;
  const home = os.homedir();
  const norm = value.replace(/\\/g, '/');
  const homeNorm = home.replace(/\\/g, '/');
  const lower = norm.toLowerCase();
  const homeLower = homeNorm.toLowerCase();
  if (lower === homeLower) return '~';
  if (lower.startsWith(homeLower + '/')) return '~' + norm.slice(homeNorm.length);
  if (path.isAbsolute(value)) return path.basename(value);
  return norm;
}

function codexAccountsForUsage(config) {
  if (config.providers.codex.enabled === false) return [];
  const live = liveCodexAccount(config);
  const livePath = live ? live.authPath : null;
  const entries = [];
  if (live) {
    entries.push({ name: live.name, authPath: live.authPath, id: live.id, live: true, allowRefresh: false });
  }
  for (const account of archivedCodexAccounts(config)) {
    const isLive = livePath ? sameAuthPath(account.authPath, livePath) : false;
    entries.push({
      name: account.name,
      authPath: account.authPath,
      id: account.id,
      live: false,
      allowRefresh: !isLive && codexAccountAllowsRefresh(account)
    });
  }
  return entries;
}

const DEEPSEEK_ACCOUNTS = [
  { id: 'primary', name: '原账户', ref: 'DEEPSEEK_PLATFORM_TOKEN', providerId: 'deepseek-platform', channel: 'deepseek' },
  { id: 'secondary', name: '账户 2', ref: 'DEEPSEEK_PLATFORM_TOKEN_2', providerId: 'deepseek-platform-2', channel: 'deepseekSecond' }
];
const deepseekReads = new WeakMap();
const deepseekSettings = new WeakMap();

async function loadDeepseekSettings(store) {
  let saved;
  try {
    saved = JSON.parse(await fs.readFile(path.join(store.dataDir, 'deepseek-accounts.json'), 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') console.warn('[quota-board] 无法读取 DeepSeek 账户名称，使用默认名称。');
    return;
  }
  deepseekSettings.set(store, DEEPSEEK_ACCOUNTS.map(slot => {
    const { name, userHash } = saved?.[slot.id] || {};
    return { ...slot, name: typeof name === 'string' && name.trim() ? name.trim().slice(0, 40) : slot.name,
      userHash: typeof userHash === 'string' && /^[a-f0-9]{64}$/.test(userHash) ? userHash : null };
  }));
}

function deepseekSlots(store) {
  return deepseekSettings.get(store) || DEEPSEEK_ACCOUNTS;
}

async function queryDeepseekAccounts(store, candidate = null) {
  const slots = deepseekSlots(store);
  const tokens = await Promise.all(slots.map(({ id, ref }) =>
    id === candidate?.id ? candidate.token : store.getSecret(ref)));
  const sameLogin = Boolean(tokens[0] && tokens[0] === tokens[1]);
  const identities = [];
  const accounts = await Promise.all(slots.map(async ({ id, name, userHash }, index) => {
    const token = tokens[index];
    if (!token) return { id, name, status: 'unconfigured' };
    if (index === 1 && sameLogin) return { id, name, status: 'duplicate' };
    try {
      const provider = await fetchDeepSeekPlatform({ token, onAccountId: (value) => { identities[index] = value; } });
      const identity = identities[index];
      // 仅当平台也提供与导出表相同格式的用户 UUID 时核对归属，绝不以 API Key 作为账户标识。
      if (identity && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(identity)) {
        identities[index] = identity.toLowerCase();
        const hash = createHash('sha256').update(identities[index]).digest('hex');
        if ((userHash && userHash !== hash) || slots[1 - index].userHash === hash) {
          return { id, name, status: 'mismatch', error: '登录账户与账单归属不符，已暂停同步。' };
        }
      }
      return { id, name, status: 'ok', provider };
    } catch (error) {
      return { id, name, status: 'error', error: error instanceof HttpError ? error.message : '查询 DeepSeek 平台失败' };
    }
  }));
  if (accounts[0].provider && accounts[1].provider && identities[0] && identities[0] === identities[1]) {
    accounts[1] = { id: 'secondary', name: accounts[1].name, status: 'duplicate' };
  }
  const active = accounts.filter(({ status }) => status !== 'unconfigured');
  if (!active.length) return null;
  const sum = (key) => active.every(({ provider }) => Number.isFinite(provider?.[key]))
    ? Number(active.reduce((n, { provider }) => n + provider[key], 0).toFixed(10)) : null;
  const [rows, secondRows] = accounts.map(({ provider }, index) => {
    const { tokensField, costField, requestsField } = IMPORT_CHANNELS[DEEPSEEK_ACCOUNTS[index].channel];
    return (provider?.daily || []).map(({ date, tokens, costCny, requests }) => ({
      date, [tokensField]: tokens, [costField]: costCny, ...(requestsField ? { [requestsField]: requests } : {})
    }));
  });
  return { accounts, rows, secondRows, spentCny: sum('spentCny'), requests30d: sum('requests30d') };
}

// 总览和每日统计同时刷新时只向平台查询一轮。失效的登录态不会阻止另一账户入档。
async function getDeepseekPlatformData(store, config) {
  if (config.providers.deepseekPlatform?.enabled === false) return null;
  let pending = deepseekReads.get(store);
  if (!pending) {
    pending = queryDeepseekAccounts(store).finally(() => {
      if (deepseekReads.get(store) === pending) deepseekReads.delete(store);
    });
    deepseekReads.set(store, pending);
  }
  return pending;
}

// 所有写入沿用主归档的串行队列。第二份文件只存本账户的按日汇总，两份在内存中按日合并。
async function syncSecondDeepseek(store, platform) {
  const file = deepseekSecondPath(store.dataDir);
  const rows = platform?.secondRows || [];
  const update = async () => {
    const { history, warning: issue } = await readHistoryFile(file);
    const warning = issue ? { code: issue.code, message: '账户 2 的历史存档异常，请检查本机备份。' } : null;
    const active = Boolean(platform && platform.accounts[1].status !== 'unconfigured');
    if (!active && !warning && !Object.keys(history.days).length) return null;
    if (rows.length) {
      const next = { ...history, days: { ...history.days } };
      const change = mergeSeriesIntoHistory(next, rows);
      if (change.addedDays || change.updatedDays) {
        try {
          await writeHistoryFile(file, next);
          invalidateDailyCache(store);
          invalidateUsageCache(store);
          return { history: next, warning };
        } catch {
          return { history, warning: { code: 'history-write-failed', message: '账户 2 用量未能写入存档，仍显示已保存的累计。' } };
        }
      }
    }
    return { history, warning };
  };
  try {
    return await (rows.length ? withFileLock(file, update) : update());
  } catch {
    // 文件不可读或锁冲突时不能把账户 2 的用量视为零，也不能回退到混合日志。
    return { history: { days: {} }, warning: { code: 'secondary-unavailable', message: '账户 2 存档暂时不可用，当前合计可能不完整，请刷新重试。' } };
  }
}

function includeSecondDeepseek(history, second) {
  if (!second) return history;
  const view = { ...history, days: { ...history.days } };
  for (const { date, deepseekSecondTokens, deepseekSecondCostCny, deepseekSecondRequests } of Object.values(second.history.days)) {
    view.days[date] = { ...view.days[date], date, deepseekSecondTokens, deepseekSecondCostCny, deepseekSecondRequests };
  }
  return view;
}

/**
 * 每日用量：采集 → 并入长期存档（data/daily-history.json）→ 一律从存档重建序列。
 * 这样即使数据源只保留最近 30 天（DeepSeek 官方），更早的历史也不会消失。
 */
const DAILY_REPORT_TTL_MS = 120 * 1000;
const MAX_DAILY_COLLECT_DAYS = 3650;

/** 单次每日采集 + 存档合并；由 getDailyReport 的 single-flight 保证同一缓存同时只跑一份。 */
async function rebuildDailyReport(store, cache, now, config, claw) {
  let writeFailed = false;
  let dailyWarning = null;
  const platform = await getDeepseekPlatformData(store, config);
  const codexDailySnapshots = await readCodexDailySnapshots(store);
  const collected = await collectDailyUsage({
    forArchive: true,
    skipSessions: claw?.skipSessions,
    codexAccounts: codexAccountsForUsage(config),
    days: MAX_DAILY_COLLECT_DAYS,
    now,
    opencodeProviders: ((config.providers.opencodeGo && config.providers.opencodeGo.subscriptions) || [])
      .map((sub) => sub.provider)
      .filter(Boolean),
    deepseekDaily: platform?.accounts[0].provider?.daily ?? null,
    antigravityEnabled: (config.providers.antigravity || {}).enabled === true,
    geminiWebEnabled: (config.providers.geminiWeb || {}).enabled === true,
    dataDir: store.dataDir,
    codexDailySnapshots
  });
  if (collected.codexDailySnapshots) {
    await writeCodexDailySnapshots(store, collected.codexDailySnapshots);
  }
  // P1-03：与手工导入共用同一把历史写锁（F4 withHistoryLock，按文件路径），读-改-写串行。
  // P1-06：读存档改用 F4 的 readHistory —— 损坏时先备份 .corrupt-<ts>.json 再重建，接口不 500。
  const history = await lockDailyHistory(store, async () => {
    const loaded = await readHistory(store);
    const second = await syncSecondDeepseek(store, platform);
    dailyWarning = loaded.warning || second?.warning || null;
    if (second?.warning) writeFailed = true;
    // 本机会话没有平台账户标识。双账户模式下只合并分账明细，避免把混合估算再次记到原账户。
    let rows = collected.series;
    if (second) {
      for (const day of rows) {
        delete day.deepseekTokens;
        delete day.deepseekCostCny;
      }
      collected.deepseekSource = 'accounts';
    }
    // 保留平台逐日原始精度和请求数，只有展示层按币种取舍小数。
    if (platform?.rows.length) rows = rows.concat(platform.rows);
    const merged = mergeSeriesIntoHistory(loaded.history, rows);
    try {
      // P1-06：原子写（tmp + rename），失败抛 HISTORY_WRITE_FAILED；归档轮失败只降级为 warning。
      await writeHistory(store, loaded.history);
      if (merged.addedDays || merged.updatedDays) invalidateUsageCache(store);
    } catch {
      writeFailed = true;
      console.error('[quota-board] 后台历史存档写入失败');
      if (!dailyWarning) {
        dailyWarning = {
          code: 'history-write-failed',
          message: '历史存档写入失败（磁盘或权限问题），本次仅内存生效'
        };
      }
    }
    return includeSecondDeepseek(loaded.history, second);
  });
  // C3：/api/daily 根 codexAccounts 需要 {id,name,planName}，供热力图 tooltip 把 codexByAccount 还原成账号名。
  // 计划名只能从 codex-history.json 的历史快照里拿（官方 profiles/me 不返回 plan_type）。
  const codexHistoryForDaily = await readCodexHistory(store);
  const codexMeta = {
    accounts: (collected.codexAccounts || []).length,
    accountList: buildDailyCodexAccounts({
      accounts: collected.codexAccounts || [],
      history: codexHistoryForDaily,
      // G8：把日存档也传进去，孤儿账号（有 codexByAccount 但不在账号列表）也要出现在 codexAccounts。
      days: history.days
    }),
    stale: collected.codexStale || [],
    deepseekSource: collected.deepseekSource || 'local'
  };
  cache.history = history;
  cache.antigravityRoutes = collected.antigravityRoutes;
  cache.goProjections = new Map(collected.series.filter(day => day.opencodeTokens || day.opencodeOtherTokens)
    .map(day => [day.date, day]));
  cache.codexMeta = codexMeta;
  cache.dailyWarning = dailyWarning;
  cache.expiresAt = writeFailed ? 0 : Date.now() + DAILY_REPORT_TTL_MS;
}

async function getDailyReport(store, force = false, days = 371) {
  const now = Date.now();
  const config = await store.load();
  const claw = await readClawGo(store.dataDir, config.providers.opencodeGo?.subscriptions, { force });
  const accounting = goAccounting(claw, force);
  let cache = dailyCaches.get(store);
  if (!cache) {
    cache = { expiresAt: 0, history: null, pending: null };
    dailyCaches.set(store, cache);
  }

  let history = cache.history;
  let codexMeta = cache.codexMeta || { accounts: 0, stale: [] };
  let dailyWarning = cache.dailyWarning || null;
  if (force || !history || Date.now() >= cache.expiresAt) {
    // single-flight：并发 /api/daily（或归档与请求同时到达）共用同一轮全量采集 + 写盘。
    if (!cache.pending) {
      const pending = rebuildDailyReport(store, cache, now, config, claw);
      cache.pending = pending;
      // 独立清理链：等待者仍拿到原始 pending 的结果/异常，这里只负责复位标记。
      pending
        .finally(() => {
          if (cache.pending === pending) cache.pending = null;
        })
        .catch(() => {});
    }
    await cache.pending;
    history = cache.history;
    codexMeta = cache.codexMeta || codexMeta;
    dailyWarning = cache.dailyWarning || null;
  }

  const series = buildSeriesFromHistory(history, days, undefined, now);
  reconcileGoDays(series, cache.goProjections, await accounting, config.providers.opencodeGo.subscriptions);
  addClawDays(series, claw);
  const byomBindings = await readByomBindings(store.dataDir);
  const codexAccountList = Array.isArray(codexMeta.accountList) ? codexMeta.accountList : [];
  const boundCodex = resolveCodexByomAccount(byomBindings, codexAccountList.filter((account) => !account?.orphan));
  const boundGo = resolveOpencodeByomSubscription(byomBindings, config.providers.opencodeGo?.subscriptions || []);
  applyAntigravityDays(series, cache.antigravityRoutes, {
    codexAccountId: boundCodex?.id || null,
    opencodeProvider: boundGo?.provider || null
  });
  const totals = series.reduce(
    (acc, entry) => {
      acc.codexTokens += entry.codexTokens;
      acc.deepseekTokens += entry.deepseekTokens;
      acc.deepseekCostCny += entry.deepseekCostCny;
      acc.opencodeTokens += entry.opencodeTokens;
      acc.opencodeCostCny += entry.opencodeCostCny;
      acc.opencodeOtherTokens += entry.opencodeOtherTokens;
      acc.opencodeOtherCostCny += entry.opencodeOtherCostCny;
      acc.antigravityTokens += entry.antigravityTokens || 0;
      acc.geminiWebTokens += entry.geminiWebTokens || 0;
      return acc;
    },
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
    days: series.length,
    series,
    totals,
    deepseekSource: codexMeta.deepseekSource || 'local',
    deepseekAccounts: deepseekSlots(store).map(({ id, name }) => ({ id, name })),
    history: historyRange(history),
    // 契约：codexAccounts = [{id,name,planName}]（tooltip 分账号）；数量另给 codexAccountCount，避免调用方拿数组当数字。
    codexAccounts: codexAccountList,
    codexAccountCount: codexAccountList.length,
    codexStale: codexMeta.stale,
    // P1-06：存档损坏/归一化/写失败的可读告警（null 表示正常）。
    warning: publicHistoryWarning(dailyWarning),
    cached: false
  };
}

function publicHistoryWarning(warning) {
  if (!warning) return null;
  return { code: warning.code, message: warning.message };
}
// 仅缓存本轮真实返回的官方累计。按日归档的合计不写入累计快照，也不延长旧快照的时间。
async function readCodexLifetime(store) {
  try {
    const raw = await fs.readFile(path.join(store.dataDir, 'codex-lifetime.json'), 'utf8');
    const cache = JSON.parse(raw);
    return cache && typeof cache === 'object' && !Array.isArray(cache) ? cache : null;
  } catch (error) {
    // 文件还没有创建可以新建。读取失败或 JSON 损坏时保留原件，避免以单个在线账号覆盖。
    return error.code === 'ENOENT' ? {} : null;
  }
}

async function saveCodexLifetime(store, cache, data) {
  const codex = data.channels.find((channel) => channel.id === 'codex');
  const fresh = codex.accounts.filter((entry) => entry.id && !entry.cached);
  if (!fresh.length) return;
  if (!cache) {
    codex.warning = '累计快照读取失败，已保留原文件。';
    return;
  }
  const updatedAt = new Date().toISOString();
  for (const entry of fresh) {
    cache[entry.id] = {
      name: entry.name, displayName: entry.displayName,
      lifetime: entry.lifetimeTokens, peak: entry.peakDailyTokens, updatedAt
    };
  }
  try {
    await writeHistoryFile(path.join(store.dataDir, 'codex-lifetime.json'), cache);
  } catch {
    codex.warning = '本次累计快照保存失败，仍显示已查询的用量。';
  }
}

async function refreshUsageReport(store, cache, config, claw, force) {
  const accounting = goAccounting(claw, force);
  const codexAccounts = codexAccountsForUsage(config);
  const antigravityEnabled = (config.providers.antigravity || {}).enabled === true;
  const geminiWebCfg = config.providers.geminiWeb || {};
  const geminiWebEnabled = geminiWebCfg.enabled === true;
  const [deepseekOfficial, antigravity, geminiWeb, byomBindings] = await Promise.all([
    getDeepseekPlatformData(store, config),
    antigravityEnabled ? collectAntigravityUsage() : Promise.resolve(null),
    geminiWebEnabled ? collectGeminiWebUsage(store.dataDir, geminiWebCfg) : Promise.resolve(null),
    readByomBindings(store.dataDir)
  ]);
  const [{ deepseekArchive, antigravityArchive, geminiWebArchive, days }, lifetime, daily] = await Promise.all([
    syncUsageArchive(store, deepseekOfficial, antigravity?.daily, geminiWeb?.daily),
    readCodexLifetime(store),
    readCodexDailySnapshots(store)
  ]);
  const data = await collectUsage({
    skipSessions: claw?.skipSessions,
    goAccounting: accounting,
    codexAccounts,
    codexArchive: { lifetime, daily, days },
    deepseekOfficial,
    deepseekArchive,
    opencodeSubscriptions: (config.providers.opencodeGo && config.providers.opencodeGo.subscriptions) || [],
    antigravityEnabled,
    antigravity,
    antigravityArchive: antigravityEnabled ? antigravityArchive : null,
    geminiWebEnabled,
    geminiWeb,
    geminiWebArchive: geminiWebEnabled ? geminiWebArchive : null,
    geminiWebPlan: geminiWebCfg.plan || 'pro',
    geminiWebAccounts: geminiWebCfg,
    dataDir: store.dataDir,
    byomBindings
  });
  await saveCodexLifetime(store, lifetime, data);
  // 写失败时展示已经落盘的累计，但下一次普通刷新应立即重试。
  const retry = deepseekArchive.warning || data.channels.some((channel) => channel.warning);
  cache.data = retry ? null : data;
  cache.expiresAt = retry ? 0 : Date.now() + 120 * 1000;
  // P2：与 /api/quota、/api/daily 一致，显式返回 cached 标记。
  return { ...data, cached: false };
}

async function getUsageReport(store, force = false) {
  const config = await store.load();
  const claw = await readClawGo(store.dataDir, config.providers.opencodeGo?.subscriptions, { force });
  let cache = usageCaches.get(store);
  if (!cache) {
    cache = { expiresAt: 0, data: null, pending: null };
    usageCaches.set(store, cache);
  }
  if (!force && cache.data && Date.now() < cache.expiresAt) {
    return addClawUsage({ ...cache.data, cached: true }, claw);
  }
  if (cache.pending) return addClawUsage(await cache.pending, claw);
  cache.pending = refreshUsageReport(store, cache, config, claw, force);
  try {
    return addClawUsage(await cache.pending, claw);
  } finally {
    cache.pending = null;
  }
}

// 失败的 provider job 负缓存时长（force=true 或配置变更失效时清空）。成功结果不缓存，仍由快照 TTL 控制。
const FAILED_JOB_TTL_MS = 5 * 60 * 1000;

function cacheFor(store) {
  let cache = caches.get(store);
  if (!cache) {
    cache = { snapshot: null, lastGood: new Map(), failures: new Map() };
    caches.set(store, cache);
  }
  if (!cache.failures) cache.failures = new Map();
  return cache;
}

function invalidateDailyCache(store) {
  dailyCaches.delete(store);
}

function invalidateUsageCache(store) {
  usageCaches.delete(store);
}

export function invalidateSnapshot(store) {
  const cache = store ? caches.get(store) : null;
  if (cache) {
    cache.snapshot = null;
    if (cache.failures) cache.failures.clear();
  }
}

/** 订阅/令牌变更后，额度、Token 统计、每日统计三处缓存一起失效。 */
function invalidateAllCaches(store) {
  invalidateSnapshot(store);
  invalidateUsageCache(store);
  invalidateDailyCache(store);
}

/** 历史快照：按 Codex account_id 保存最后一次成功查询的额度，切换/令牌失效后仍可展示。 */
async function readCodexHistory(store) {
  try {
    const raw = await fs.readFile(path.join(store.dataDir, 'codex-history.json'), 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed.accounts || typeof parsed.accounts !== 'object') parsed.accounts = {};
    return parsed;
  } catch {
    return { accounts: {} };
  }
}

async function writeCodexHistory(store, history) {
  await fs.mkdir(store.dataDir, { recursive: true });
  await fs.writeFile(
    path.join(store.dataDir, 'codex-history.json'),
    `${JSON.stringify(history, null, 2)}\n`,
    'utf8'
  );
}

/** Codex 每个账号的最后一次成功按天数据：失效账号用它回填热力图，保证「所有账号相加」。 */
async function readCodexDailySnapshots(store) {
  try {
    const raw = await fs.readFile(path.join(store.dataDir, 'codex-daily.json'), 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed.accounts === 'object' && parsed.accounts ? parsed.accounts : {};
  } catch {
    return {};
  }
}

async function writeCodexDailySnapshots(store, accounts) {
  try {
    await writeHistoryFile(path.join(store.dataDir, 'codex-daily.json'), {
      updatedAt: new Date().toISOString(), accounts
    });
  } catch {
    /* 写快照失败不影响本次返回 */
  }
}

/**
 * 每日用量的长期存档：data/daily-history.json（只增不减）。
 * 读写全部走 lib/daily-history.mjs（F4）：损坏先备份再重建、原子写、按文件路径的串行锁。
 */
function lockDailyHistory(store, task) {
  return withHistoryFileLock(historyFilePath(store.dataDir), task);
}

function summarizeDeepseekArchive(primary, platform, secondArchive, slots) {
  const history = includeSecondDeepseek(primary, secondArchive);
  const summary = { tokens: 0, days: 0, firstDate: null, lastDate: null };
  if (secondArchive) {
    if (secondArchive.warning) summary.warning = secondArchive.warning.message;
    summary.accounts = slots.map(({ id, name }, index) => {
      const account = platform?.accounts[index];
      return { id, name, status: account?.status || 'unconfigured', tokens: 0, costCny: null, requests: null,
        tokens30d: account?.provider?.tokens30d ?? null };
    });
  }
  for (const [date, day] of Object.entries(history.days)) {
    const first = day.deepseekTokens || 0;
    const second = day.deepseekSecondTokens || 0;
    if (summary.accounts) {
      const [original, extra] = summary.accounts;
      original.tokens += first;
      extra.tokens += second;
      if (day.deepseekCostCny) original.costCny = (original.costCny || 0) + day.deepseekCostCny;
      if (day.deepseekSecondCostCny) extra.costCny = (extra.costCny || 0) + day.deepseekSecondCostCny;
      if (day.deepseekRequests) original.requests = (original.requests || 0) + day.deepseekRequests;
      if (day.deepseekSecondRequests) extra.requests = (extra.requests || 0) + day.deepseekSecondRequests;
    }
    if (!first && !second) continue;
    summary.tokens += first + second;
    summary.days += 1;
    if (!summary.firstDate || date < summary.firstDate) summary.firstDate = date;
    if (!summary.lastDate || date > summary.lastDate) summary.lastDate = date;
  }
  return summary;
}

function summarizeAntigravityArchive(history) {
  const summary = { tokens: 0, days: 0, firstDate: null, lastDate: null };
  for (const [date, day] of Object.entries(history.days)) {
    if (!day.antigravityTokens) continue;
    summary.tokens += day.antigravityTokens;
    summary.days += 1;
    if (!summary.firstDate || date < summary.firstDate) summary.firstDate = date;
    if (!summary.lastDate || date > summary.lastDate) summary.lastDate = date;
  }
  return summary;
}

function summarizeGeminiWebArchive(history) {
  const summary = { tokens: 0, days: 0, firstDate: null, lastDate: null };
  for (const [date, day] of Object.entries(history.days)) {
    if (!day.geminiWebTokens) continue;
    summary.tokens += day.geminiWebTokens;
    summary.days += 1;
    if (!summary.firstDate || date < summary.firstDate) summary.firstDate = date;
    if (!summary.lastDate || date > summary.lastDate) summary.lastDate = date;
  }
  return summary;
}

// 顶部接口也存入刚获得的逐日数据，首次启动无需等待热力图或定时任务。
async function syncUsageArchive(store, platform, antigravityDaily = null, geminiWebDaily = null) {
  return lockDailyHistory(store, async () => {
    const { history } = await readHistory(store);
    // 同一份归档供 Codex 精确按账号补数、DeepSeek 滚动窗口累计、Antigravity 与 Gemini 网页端累计共用。
    const days = history.days;
    const second = await syncSecondDeepseek(store, platform);
    const previous = summarizeDeepseekArchive(history, platform, second, deepseekSlots(store));
    const prevAg = summarizeAntigravityArchive(history);
    const prevGw = summarizeGeminiWebArchive(history);
    const rows = [...(platform?.rows || [])];
    if (antigravityDaily instanceof Map) {
      for (const [date, tokens] of antigravityDaily.entries()) {
        if (date && Number(tokens) > 0) rows.push({ date, antigravityTokens: Number(tokens) });
      }
    }
    if (geminiWebDaily instanceof Map) {
      for (const [date, tokens] of geminiWebDaily.entries()) {
        if (date && Number(tokens) > 0) rows.push({ date, geminiWebTokens: Number(tokens) });
      }
    }
    const change = mergeSeriesIntoHistory(history, rows);
    if (!change.addedDays && !change.updatedDays) {
      return { deepseekArchive: previous, antigravityArchive: prevAg, geminiWebArchive: prevGw, days };
    }
    try {
      await writeHistory(store, history);
    } catch {
      return {
        days,
        deepseekArchive: { ...previous, warning: '本次 DeepSeek 用量未能写入存档，仍显示已保存的累计。' },
        antigravityArchive: prevAg,
        geminiWebArchive: prevGw
      };
    }
    invalidateDailyCache(store);
    return {
      deepseekArchive: summarizeDeepseekArchive(history, platform, second, deepseekSlots(store)),
      antigravityArchive: summarizeAntigravityArchive(history),
      geminiWebArchive: summarizeGeminiWebArchive(history),
      days
    };
  });
}

/**
 * P1-03/P1-07：导入写后校验。重新从磁盘读出的 history 必须包含每个导入日期，
 * 且数值不小于本次导入值；否则抛错（路由层转成非 2xx），不允许"谎报成功"。
 */
export function verifyImportedHistory(stored, rows, channel) {
  const conf = IMPORT_CHANNELS[channel];
  if (!conf) throw new HttpError(400, '未知渠道：' + channel);
  const days = (stored && stored.days) || {};
  for (const row of Array.isArray(rows) ? rows : []) {
    const day = days[row.date];
    if (!day) throw new HttpError(500, `导入校验失败：${row.date} 未写入存档`);
    const expectedTokens = Number(row[conf.tokensField] || 0);
    const actualTokens = Number(day[conf.tokensField] || 0);
    if (expectedTokens > 0 && actualTokens < expectedTokens) {
      throw new HttpError(500, `导入校验失败：${row.date} 的用量未按预期写入`);
    }
    if (conf.requestsField && (day[conf.requestsField] || 0) < row[conf.requestsField]) {
      throw new HttpError(500, `导入校验失败：${row.date} 的请求数未按预期写入`);
    }
    if (conf.costField && row[conf.costField] !== undefined) {
      const expectedCost = Number(row[conf.costField]);
      const actualCost = Number(day[conf.costField] || 0);
      if (Number.isFinite(expectedCost) && actualCost < expectedCost) {
        throw new HttpError(500, `导入校验失败：${row.date} 的费用未按预期写入`);
      }
    }
  }
}

function historySnapshot(provider, name) {
  return {
    name,
    plan: provider.plan || null,
    credits: provider.credits || null,
    windows: provider.windows || [],
    fetchedAt: provider.fetchedAt,
    lastSeenAt: new Date().toISOString()
  };
}

function historyProvider(key, entry, { historyOnly = false } = {}) {
  return {
    id: `codex-hist:${key}`,
    name: entry.name || '历史账户',
    kind: 'codex',
    status: 'stale',
    plan: entry.plan || null,
    credits: entry.credits || null,
    windows: entry.windows || [],
    fetchedAt: entry.fetchedAt || null,
    stale: true,
    historyOnly,
    historyKey: key,
    error: historyOnly
      ? '历史快照：该账号当前不在登录/归档列表，无法实时刷新'
      : '登录态已失效或被覆盖，显示最后成功快照',
    notes: Array.isArray(entry.notes) ? entry.notes : []
  };
}

/**
 * H2：外观主题（config.ui.theme）—— GET/PUT /api/theme。
 * 事实来源是 lib/theme.mjs（H1 落盘）；模块不可用时服务照常启动，主题接口返回 501。
 */
const FALLBACK_UI_THEME = Object.freeze({
  preset: 'claude',
  mode: 'light',
  accent: null,
  modules: { codex: null, deepseek: null, opencodeGo: null, relay: null, other: null }
});
const THEME_MODES = ['light', 'dark', 'auto'];
const FALLBACK_MODULE_KEYS = ['codex', 'deepseek', 'opencodeGo', 'relay', 'other'];
const HEX_COLOR_RE = /^#[0-9a-f]{6}$/;

let themeModulePromise = null;
/** 动态加载 lib/theme.mjs（缺失时不阻塞服务启动；加载成功后缓存）。 */
async function loadThemeModule() {
  if (!themeModulePromise) {
    themeModulePromise = import('./lib/theme.mjs').catch((err) => {
      themeModulePromise = null;
      throw err;
    });
  }
  return themeModulePromise;
}

function fallbackTheme() {
  return { ...FALLBACK_UI_THEME, modules: { ...FALLBACK_UI_THEME.modules } };
}

/** 读取当前主题（config.ui.theme），缺失/畸形字段用默认值补齐。 */
function currentThemeOf(config) {
  const ui = config && config.ui && typeof config.ui === 'object' ? config.ui : null;
  const stored = ui && ui.theme && typeof ui.theme === 'object' ? ui.theme : null;
  const base = fallbackTheme();
  if (!stored) return base;
  return {
    preset: typeof stored.preset === 'string' && stored.preset ? stored.preset : base.preset,
    mode: THEME_MODES.includes(stored.mode) ? stored.mode : base.mode,
    accent: typeof stored.accent === 'string' ? stored.accent : null,
    modules: { ...base.modules, ...(stored.modules && typeof stored.modules === 'object' ? stored.modules : {}) }
  };
}

function themePresetIds(mod) {
  const list = Array.isArray(mod.THEME_PRESETS) ? mod.THEME_PRESETS : [];
  return list.map((preset) => String(preset && preset.id ? preset.id : preset)).filter(Boolean);
}

function themeModuleKeys(mod) {
  const keys = Array.isArray(mod.MODULE_KEYS) ? mod.MODULE_KEYS : null;
  return keys && keys.length ? keys.map(String) : FALLBACK_MODULE_KEYS;
}

function isValidThemeHex(value) {
  return typeof value === 'string' && HEX_COLOR_RE.test(value.toLowerCase());
}

function normalizeThemeHex(value) {
  return String(value).toLowerCase();
}

class ThemeValidationError extends HttpError {
  constructor(details) {
    super(400, '主题配置不合法');
    this.name = 'ThemeValidationError';
    this.details = details;
  }
}

/** PUT body 校验 + 归一：preset 白名单 / mode 白名单 / accent 与 modules 必须是 #rrggbb 或 null。 */
function normalizeThemeInput(body, mod) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new ThemeValidationError([{ field: '(body)', message: '请求体必须是 JSON 对象' }]);
  }
  const details = [];
  const allowed = new Set(['preset', 'mode', 'accent', 'modules']);
  for (const key of Object.keys(body)) {
    if (!allowed.has(key)) details.push({ field: key, message: '未知字段（只接受 preset/mode/accent/modules）' });
  }
  const next = fallbackTheme();
  if (body.preset !== undefined) {
    const ids = themePresetIds(mod);
    const preset = typeof body.preset === 'string' ? body.preset : '';
    const customAllowed = preset === 'custom' || ids.includes('custom');
    if (!preset || (!ids.includes(preset) && !(preset === 'custom' && customAllowed))) {
      details.push({ field: 'preset', message: 'preset 必须是预设之一：' + (ids.length ? ids.join(' / ') : 'claude / graphite / sage / midnight / sunset') });
    } else {
      next.preset = preset;
    }
  }
  if (body.mode !== undefined) {
    if (!THEME_MODES.includes(body.mode)) {
      details.push({ field: 'mode', message: 'mode 必须是 light / dark / auto' });
    } else {
      next.mode = body.mode;
    }
  }
  if (body.accent !== undefined) {
    if (body.accent === null) next.accent = null;
    else if (isValidThemeHex(body.accent)) next.accent = normalizeThemeHex(body.accent);
    else details.push({ field: 'accent', message: 'accent 必须是 #rrggbb 或 null' });
  }
  if (body.modules !== undefined) {
    if (!body.modules || typeof body.modules !== 'object' || Array.isArray(body.modules)) {
      details.push({ field: 'modules', message: 'modules 必须是对象' });
    } else {
      const keys = themeModuleKeys(mod);
      for (const key of Object.keys(body.modules)) {
        if (!keys.includes(key)) {
          details.push({ field: 'modules.' + key, message: '未知模块（只接受 ' + keys.join(' / ') + '）' });
        }
      }
      for (const key of keys) {
        const value = body.modules[key];
        if (value === undefined || value === null) {
          next.modules[key] = null;
        } else if (isValidThemeHex(value)) {
          next.modules[key] = normalizeThemeHex(value);
        } else {
          details.push({ field: 'modules.' + key, message: '颜色必须是 #rrggbb 或 null' });
        }
      }
    }
  }
  if (details.length) throw new ThemeValidationError(details);
  return next;
}

/** R2/P1-1：解析 ?systemDark=1|0（默认 0）；非 1/0 值 → 400。 */
function parseSystemDark(searchParams) {
  const raw = searchParams.get('systemDark');
  if (raw === null || raw === '' || raw === '0' || raw === 'false') return false;
  if (raw === '1' || raw === 'true') return true;
  throw new HttpError(400, 'systemDark 只接受 1 或 0');
}

/** R2/P3-5：暴露给前端/widget 的脱敏主题：只含 preset/mode/accent/modules，且值必须是合法 hex 或 null。 */
function sanitizeThemeForClient(theme) {
  const modules = {};
  for (const key of FALLBACK_MODULE_KEYS) {
    const value = theme && theme.modules ? theme.modules[key] : null;
    modules[key] = isValidThemeHex(value) ? normalizeThemeHex(value) : null;
  }
  return {
    preset: theme && typeof theme.preset === 'string' && theme.preset ? theme.preset : FALLBACK_UI_THEME.preset,
    mode: theme && THEME_MODES.includes(theme.mode) ? theme.mode : FALLBACK_UI_THEME.mode,
    accent: theme && isValidThemeHex(theme.accent) ? normalizeThemeHex(theme.accent) : null,
    modules
  };
}

/** GET/PUT 共用响应：presets + current + vars(按 systemDark) + varsLight/varsDark + warnings。 */
async function themeResponse(store, mod = null, { systemDark = false } = {}) {
  const config = await store.load();
  const current = currentThemeOf(config);
  let loaded = mod;
  if (!loaded) {
    try {
      loaded = await loadThemeModule();
    } catch {
      loaded = null;
    }
  }
  if (!loaded) {
    return {
      presets: [],
      current,
      vars: {},
      varsLight: {},
      varsDark: {},
      warnings: [{ code: 'theme-module-missing', message: 'lib/theme.mjs 尚未安装，只能读写配置' }]
    };
  }
  // R2：vars 跟随 ?systemDark；varsLight/varsDark 各解析一份，供前端 auto 模式即时切换。
  const resolved = loaded.resolveTheme(current, { systemDark }) || {};
  const resolvedLight = loaded.resolveTheme({ ...current, mode: 'light' }, { systemDark: false }) || {};
  const resolvedDark = loaded.resolveTheme({ ...current, mode: 'dark' }, { systemDark: true }) || {};
  const varsOf = (value) => (value && value.vars && typeof value.vars === 'object' ? value.vars : {});
  const presets = (Array.isArray(loaded.THEME_PRESETS) ? loaded.THEME_PRESETS : []).map((preset) => ({
    id: preset.id,
    name: preset.name,
    description: preset.description || '',
    swatches: Array.isArray(preset.swatches) ? preset.swatches : [],
    light: preset.light && typeof preset.light === 'object' ? preset.light : {},
    dark: preset.dark && typeof preset.dark === 'object' ? preset.dark : {}
  }));
  return {
    presets,
    current,
    vars: varsOf(resolved),
    varsLight: varsOf(resolvedLight),
    varsDark: varsOf(resolvedDark),
    warnings: Array.isArray(resolved.warnings) ? resolved.warnings : [],
    warningsLight: Array.isArray(resolvedLight.warnings) ? resolvedLight.warnings : [],
    warningsDark: Array.isArray(resolvedDark.warnings) ? resolvedDark.warnings : []
  };
}

async function configForClient(store) {
  const [sanitized, config] = await Promise.all([store.sanitize(), store.load()]);
  sanitized.providers.deepseekPlatform.accounts = await Promise.all(deepseekSlots(store).map(async ({ id, name, ref }) =>
    ({ id, name, hasToken: Boolean(await store.getSecret(ref)), fromEnv: store.hasEnvSecret(ref) })));
  const enabled = config.providers.codex.enabled !== false;
  const live = enabled ? liveCodexAccount(config) : null;
  const archived = archivedCodexAccounts(config);
  const liveAccountId = live ? await readCodexAccountId(live.authPath) : null;
  const entries = [];
  if (live) {
    entries.push({ ...live, accountId: liveAccountId || null, ...(await inspectCodexAuthFile(live.authPath)) });
  }
  for (const account of archived) {
    const archivedId = await readCodexAccountId(account.authPath);
    if (live && liveAccountId && archivedId && archivedId === liveAccountId) continue;
    entries.push({
      ...account,
      accountId: archivedId || null,
      ...(await inspectCodexAuthFile(account.authPath))
    });
  }
  // 同名多号时给账户行和热力图生成不同的展示名，保留 name 字段原值。
  const displayNames = disambiguateNames(entries.map((entry) => ({ id: entry.accountId || null, name: entry.name || 'Codex' })));
  entries.forEach((entry, index) => {
    entry.displayName = displayNames.get(index);
  });
  sanitized.providers.codex.accounts = entries;
  // P2：/api/config 路径脱敏 —— home 前缀缩写为 ~，非 home 绝对路径只留末级，不向页面泄露本机路径。
  if (sanitized.paths) {
    for (const key of ['dataDir', 'configFile', 'secretsFile']) {
      if (typeof sanitized.paths[key] === 'string') sanitized.paths[key] = redactPath(sanitized.paths[key]);
    }
  }
  delete sanitized.providers.codex.authPath;
  for (const entry of entries) {
    if (typeof entry.authPath === 'string') entry.authPath = path.posix.basename(entry.authPath.replace(/\\/g, '/'));
    delete entry.codexHome;
  }
  // R2/P3-5：向 widget / 前端回退暴露脱敏后的 ui.theme（只含 preset/mode/accent/modules，无任何 secret）。
  sanitized.ui = { theme: sanitizeThemeForClient(currentThemeOf(config)) };
  const agCfg = config.providers.antigravity || {};
  const agInfo = await inspectAntigravitySources();
  sanitized.providers.antigravity = {
    enabled: agCfg.enabled === true,
    accounts: (sanitized.providers.antigravity && sanitized.providers.antigravity.accounts) || [],
    ...agInfo
  };
  const gwCfg = config.providers.geminiWeb || {};
  const gwPlan = resolveGeminiWebPlan(gwCfg.plan);
  const gwState = await readGeminiWebState(store.dataDir);
  sanitized.providers.geminiWeb = {
    enabled: gwCfg.enabled === true,
    plan: gwPlan.id,
    planName: gwPlan.name,
    limits: resolveGeminiWebLimits(gwPlan.id, gwCfg.limits),
    accounts: normalizeGeminiWebAccounts(gwCfg),
    lastSyncAt: gwState.lastSyncAt,
    lastSyncSource: gwState.lastSyncSource,
    plans: Object.values(GEMINI_WEB_PLANS).map((item) => ({
      id: item.id,
      name: item.name,
      limits: item.limits
    }))
  };
  return sanitized;
}

function sameAuthPath(a, b) {
  try {
    return path.resolve(expandHome(a)).toLowerCase() === path.resolve(expandHome(b)).toLowerCase();
  } catch {
    return false;
  }
}

/** 把当前登录态复制到 data/codex-accounts/，并按 account_id 自动登记为归档账户。 */
async function archiveLiveAuth(store, config, live) {
  const codexConfig = config.providers.codex;
  if (codexConfig.autoArchive === false) return;
  const source = expandHome(live.authPath);
  let raw;
  try {
    raw = await fs.readFile(source, 'utf8');
  } catch {
    return;
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return;
  }
  const token = parsed && parsed.tokens && parsed.tokens.access_token;
  const accountId = parsed && parsed.tokens && parsed.tokens.account_id;
  if (!token || !accountId) return;

  const safe = String(accountId).replace(/[^a-zA-Z0-9-]/g, '').slice(0, 40) || 'account';
  const dir = path.join(store.dataDir, 'codex-accounts');
  await fs.mkdir(dir, { recursive: true });
  const file = path.join(dir, `${safe}.json`);
  await fs.writeFile(file, raw, { encoding: 'utf8', mode: 0o600 });

  const archived = archivedCodexAccounts(config);
  if (archived.some((account) => sameAuthPath(account.authPath, file))) return;
  codexConfig.accounts = [
    ...archived,
    {
      id: `codex-arch-${safe.slice(0, 10)}`,
      name: `账号 ${safe.slice(0, 8)}`,
      authPath: file
    }
  ];
  await store.saveConfig(config);
}


/**
 * 设备码登录路由分发钩子：server.mjs 只做接线，业务实现在 lib/codex-device-login.mjs（A7）。
 * 约定：模块导出 handleCodexDeviceLoginRequest(ctx) → Promise<boolean>（true=已写响应）。
 * 模块尚未落盘时返回 501，不影响其它路由与测试。
 */
let codexDeviceLoginHandler = null;
let codexDeviceLoginDispose = null;
const CODEX_DEVICE_LOGIN_PATHS = ['/api/codex/managed-login', '/api/codex/device-login'];

function isCodexDeviceLoginPath(pathname) {
  return CODEX_DEVICE_LOGIN_PATHS.some(
    (base) => pathname === base || pathname.startsWith(base + '/')
  );
}

async function dispatchCodexDeviceLogin(ctx) {
  if (!isCodexDeviceLoginPath(ctx.pathname)) return false;
  if (!codexDeviceLoginHandler) {
    try {
      const mod = await import('./lib/codex-device-login.mjs');
      codexDeviceLoginHandler = mod.handleCodexDeviceLoginRequest || mod.handleRequest || mod.default || null;
      codexDeviceLoginDispose = typeof mod.disposeCodexDeviceLogin === 'function' ? mod.disposeCodexDeviceLogin : null;
    } catch (err) {
      if (err && err.code === 'ERR_MODULE_NOT_FOUND') {
        jsonResponse(ctx.res, 501, { error: '设备码登录模块尚未安装（lib/codex-device-login.mjs）' });
        return true;
      }
      throw err;
    }
  }
  if (typeof codexDeviceLoginHandler !== 'function') {
    jsonResponse(ctx.res, 501, { error: '设备码登录模块未导出 handleCodexDeviceLoginRequest' });
    return true;
  }
  const handled = await codexDeviceLoginHandler({
    ...ctx,
    readBody,
    jsonResponse,
    invalidateAllCaches,
    HttpError,
    UnconfiguredError
  });
  return handled !== false;
}

function jsonResponse(res, status, value, headers = null) {
  const body = JSON.stringify(value);
  const head = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Referrer-Policy': 'no-referrer'
  };
  if (headers) Object.assign(head, headers);
  res.writeHead(status, head);
  res.end(body);
}

/**
 * 只接受本机 Host 头：防止 DNS rebinding —— 恶意网页把自己的域名解析到 127.0.0.1 后，
 * 浏览器会以「同源」身份读写本机面板（Host 会是 evil.com）。本地服务没有理由接受陌生 Host。
 */
function hostAllowed(hostHeader, port) {
  if (!hostHeader) return true; // HTTP/1.0 等不带 Host 的情况放行（只监听 127.0.0.1）
  const host = String(hostHeader).toLowerCase();
  const allowed = new Set([
    `127.0.0.1:${port}`,
    `localhost:${port}`,
    `[::1]:${port}`,
    '127.0.0.1',
    'localhost',
    '[::1]'
  ]);
  return allowed.has(host);
}

function readBody(req, { maxBytes = MAX_BODY_BYTES } = {}) {
  return new Promise((resolve, reject) => {
    let size = 0;
    let tooLarge = false;
    const chunks = [];
    req.on('data', (chunk) => {
      if (tooLarge) return; // 继续把连接读干净，但不占内存
      size += chunk.length;
      if (size > maxBytes) {
        tooLarge = true;
        chunks.length = 0;
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      // 超限也等请求读完再报 413，客户端才能收到明确的响应（而不是连接被重置）
      if (tooLarge) return reject(new HttpError(413, '请求体过大'));
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return resolve({});
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return reject(new HttpError(400, '请求体必须是 JSON 对象'));
        }
        resolve(parsed);
      } catch {
        reject(new HttpError(400, '请求体不是合法 JSON'));
      }
    });
    req.on('error', reject);
  });
}

function stringField(value, max = 200) {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

function normalizeRelayInput(input, config) {
  const name = stringField(input.name, 60);
  const type = stringField(input.type, 30);
  const baseUrl = stringField(input.baseUrl || input.url, 500);
  if (!name) throw new HttpError(400, '请填写站点名称');
  if (!RELAY_TYPES.includes(type)) throw new HttpError(400, `类型必须是：${RELAY_TYPES.join(' / ')}`);
  if (!/^https?:\/\//i.test(baseUrl)) throw new HttpError(400, '站点地址必须以 http:// 或 https:// 开头');
  const userId = stringField(input.userId, 40) || null;
  if (type === 'newapi-account' && !userId) throw new HttpError(400, 'New API 账户余额需要填写用户 ID（New-Api-User）');
  const quotaPerUsd = Number(input.quotaPerUsd);
  const unit = ['USD', 'CNY', 'CREDITS'].includes(input.unit) ? input.unit : 'USD';
  return {
    id: `relay-${Math.random().toString(16).slice(2, 10)}`,
    name,
    type,
    baseUrl,
    userId,
    unit,
    quotaPerUsd: Number.isFinite(quotaPerUsd) && quotaPerUsd > 0 ? quotaPerUsd : config.quotaPerUsd || 500000,
    ...(type === 'generic'
      ? {
          url: baseUrl,
          extract: { remaining: 'remaining', limit: 'total', spend: 'used', unit: 'USD' }
        }
      : {}),
    tokenRef: ''
  };
}

async function describeJob(cache, { key, meta, run, confirmedInactiveMonth }, force = false) {
  const failures = cache.failures;
  const now = Date.now();
  // confirmedInactiveMonth 的判定依赖自然月：跨月后不复用上月的 unsubscribed 负缓存（与快照跨月重建语义一致）。
  const inactiveMonthChanged = Boolean(confirmedInactiveMonth) && confirmedInactiveMonth !== usageDay(now).slice(0, 7);
  if (!force && failures) {
    const hit = failures.get(key);
    if (hit) {
      if (hit.expiresAt > now && !inactiveMonthChanged) return hit.provider;
      failures.delete(key);
    }
  }
  try {
    const provider = await run();
    if (failures) failures.delete(key);
    cache.lastGood.set(key, provider);
    return provider;
  } catch (err) {
    const checkedAt = new Date();
    let provider;
    if (err instanceof HttpError && err.status === 403 && confirmedInactiveMonth === usageDay(checkedAt.getTime()).slice(0, 7)) {
      cache.lastGood.delete(key);
      provider = { ...meta, status: 'unsubscribed', confirmedInactiveMonth, checkedAt: checkedAt.toISOString() };
    } else {
      const isUnconfigured = err instanceof UnconfiguredError;
      const stale = cache.lastGood.get(key) || null;
      const error = err instanceof HttpError || isUnconfigured ? err.message : '读取用量失败，请稍后重试。';
      const keepStale = !isUnconfigured && stale;
      provider = {
        ...(keepStale ? stale : meta),
        windows: keepStale && stale.windows ? stale.windows : [],
        status: isUnconfigured ? 'unconfigured' : 'error',
        error,
        stale: Boolean(keepStale),
        checkedAt: checkedAt.toISOString()
      };
    }
    // 仅缓存失败结果：下一轮 TTL 到期重建时命中则跳过上游，force=true 时绕过并在 buildSnapshot 清空。
    if (failures) failures.set(key, { provider, expiresAt: Date.now() + FAILED_JOB_TTL_MS });
    return provider;
  }
}

async function getGoSubscriptionKey(store, subscription) {
  if (subscription.keyRef) return store.getSecret(subscription.keyRef);
  if (process.env.QUOTA_BOARD_DESKTOP === '1') return store.getSecret('OPENCODE_GO_API_KEY');
  return (await resolveOpencodeGoKey({ store }))?.key;
}

function goSubscriptions(goConfig) {
  return goConfig.subscriptions?.length
    ? goConfig.subscriptions
    : [{ id: 'default', name: 'OpenCode Go', provider: 'opencode-go', keyRef: null }];
}

export async function buildSnapshot(store, { force = false, onGeminiWebQuota = null } = {}) {
  const cache = cacheFor(store);
  const config = await store.load();
  const ttlSeconds = Math.max(10, Number(config.refreshSeconds) || 60);
  const now = Date.now();
  if (!force && cache.snapshot && now < cache.snapshot.expiresAt &&
      usageDay(Date.parse(cache.snapshot.data.generatedAt)).slice(0, 7) === usageDay(now).slice(0, 7)) {
    return { ...cache.snapshot.data, cached: true };
  }
  // 手动刷新（?refresh=1）清空失败负缓存，让刚修复的登录态/配置立即重试上游。
  if (force) cache.failures.clear();

  const jobs = [];
  const codexHistory = config.providers.codex.enabled !== false ? await readCodexHistory(store) : { accounts: {} };
  let codexHistoryDirty = false;
  const codexJobKeys = new Set();

  if (config.providers.codex.enabled !== false) {
    const live = liveCodexAccount(config);
    const liveAccountId = live ? await readCodexAccountId(live.authPath) : null;
    const archived = archivedCodexAccounts(config);
    const archivedInfo = await Promise.all(
      archived.map(async (account) => ({
        ...account,
        accountId: await readCodexAccountId(account.authPath),
        allowRefresh: !(live && sameAuthPath(account.authPath, live.authPath)) && codexAccountAllowsRefresh(account)
      }))
    );

    if (live) {
      const label = `Codex · ${live.name}`;
      const liveKey = liveAccountId ? `id:${liveAccountId}` : 'live';
      codexJobKeys.add(liveKey);
      jobs.push({
        key: 'codex:live',
        meta: { id: 'codex:live', name: label, kind: 'codex', windows: [], historyKey: liveKey, accountId: liveAccountId || null },
        run: async () => {
          const provider = await fetchCodexUsage({
            name: label,
            authPath: live.authPath,
            live: true,
            allowRefresh: false
          });
          const accountId = await readCodexAccountId(live.authPath);
          const key = accountId ? `id:${accountId}` : liveKey;
          codexHistory.accounts[key] = historySnapshot(
            provider,
            accountId ? `账号 ${String(accountId).slice(0, 8)}` : '当前登录'
          );
          codexHistoryDirty = true;
          await archiveLiveAuth(store, config, live);
          return provider;
        }
      });
    }

    for (const account of archivedInfo) {
      if (live && liveAccountId && account.accountId === liveAccountId) continue;
      const label = `Codex · ${account.name}`;
      const key = account.accountId ? `id:${account.accountId}` : `cfg:${account.id}`;
      codexJobKeys.add(key);
      jobs.push({
        key: `codex:${account.id}`,
        meta: { id: `codex:${account.id}`, name: label, kind: 'codex', windows: [], historyKey: key, accountId: account.accountId || null },
        run: async () => {
          const provider = await fetchCodexUsage({
            name: label,
            authPath: account.authPath,
            live: false,
            allowRefresh: account.allowRefresh === true
          });
          codexHistory.accounts[key] = historySnapshot(provider, account.name);
          codexHistoryDirty = true;
          return provider;
        }
      });
    }
  } else {
    jobs.push({
      key: 'codex',
      meta: { id: 'codex', name: 'Codex 账户', kind: 'codex', windows: [] },
      run: async () => {
        throw new UnconfiguredError('已在配置中关闭 Codex');
      }
    });
  }

  if (config.providers.opencodeGo.enabled !== false) {
    for (const sub of goSubscriptions(config.providers.opencodeGo)) {
      const label = sub.name || 'OpenCode Go';
      jobs.push({
        key: `opencode-go:${sub.id}`,
        meta: { id: `opencode-go:${sub.id}`, name: label, kind: 'opencode-go', windows: [], subscription: sub.id, provider: sub.provider },
        confirmedInactiveMonth: sub.confirmedInactiveMonth,
        run: async () => {
          const key = await getGoSubscriptionKey(store, sub);
          if (!key) throw new UnconfiguredError(`「${label}」还没填 Key（在「OpenCode Go 订阅」里填写）`);
          // 形状不对的 Key 不再打上游：401 会被误读成"接口改版"，这里直接说清是填错了。
          const problem = describeOpencodeGoKeyProblem(key);
          if (problem) {
            throw new UnconfiguredError(`「${label}」的 Key 不可用：${problem}。请在「OpenCode Go 订阅 → 换 Key」重新填写`);
          }
          const card = await fetchOpencodeGoUsage({ key, id: `opencode-go:${sub.id}`, name: label });
          return { ...card, subscription: sub.id, provider: sub.provider };
        }
      });
    }
  } else {
    jobs.push({
      key: 'opencode-go',
      meta: { id: 'opencode-go', name: 'OpenCode Go', kind: 'opencode-go', windows: [] },
      run: async () => {
        throw new UnconfiguredError('已在配置中关闭 OpenCode Go');
      }
    });
  }

  if (config.providers.deepseek && config.providers.deepseek.enabled === true) {
    jobs.push({
      key: 'deepseek',
      meta: { id: 'deepseek', name: 'DeepSeek 账户', kind: 'deepseek', windows: [] },
      run: async () => {
        const key = await store.getSecret('DEEPSEEK_API_KEY');
        if (!key) throw new UnconfiguredError('未配置 DeepSeek API Key（在页面「DeepSeek Key」里填写）');
        return fetchDeepSeekBalance({ key });
      }
    });
  }

  if ((config.providers.deepseekPlatform || {}).enabled !== false) {
    const multiple = Boolean(await store.getSecret(DEEPSEEK_ACCOUNTS[1].ref)) ||
      await fs.access(deepseekSecondPath(store.dataDir)).then(() => true, () => false);
    let reading;
    for (const [index, account] of deepseekSlots(store).entries()) {
      if (index === 1 && !multiple) continue;
      const meta = { id: account.providerId, accountId: account.id, kind: 'deepseek-platform',
        name: multiple ? 'DeepSeek · ' + account.name : 'DeepSeek 平台', accountName: multiple ? account.name : null };
      jobs.push({
        key: account.providerId,
        meta: { ...meta, windows: [] },
        run: async () => {
          reading ??= getDeepseekPlatformData(store, config);
          const result = (await reading)?.accounts[index];
          if (!result || result.status === 'unconfigured') throw new UnconfiguredError(
            index === 1 ? '仅显示本机记录，填入平台登录态后自动同步。' : '未配置 DeepSeek 平台登录态（userToken）');
          if (result.status === 'duplicate') throw new UnconfiguredError('与原账户重复，已暂停同步。请更新账户 2 的登录态。');
          if (result.status === 'mismatch') throw new UnconfiguredError(result.error);
          if (!result.provider) throw new HttpError(502, result.error);
          return { ...result.provider, ...meta };
        }
      });
    }
  }

  if ((config.providers.antigravity || {}).enabled === true) {
    const agCfg = config.providers.antigravity || {};
    jobs.push({
      key: 'antigravity',
      meta: { id: 'antigravity', name: 'Google Antigravity', kind: 'antigravity', windows: [] },
      run: async () =>
        fetchAntigravityUsage({
          name: 'Google Antigravity',
          configuredAccounts: Array.isArray(agCfg.accounts) ? agCfg.accounts : [],
          fallbackPlan: config.providers.geminiWeb?.plan || 'pro'
        })
    });
  }

  if ((config.providers.geminiWeb || {}).enabled === true) {
    const gwCfg = config.providers.geminiWeb || {};
    jobs.push({
      key: 'gemini-web',
      meta: { id: 'gemini-web', name: 'Gemini 网页端', kind: 'gemini-web', windows: [] },
      run: async () => {
        const result = await fetchGeminiWebQuota({
          dataDir: store.dataDir,
          plan: gwCfg.plan || 'pro',
          limits: gwCfg.limits || null,
          accounts: Array.isArray(gwCfg.accounts) ? gwCfg.accounts : [],
          name: 'Gemini 网页端'
        });
        if (typeof onGeminiWebQuota === 'function') {
          try {
            onGeminiWebQuota(store, gwCfg, result, force);
          } catch {
            /* 后台自动同步触发失败不影响 /api/quota 响应 */
          }
        }
        return result;
      }
    });
  }

  for (const relay of config.providers.relays) {
    jobs.push({
      key: relay.id,
      meta: { id: relay.id, name: relay.name, kind: 'relay', relayType: relay.type, windows: [] },
      run: async () => {
        const token = await store.getSecret(relay.tokenRef);
        if (!token) throw new UnconfiguredError('缺少令牌：点击卡片上的“设置令牌”或重新添加站点');
        return fetchRelay({ relay, token, quotaPerUsd: config.quotaPerUsd });
      }
    });
  }

  const providers = await Promise.all(jobs.map((job) => describeJob(cache, job, force)));
  if (codexHistoryDirty) {
    await writeCodexHistory(store, codexHistory);
  }
  for (let index = 0; index < providers.length; index += 1) {
    const key = jobs[index] && jobs[index].meta ? jobs[index].meta.historyKey : null;
    if (!key || providers[index].status === 'ok') continue;
    const entry = codexHistory.accounts[key];
    if (entry) {
      const replaced = historyProvider(key, entry);
      const liveError = providers[index] && providers[index].error;
      if (liveError) replaced.error = '实时查询失败：' + liveError + '（显示最后一次成功快照）';
      providers[index] = replaced;
    }
  }
  for (const [key, entry] of Object.entries(codexHistory.accounts)) {
    if (codexJobKeys.has(key)) continue;
    providers.push(historyProvider(key, entry, { historyOnly: true }));
  }
  // C3：每张 Codex 卡补齐 accountId / planMeta / windows[].kind（stale 历史快照也按 plan + 秒数派生），
  // 然后生成根字段 codexSummary 供前端做「多号同登」汇总。非 codex 卡原样保留。
  for (let index = 0; index < providers.length; index += 1) {
    const provider = providers[index];
    if (!provider || provider.kind !== 'codex') continue;
    const meta = jobs[index] && jobs[index].meta ? jobs[index].meta : null;
    const accountId =
      provider.accountId ||
      (meta && meta.accountId) ||
      accountIdFromHistoryKey(provider.historyKey || (meta && meta.historyKey));
    providers[index] = decorateCodexProvider(provider, { accountId });
  }
  // 同名多号的卡片追加短 accountId，单号保持原名。
  const codexCardIndexes = [];
  const codexCardNames = [];
  for (let index = 0; index < providers.length; index += 1) {
    const provider = providers[index];
    if (!provider || provider.kind !== 'codex') continue;
    const accountId = provider.accountId || accountIdFromHistoryKey(provider.historyKey);
    if (!accountId && !provider.historyKey) continue;
    codexCardIndexes.push(index);
    codexCardNames.push({ id: accountId, name: String(provider.name || '').replace(/^Codex · /, '') });
  }
  const cardDisplayNames = disambiguateNames(codexCardNames);
  codexCardIndexes.forEach((providerIndex, order) => {
    const provider = providers[providerIndex];
    const displayName = cardDisplayNames.get(order);
    if (!displayName || displayName === provider.name) return;
    const prefixed = typeof provider.name === 'string' && provider.name.startsWith('Codex · ');
    providers[providerIndex] = { ...provider, name: (prefixed ? 'Codex · ' : '') + displayName };
  });
  const data = {
    generatedAt: new Date().toISOString(),
    refreshSeconds: ttlSeconds,
    providers,
    codexSummary: buildCodexSummary(providers),
    cached: false
  };
  cache.snapshot = { expiresAt: now + ttlSeconds * 1000, data };
  return data;
}

async function serveStatic(req, res, urlPath) {
  let relative;
  try { relative = urlPath === '/' ? 'index.html' : decodeURIComponent(urlPath).slice(1); } catch {
    return jsonResponse(res, 400, { error: '资源地址无效' });
  }
  if (!PUBLIC_ASSETS.has(relative)) return jsonResponse(res, 404, { error: '文件不存在' });
  const candidate = path.join(PUBLIC_DIR, relative);
  let resolved;
  let stat;
  try {
    const realPublic = await fs.realpath(PUBLIC_DIR);
    resolved = await fs.realpath(candidate);
    const realRelative = path.relative(realPublic, resolved).split(path.sep).join('/');
    if (realRelative !== relative) return jsonResponse(res, 404, { error: '文件不存在' });
    stat = await fs.stat(resolved);
  } catch {
    return jsonResponse(res, 404, { error: '文件不存在' });
  }
  if (!stat.isFile()) return jsonResponse(res, 404, { error: '文件不存在' });
  const ext = path.extname(resolved).toLowerCase();
  const content = await fs.readFile(resolved);
  res.writeHead(200, {
    'Content-Type': MIME[ext] || 'application/octet-stream',
    'Cache-Control': ext === '.html' || ext === '.js' || ext === '.css' ? 'no-store' : 'public, max-age=300',
    'X-Content-Type-Options': 'nosniff',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy':
      "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'"
  });
  res.end(content);
}

export async function createApp({
  dataDir,
  env = process.env,
  fetchGeminiOfficialViaCdpImpl = fetchGeminiOfficialViaCdp,
  enableAutoCdp = env.QUOTA_BOARD_DISABLE_ARCHIVER !== '1' && env.QUOTA_BOARD_DISABLE_CDP_AUTO !== '1'
} = {}) {
  const store = createStore(dataDir);
  let updatingDeepseek = false;
  const goOfficialEstimates = createGoOfficialEstimateReader({ dataDir: store.dataDir });
  const geminiCdpInFlight = new Map();
  const cdpAutoCooldown = new Map();

  function maybeAutoRefreshGeminiOfficial(targetStore, gwCfg, quotaResult, force) {
    if (!enableAutoCdp || gwCfg?.autoCdpSync === false) return;
    const accounts = Array.isArray(quotaResult?.accounts) ? quotaResult.accounts.slice(0, 3) : [];
    if (!accounts.length) return;
    const nowMs = Date.now();
    const rawPort = gwCfg?.cdpPort;
    const port =
      Number.isInteger(rawPort) && rawPort >= 1024 && rawPort <= 65535 ? rawPort : 9223;
    const staleAfterMs = force ? 2 * 60_000 : 10 * 60_000;

    for (const acc of accounts) {
      if (!acc || typeof acc !== 'object') continue;
      const authIndex = Number.isInteger(acc.authIndex) && acc.authIndex >= 0 ? acc.authIndex : 0;
      const accountId = typeof acc.id === 'string' && acc.id ? acc.id : 'default';
      const flightKey = `${port}:${authIndex}`;
      const observedMs = acc.official?.observedAt ? Date.parse(acc.official.observedAt) : NaN;
      const needsRefresh = !Number.isFinite(observedMs) || nowMs - observedMs >= staleAfterMs;
      if (!needsRefresh) continue;
      if ((cdpAutoCooldown.get(flightKey) || 0) > nowMs) continue;
      if (geminiCdpInFlight.has(flightKey)) continue;

      const task = Promise.resolve()
        .then(() => fetchGeminiOfficialViaCdpImpl({ port, authIndex }))
        .then(async (res) => {
          if (res?.ok && res.official) {
            const saved = await saveGeminiOfficial(targetStore.dataDir, res.official, 'cdp', Date.now(), accountId);
            if (saved) {
              cdpAutoCooldown.delete(flightKey);
              if (saved.updated) invalidateSnapshot(targetStore);
              return res;
            }
          }
          cdpAutoCooldown.set(flightKey, Date.now() + 10 * 60_000);
          return res;
        })
        .catch(() => {
          cdpAutoCooldown.set(flightKey, Date.now() + 10 * 60_000);
          return { ok: false, reason: 'cdp_unavailable' };
        })
        .finally(() => {
          geminiCdpInFlight.delete(flightKey);
        });
      geminiCdpInFlight.set(flightKey, task);
    }
  }
  await store.init();
  await loadDeepseekSettings(store);
  const initialConfig = await store.load();
  const port = Number(env.PORT || initialConfig.port || 8799);
  // P2：可选写令牌；为空时保持原行为（本机无认证）。
  const writeToken = String(env.QUOTA_BOARD_WRITE_TOKEN || '').trim();

  async function syncGoSubscription(subscription, { force = false } = {}) {
    const cards = cacheFor(store).snapshot?.data.providers || [];
    const card = cards.find((item) => item.kind === 'opencode-go' && item.status === 'ok' &&
      item.subscription === subscription.id && item.provider === subscription.provider);
    const cycleEnd = card?.windows.find((window) => window.key === 'monthly')?.resetAt;
    try {
      const key = await getGoSubscriptionKey(store, subscription);
      return await goOfficialEstimates.read({ id: subscription.id, route: subscription.provider, key, cycleEnd, force });
    } catch {
      return { status: 'unavailable', cycleEnd, officialTokens: { status: 'unavailable' } };
    }
  }

  async function archiveGoUsage() {
    const { providers: { opencodeGo } } = await store.load();
    if (opencodeGo.enabled === false) return;
    await Promise.all(goSubscriptions(opencodeGo).map((subscription) => syncGoSubscription(subscription)));
  }

  // 后台自动快照：即使没人打开页面，也定期把当天用量并入长期存档。
  // 定时器 unref，不阻止进程退出；间隔默认 30 分钟，可通过 config 调整。
  let archiverKick = null;
  let archiverTimer = null;
  const startDailyArchiver = () => {
    if (env.QUOTA_BOARD_DISABLE_ARCHIVER === '1') return;
    const runOnce = () => Promise.allSettled([getDailyReport(store, true, 3650), archiveGoUsage()]);
    // 启动 15 秒后跑一次（等配置/网络就绪），之后按间隔跑
    archiverKick = setTimeout(() => {
      runOnce();
      const minutes = Math.max(5, Number((initialConfig.dailyArchiveMinutes || 30)));
      archiverTimer = setInterval(runOnce, minutes * 60 * 1000);
      if (archiverTimer.unref) archiverTimer.unref();
    }, 15000);
    archiverKick.unref();
  };
  const server = http.createServer(async (req, res) => {
    const boundPort = (server.address() && server.address().port) || port;
    // P3：HTTP/1.0 等不带 Host 的请求直接 400（本地面板不支持无 Host 连接）。
    if (!req.headers.host) {
      return jsonResponse(res, 400, { error: '缺少 Host 头（不支持 HTTP/1.0 无 Host 的连接）' });
    }
    if (!hostAllowed(req.headers.host, boundPort)) {
      return jsonResponse(res, 403, { error: '非法的 Host 头（只允许 127.0.0.1 / localhost）' });
    }

    const url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
    const { pathname } = url;

    // P2：HEAD 按 GET 语义派发（Node 不会发送响应体），让 HEAD 已知 GET 路由返回真实响应头。
    if (req.method === 'HEAD') req.method = 'GET';

    try {
      // P2：OPTIONS 预检 —— 已知 /api 路由返回 204 + Allow（不再 404）。
      if (req.method === 'OPTIONS' && pathname.startsWith('/api/')) {
        const allow = allowedMethodsFor(pathname);
        if (allow.length) {
          res.writeHead(204, { Allow: [...allow, 'OPTIONS'].join(', '), 'Cache-Control': 'no-store' });
          res.end();
          return;
        }
      }
      // P1-04：所有写请求先过来源/Content-Type 校验（Origin 同源、拒绝 text/plain 简单请求）。
      // P2：可选写令牌（env QUOTA_BOARD_WRITE_TOKEN）。
      // 特例：POST /api/gemini-web/sync 允许本机油猴脚本在携带匹配的 X-Gemini-Sync-Token 时从 gemini.google.com 上报。
      let geminiSyncAuthed = false;
      if (pathname === '/api/gemini-web/sync' && req.method === 'POST') {
        const providedSync = String(req.headers['x-gemini-sync-token'] || '').trim();
        const expectedSync = await store.getSecret('GEMINI_WEB_SYNC_TOKEN');
        const originRaw = String(req.headers.origin || '').trim().toLowerCase();
        const originAllowedForSync = !originRaw || originRaw === 'https://gemini.google.com';
        if (
          originAllowedForSync &&
          providedSync &&
          expectedSync &&
          Buffer.byteLength(providedSync) === Buffer.byteLength(expectedSync) &&
          timingSafeEqual(Buffer.from(providedSync), Buffer.from(expectedSync))
        ) {
          const contentType = String(req.headers['content-type'] || '').trim();
          if (!JSON_CONTENT_TYPE_RE.test(contentType)) {
            throw new HttpError(415, '写请求必须使用 Content-Type: application/json');
          }
          geminiSyncAuthed = true;
        }
      }
      if (!geminiSyncAuthed) {
        assertWriteRequestSafe(req, req.headers.host, writeToken);
      }
      if (req.method === 'GET' && pathname.startsWith('/api/')) {
        assertSameOriginRequest(req, req.headers.host);
      }
      if (await dispatchCodexDeviceLogin({ req, res, method: req.method, pathname, url, store, env })) return;

      if (pathname === '/api/version' && req.method === 'GET') {
        // 前端用它检测「页面里的代码是不是旧版本」，变了就自动 reload，免得改了样式/逻辑却看不到
        const stamp = async (name) => {
          try {
            return (await fs.stat(path.join(PUBLIC_DIR, name))).mtimeMs;
          } catch {
            return 0;
          }
        };
        return jsonResponse(res, 200, {
          html: await stamp('index.html'),
          js: await stamp('app.js'),
          css: await stamp('style.css')
        });
      }

      if (pathname === '/api/health') {
        return jsonResponse(res, 200, { ok: true, service: 'quota-board', now: new Date().toISOString() });
      }

      if (pathname === '/api/config' && req.method === 'GET') {
        return jsonResponse(res, 200, await configForClient(store));
      }

      if (pathname === '/api/theme' && req.method === 'GET') {
        const systemDark = parseSystemDark(url.searchParams);
        return jsonResponse(res, 200, await themeResponse(store, null, { systemDark }));
      }

      if (pathname === '/api/theme' && req.method === 'PUT') {
        // H2：沿用写请求 CSRF / 写令牌 / 64KB body 规则（assertWriteRequestSafe + readBody）。
        const body = await readBody(req);
        let mod = null;
        try {
          mod = await loadThemeModule();
        } catch {
          return jsonResponse(res, 501, { error: '主题模块 lib/theme.mjs 尚未安装' });
        }
        const next = normalizeThemeInput(body, mod);
        const config = await store.load();
        config.ui = { ...(config.ui && typeof config.ui === 'object' ? config.ui : {}), theme: next };
        await store.saveConfig(config);
        invalidateSnapshot(store);
        const systemDark = parseSystemDark(url.searchParams);
        return jsonResponse(res, 200, await themeResponse(store, mod, { systemDark }));
      }

      if (pathname === '/api/codex/scan' && req.method === 'GET') {
        const current = await store.load();
        const known = [liveCodexAccount(current), ...archivedCodexAccounts(current)].filter(Boolean);
        const extraDirs = String(process.env.QUOTA_BOARD_CODEX_DIRS || '')
          .split(';')
          .map((value) => value.trim())
          .filter(Boolean)
          .map((value) => expandHome(value));
        const candidates = (await scanCodexAuthFiles({ extraDirs })).filter(
          (candidate) => !known.some((account) => sameAuthPath(account.authPath, candidate.fullPath))
        );
        return jsonResponse(res, 200, {
          candidates: candidates.map(({ fullPath, ...rest }) => rest)
        });
      }

      if (pathname === '/api/codex/accounts' && req.method === 'POST') {
        const current = await store.load();
        const body = await readBody(req);
        const name = stringField(body.name, 40) || 'Codex 账户';
        const authPath = stringField(body.authPath, 500);
        const authJsonRaw = typeof body.authJson === 'string' ? body.authJson.trim() : '';
        if (!authPath && !authJsonRaw) throw new HttpError(400, '请填写 auth.json 路径，或粘贴 auth.json 内容');

        const accounts = archivedCodexAccounts(current);
        const live = liveCodexAccount(current);
        const knownPaths = [...(live ? [live] : []), ...accounts];
        const existingIds = new Set();
        for (const account of knownPaths) {
          const id = await readCodexAccountId(account.authPath);
          if (id) existingIds.add(id);
        }

        const id = `codex-${Math.random().toString(16).slice(2, 10)}`;
        let storedPath = authPath;

        if (authJsonRaw) {
          let parsed;
          try {
            parsed = JSON.parse(authJsonRaw);
          } catch {
            throw new HttpError(400, '粘贴的内容不是合法 JSON');
          }
          const token = parsed && parsed.tokens && parsed.tokens.access_token;
          if (!token) throw new HttpError(400, '内容里没有 tokens.access_token，不是有效的 Codex 登录态');
          const newAccountId = parsed.tokens.account_id;
          if (newAccountId && existingIds.has(String(newAccountId))) {
            throw new HttpError(409, '这个账号已经添加过了（account_id 相同）');
          }
          const dir = path.join(store.dataDir, 'codex-accounts');
          await fs.mkdir(dir, { recursive: true });
          storedPath = path.join(dir, `${id}.json`);
          await fs.writeFile(storedPath, `${JSON.stringify(parsed, null, 2)}\n`, {
            encoding: 'utf8',
            mode: 0o600
          });
        } else {
          const info = await inspectCodexAuthFile(authPath);
          if (!info.exists) throw new HttpError(400, '找不到所选的登录文件，请检查路径。');
          if (!info.valid) throw new HttpError(400, '该文件不是有效的 Codex 登录态（缺少 tokens.access_token）');
          if (knownPaths.some((account) => sameAuthPath(account.authPath, authPath))) {
            throw new HttpError(409, '这个账户已经添加过了');
          }
          const existingId = await readCodexAccountId(authPath);
          if (existingId && existingIds.has(existingId)) {
            throw new HttpError(409, '这个账号已经添加过了（account_id 相同）');
          }
        }

        const account = { id, name, authPath: storedPath };
        current.providers.codex.accounts = [...accounts, account];
        await store.saveConfig(current);
        invalidateSnapshot(store);
        return jsonResponse(res, 201, { ok: true, id: account.id });
      }

      if (pathname === '/api/codex/live' && req.method === 'PUT') {
        const current = await store.load();
        const body = await readBody(req);
        const name = stringField(body.name, 40) || '当前登录';
        current.providers.codex.liveName = name;
        await store.saveConfig(current);
        invalidateSnapshot(store);
        return jsonResponse(res, 200, { ok: true });
      }

      if (
        pathname.startsWith('/api/codex/accounts/') &&
        req.method === 'PUT' &&
        !pathname.endsWith('/token')
      ) {
        const id = decodeURIComponent(pathname.slice('/api/codex/accounts/'.length));
        const current = await store.load();
        const accounts = archivedCodexAccounts(current);
        const target = accounts.find((account) => account.id === id);
        if (!target) return jsonResponse(res, 404, { error: '没有这个 Codex 归档账户' });
        const body = await readBody(req);
        const name = stringField(body.name, 40);
        if (!name) throw new HttpError(400, '请填写账户名称');
        current.providers.codex.accounts = accounts.map((account) =>
          account.id === id ? { ...account, name } : account
        );
        await store.saveConfig(current);
        invalidateSnapshot(store);
        return jsonResponse(res, 200, { ok: true });
      }

      if (pathname.startsWith('/api/codex/accounts/') && req.method === 'DELETE') {
        const id = decodeURIComponent(pathname.slice('/api/codex/accounts/'.length));
        const current = await store.load();
        const accounts = archivedCodexAccounts(current);
        const remaining = accounts.filter((account) => account.id !== id);
        if (remaining.length === accounts.length) {
          return jsonResponse(res, 404, { error: '没有这个 Codex 归档账户（当前登录账户不能删除）' });
        }
        current.providers.codex.accounts = remaining;
        await store.saveConfig(current);
        invalidateSnapshot(store);
        return jsonResponse(res, 200, { ok: true });
      }

      if (pathname === '/api/quota' && req.method === 'GET') {
        const force = url.searchParams.get('refresh') === '1';
        // P2：同一时刻只重建一次快照，其余请求 await 同一个 Promise（16 路并发上游只打 1 次）。
        let inflight = quotaRefreshes.get(store);
        if (!inflight) {
          inflight = buildSnapshot(store, { force, onGeminiWebQuota: maybeAutoRefreshGeminiOfficial }).finally(() => {
            if (quotaRefreshes.get(store) === inflight) quotaRefreshes.delete(store);
          });
          quotaRefreshes.set(store, inflight);
        }
        return jsonResponse(res, 200, await inflight);
      }

      if (pathname === '/api/usage' && req.method === 'GET') {
        const force = url.searchParams.get('refresh') === '1';
        return jsonResponse(res, 200, await getUsageReport(store, force));
      }

      if (pathname === '/api/opencode-go/model-usage' && req.method === 'GET') {
        const config = await store.load();
        const goConfig = config.providers.opencodeGo;
        const force = url.searchParams.get('refresh') === '1';
        const configured = goConfig.enabled === false ? [] : goSubscriptions(goConfig);
        const readByom = async () => {
          if (config.providers.antigravity?.enabled !== true) return null;
          const byomBindings = await readByomBindings(store.dataDir);
          const boundGo = resolveOpencodeByomSubscription(byomBindings, configured);
          if (!boundGo) return null;
          let routedGo = null;
          let checkedCache = false;
          if (!force) {
            const cached = usageCaches.get(store);
            if (cached?.data && Date.now() < cached.expiresAt) {
              routedGo = cached.data.channels?.find((channel) => channel.id === 'opencode')?.byom || null;
              checkedCache = true;
            } else if (cached?.pending) {
              try {
                const pendingData = await cached.pending;
                routedGo = pendingData?.channels?.find((channel) => channel.id === 'opencode')?.byom || null;
                checkedCache = true;
              } catch {
                /* fallback to collectAntigravityUsage */
              }
            }
          }
          if (!checkedCache) routedGo = (await collectAntigravityUsage())?.byom?.opencode || null;
          if (!routedGo?.requests || !routedGo?.tokens) return null;
          return {
            id: boundGo.id,
            provider: boundGo.provider,
            tokens: routedGo.tokens.total,
            requests: routedGo.requests,
            models: routedGo.models
          };
        };
        const [claw, official, byom] = await Promise.all([
          readClawGo(store.dataDir, configured, { force }),
          Promise.all(configured.map((subscription) => syncGoSubscription(subscription, { force }))),
          readByom()
        ]);
        const local = await opencodeModelUsageForSubscriptions(goConfig, { force, claw, byom });
        const byId = new Map(configured.map((sub, index) => [sub.id, official[index]]));
        return jsonResponse(res, 200, {
          ...local,
          subscriptions: local.subscriptions.map((sub) => {
            const { officialTokens, ...officialEstimate } = byId.get(sub.id) || {};
            return { ...sub, officialEstimate, officialTokens };
          })
        });
      }

      if (pathname === '/api/daily' && req.method === 'GET') {
        const force = url.searchParams.get('refresh') === '1';
        // P2：days 显式校验 —— 0 表示全部历史，其余必须是 1..3650 的整数；非法直接 400，不再静默夹取。
        const rawDays = url.searchParams.get('days');
        let days = 371;
        if (rawDays !== null && rawDays !== '') {
          if (!/^\d+$/.test(rawDays) || Number(rawDays) > 3650) {
            throw new HttpError(400, 'days 参数必须是 0-3650 的整数（0 表示全部历史，默认 371）');
          }
          const parsed = Number(rawDays);
          days = parsed === 0 ? 3650 : parsed;
        }
        return jsonResponse(res, 200, await getDailyReport(store, force, days));
      }

      if (pathname === '/api/settings' && req.method === 'POST') {
        // 改标题 / 副标题 / 标记引导完成；只接受短文本，防止塞入奇怪内容
        const body = await readBody(req);
        const config = await store.load();
        const settings = { ...(config.settings || {}) };
        const clean = (value, max) => String(value || '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, max);
        if (body.title !== undefined) settings.title = clean(body.title, 40) || 'Token 使用情况';
        if (body.subtitle !== undefined) settings.subtitle = clean(body.subtitle, 80);
        if (body.onboardingDone !== undefined) settings.onboardingDone = Boolean(body.onboardingDone);
        config.settings = settings;
        await store.saveConfig(config);
        return jsonResponse(res, 200, { ok: true, settings });
      }

      if (pathname === '/api/daily/import' && req.method === 'POST') {
        // 手工导入历史用量：CSV/JSON → 并入 daily-history.json（取较大值，不覆盖更大的历史）
        const body = await readBody(req, { maxBytes: 2 * 1024 * 1024 });
        const channel = String(body.channel || '');
        if (!Object.hasOwn(IMPORT_CHANNELS, channel)) {
          throw new HttpError(400, '请选择渠道：' + Object.keys(IMPORT_CHANNELS).join(' / '));
        }
        const { rows, errors } = parseImportData(channel, body.data);
        if (!rows.length) {
          throw new HttpError(400, errors[0] || '没有可导入的数据行');
        }
        // P1-03/P1-06：整段「读（损坏先备份重建）→ .bak → 合并 → 原子写 → 写后校验」持有同一把历史锁。
        const result = await lockDailyHistory(store, async () => {
          const deepseekSecond = channel === 'deepseekSecond';
          const file = deepseekSecond ? deepseekSecondPath(store.dataDir) : historyFilePath(store.dataDir);
          const loaded = await readHistoryFile(file);
          // 导入前备份，误导入可恢复（保留原有 .bak 语义）
          try {
            await fs.writeFile(
              file + '.bak',
              `${JSON.stringify(loaded.history, null, 2)}\n`,
              'utf8'
            );
          } catch {
            /* 备份失败不阻断导入，但写失败仍会抛错 */
          }
          // 已在锁内：importDays 传 lock:false，避免同一文件路径自锁（P1-03）。
          const imported = await importDays(store, rows, { lock: false, deepseekSecond });
          // 写后校验：从磁盘重新读，确认每个导入日期真的落盘（P1-03/P1-07）。
          const stored = (await readHistoryFile(file)).history;
          verifyImportedHistory(stored, rows, channel);
          if (deepseekSecond) invalidateSnapshot(store);
          invalidateDailyCache(store);
          invalidateUsageCache(store);
          return { imported, warning: imported.warning || loaded.warning || null };
        });
        return jsonResponse(res, 200, {
          ok: true,
          channel,
          importedRows: rows.length,
          addedDays: result.imported.summary.addedDays,
          updatedDays: result.imported.summary.updatedDays,
          skippedRows: result.imported.summary.skipped,
          errors: errors.slice(0, 20),
          history: result.imported.range,
          warning: publicHistoryWarning(result.warning),
          verified: true
        });
      }

      if (pathname.startsWith('/api/codex/history/') && req.method === 'DELETE') {
        const key = decodeURIComponent(pathname.slice('/api/codex/history/'.length));
        const history = await readCodexHistory(store);
        if (!history.accounts[key]) return jsonResponse(res, 404, { error: '没有这条历史快照' });
        delete history.accounts[key];
        await writeCodexHistory(store, history);
        invalidateSnapshot(store);
        return jsonResponse(res, 200, { ok: true });
      }

      if (pathname === '/api/relays' && req.method === 'POST') {
        const current = await store.load();
        const body = await readBody(req);
        const relay = normalizeRelayInput(body, current);
        const token = stringField(body.token, 500);
        if (!token && relay.type !== 'generic') throw new HttpError(400, '请填写令牌');
        relay.tokenRef = `RELAY_${relay.id.replace(/[^a-zA-Z0-9]/g, '_').toUpperCase()}_TOKEN`;
        if (token) await store.setSecret(relay.tokenRef, token);
        current.providers.relays.push(relay);
        await store.saveConfig(current);
        invalidateSnapshot(store);
        return jsonResponse(res, 201, { ok: true, id: relay.id });
      }

      if (pathname.startsWith('/api/relays/') && req.method === 'PUT' && pathname.endsWith('/token')) {
        const id = decodeURIComponent(pathname.slice('/api/relays/'.length, -'/token'.length));
        const current = await store.load();
        const relay = current.providers.relays.find((item) => item.id === id);
        if (!relay) return jsonResponse(res, 404, { error: '没有这个站点' });
        const body = await readBody(req);
        const token = stringField(body.token, 500);
        if (!token) throw new HttpError(400, '请填写令牌');
        await store.setSecret(relay.tokenRef, token);
        invalidateSnapshot(store);
        return jsonResponse(res, 200, { ok: true });
      }

      if (pathname.startsWith('/api/relays/') && req.method === 'DELETE') {
        const id = decodeURIComponent(pathname.slice('/api/relays/'.length));
        const current = await store.load();
        const index = current.providers.relays.findIndex((relay) => relay.id === id);
        if (index === -1) return jsonResponse(res, 404, { error: '没有这个站点' });
        const [removed] = current.providers.relays.splice(index, 1);
        await store.setSecret(removed.tokenRef, null);
        await store.saveConfig(current);
        invalidateSnapshot(store);
        return jsonResponse(res, 200, { ok: true });
      }

      if (pathname === '/api/opencode-go-key' && req.method === 'PUT') {
        const body = await readBody(req);
        const key = stringField(body.key, 500);
        if (!key) throw new HttpError(400, '请填写 Key');
        await store.setSecret('OPENCODE_GO_API_KEY', key);
        goOfficialEstimates.forget('default');
        invalidateSnapshot(store);
        return jsonResponse(res, 200, { ok: true });
      }

      if (pathname === '/api/opencode-go-key' && req.method === 'DELETE') {
        await store.setSecret('OPENCODE_GO_API_KEY', null);
        goOfficialEstimates.forget('default');
        invalidateSnapshot(store);
        return jsonResponse(res, 200, { ok: true });
      }

      if (pathname === '/api/opencode-go/subscriptions' && req.method === 'POST') {
        const current = await store.load();
        const body = await readBody(req);
        const name = stringField(body.name, 60) || 'OpenCode Go';
        const provider = stringField(body.provider, 60) || 'opencode-go';
        const key = stringField(body.key, 500);
        if (key && !isOpencodeGoKey(key)) {
          throw new HttpError(400, '这不是 OpenCode Go API Key：应以 oc_sk_ 开头（当前值像是模型名或路由名）。请到 opencode.ai 控制台重新复制。');
        }
        const subscriptions = Array.isArray(current.providers.opencodeGo.subscriptions)
          ? [...current.providers.opencodeGo.subscriptions]
          : [];
        const baseId =
          stringField(body.id, 60) ||
          provider.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
        const seed = baseId || `go-${Date.now().toString(36)}`;
        let id = seed;
        let n = 2;
        const keyRefFor = (subscriptionId) => `OPENCODE_GO_KEY_${subscriptionId.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`;
        while (subscriptions.some((sub) => sub.id === id || sub.keyRef === keyRefFor(id))) {
          id = `${seed}-${n++}`;
        }
        const keyRef = keyRefFor(id);
        subscriptions.push({ id, name, provider, keyRef });
        current.providers.opencodeGo.subscriptions = subscriptions;
        await store.saveConfig(current);
        if (key) await store.setSecret(keyRef, key);
        invalidateAllCaches(store);
        return jsonResponse(res, 201, { ok: true, id, keyRef });
      }

      const goSubMatch = pathname.match(/^\/api\/opencode-go\/subscriptions\/([^/]+)$/);
      if (goSubMatch && req.method === 'PUT') {
        const current = await store.load();
        const id = decodeURIComponent(goSubMatch[1]);
        const body = await readBody(req);
        const subscriptions = current.providers.opencodeGo.subscriptions || [];
        const sub = subscriptions.find((item) => item.id === id);
        if (!sub) return jsonResponse(res, 404, { error: '没有这个订阅' });
        const month = body.confirmedInactiveMonth;
        if (month !== undefined && month !== null && (typeof month !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(month))) {
          throw new HttpError(400, '未订阅月份须使用 YYYY-MM 格式');
        }
        const key = stringField(body.key, 500);
        if (key && !isOpencodeGoKey(key)) {
          throw new HttpError(400, '这不是 OpenCode Go API Key：应以 oc_sk_ 开头（当前值像是模型名或路由名）。请到 opencode.ai 控制台重新复制。');
        }
        if (body.name !== undefined) {
          const name = stringField(body.name, 60);
          if (name) sub.name = name;
        }
        if (body.provider !== undefined) {
          const provider = stringField(body.provider, 60);
          if (provider && provider !== sub.provider) {
            sub.provider = provider;
            delete sub.confirmedInactiveMonth;
          }
        }
        if (key || month === null) delete sub.confirmedInactiveMonth;
        if (typeof month === 'string') sub.confirmedInactiveMonth = month;
        await store.saveConfig(current);
        if (key) await store.setSecret(sub.keyRef, key);
        goOfficialEstimates.forget(id);
        invalidateAllCaches(store);
        return jsonResponse(res, 200, { ok: true });
      }

      if (goSubMatch && req.method === 'DELETE') {
        const current = await store.load();
        const id = decodeURIComponent(goSubMatch[1]);
        const subscriptions = current.providers.opencodeGo.subscriptions || [];
        const sub = subscriptions.find((item) => item.id === id);
        if (!sub) return jsonResponse(res, 404, { error: '没有这个订阅' });
        current.providers.opencodeGo.subscriptions = subscriptions.filter((item) => item.id !== id);
        await store.saveConfig(current);
        if (sub.keyRef) await store.setSecret(sub.keyRef, null);
        goOfficialEstimates.forget(id);
        invalidateAllCaches(store);
        return jsonResponse(res, 200, { ok: true });
      }

      if (pathname === '/api/deepseek-key' && req.method === 'PUT') {
        const body = await readBody(req);
        const key = stringField(body.key, 500);
        if (!key) throw new HttpError(400, '请填写 DeepSeek API Key');
        await store.setSecret('DEEPSEEK_API_KEY', key);
        invalidateSnapshot(store);
        return jsonResponse(res, 200, { ok: true });
      }

      if (pathname === '/api/deepseek-key' && req.method === 'DELETE') {
        await store.setSecret('DEEPSEEK_API_KEY', null);
        invalidateSnapshot(store);
        return jsonResponse(res, 200, { ok: true });
      }

      const dsRoute = pathname.match(/^\/api\/deepseek-platform-token(?:\/(primary|secondary))?$/);
      if (dsRoute && (req.method === 'PUT' || req.method === 'DELETE')) {
        const id = dsRoute[1] || 'primary';
        const slot = DEEPSEEK_ACCOUNTS.find((item) => item.id === id);
        if (store.hasEnvSecret(slot.ref)) throw new HttpError(409, '此账户由环境变量配置，请先移除环境变量。');
        const body = req.method === 'PUT' ? await readBody(req) : null;
        if (updatingDeepseek) throw new HttpError(409, '正在更新 DeepSeek 账户，请稍后重试。');
        updatingDeepseek = true;
        try {
          let token = null;
          let checked = null;
          if (req.method === 'PUT') {
            token = typeof body.token === 'string' ? body.token.trim() : '';
            if (!token || token.length > 2000 || /\s/.test(token) || /^sk-/i.test(token)) {
              throw new HttpError(400, '请填写平台 userToken，API Key 只能查询余额。');
            }
            const other = DEEPSEEK_ACCOUNTS.find((item) => item.id !== id);
            const otherToken = await store.getSecret(other.ref);
            if (otherToken === token) throw new HttpError(409, '两个账户不能使用同一登录态。');
            // 旧版单账户接口仍允许离线配置。新面板验证后再覆盖，失败保留原登录态。
            if (dsRoute[1] || otherToken) {
              const config = await store.load();
              if (config.providers.deepseekPlatform?.enabled === false) throw new HttpError(409, 'DeepSeek 平台已关闭。');
              checked = await queryDeepseekAccounts(store, { id, token });
              if (checked.accounts[1].status === 'duplicate') throw new HttpError(409, '两个登录态对应同一平台账户，请切换账户后重试。');
              const current = checked.accounts.find((item) => item.id === id);
              if (current.status === 'mismatch') throw new HttpError(409, current.error);
              if (!Number.isSafeInteger(current.provider?.tokens30d)) {
                throw new HttpError(422, '未能读取该账户的 API 用量。请检查登录态和网络后重试，原设置已保留。');
              }
            }
          }
          await store.setSecret(slot.ref, token);
          deepseekReads.delete(store);
          // 断开旧请求的缓存引用，防止清除登录态后又显示上次的余额。
          const lastGood = new Map(caches.get(store)?.lastGood);
          lastGood.delete(slot.providerId);
          caches.set(store, { lastGood, snapshot: null, failures: new Map() });
          quotaRefreshes.delete(store);
          invalidateAllCaches(store);
          let warning = null;
          if (checked) {
            try {
              const { deepseekArchive } = await syncUsageArchive(store, checked);
              warning = deepseekArchive.warning || null;
            } catch {
              warning = '登录态已保存，写入用量记录失败，请刷新重试。';
            }
          }
          return jsonResponse(res, 200, { ok: true, accountId: id, warning });
        } finally {
          updatingDeepseek = false;
        }
      }

      if (pathname === '/api/antigravity' && req.method === 'PUT') {
        const body = await readBody(req);
        if (typeof body.enabled !== 'boolean') {
          throw new HttpError(400, 'enabled 必须是布尔值');
        }
        const current = await store.load();
        current.providers.antigravity = {
          ...(current.providers.antigravity || {}),
          enabled: body.enabled
        };
        await store.saveConfig(current);
        invalidateAllCaches(store);
        return jsonResponse(res, 200, { ok: true, enabled: body.enabled });
      }

      if (pathname === '/api/antigravity/accounts' && req.method === 'GET') {
        const current = await store.load();
        const accounts = Array.isArray(current.providers.antigravity?.accounts)
          ? current.providers.antigravity.accounts
          : [];
        return jsonResponse(res, 200, { accounts });
      }

      if (pathname === '/api/antigravity/accounts' && req.method === 'POST') {
        const body = await readBody(req);
        const name = stringField(body.name, 60);
        if (!name) throw new HttpError(400, '请填写账号名称（1–60 字）');
        const emailRaw = body.email !== undefined && body.email !== null ? stringField(body.email, 160) : '';
        if (emailRaw && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailRaw)) {
          throw new HttpError(400, '邮箱格式不正确');
        }
        const planRaw = body.plan !== undefined && body.plan !== null ? stringField(body.plan, 60) : '';
        const current = await store.load();
        const accounts = Array.isArray(current.providers.antigravity?.accounts)
          ? [...current.providers.antigravity.accounts]
          : [];
        let id = 'ag-' + randomBytes(4).toString('hex');
        while (accounts.some((item) => item.id === id)) {
          id = 'ag-' + randomBytes(4).toString('hex');
        }
        const account = {
          id,
          name,
          email: emailRaw || null,
          plan: planRaw || null
        };
        accounts.push(account);
        current.providers.antigravity = {
          ...(current.providers.antigravity || { enabled: false }),
          accounts
        };
        await store.saveConfig(current);
        invalidateAllCaches(store);
        return jsonResponse(res, 201, { ok: true, id, account, accounts });
      }

      const agAccMatch = pathname.match(/^\/api\/antigravity\/accounts\/([^/]+)$/);
      if (agAccMatch && req.method === 'PUT') {
        const id = decodeURIComponent(agAccMatch[1]);
        const body = await readBody(req);
        const current = await store.load();
        const accounts = Array.isArray(current.providers.antigravity?.accounts)
          ? [...current.providers.antigravity.accounts]
          : [];
        const target = accounts.find((item) => item.id === id);
        if (!target) return jsonResponse(res, 404, { error: '没有这个账号' });
        if (body.name !== undefined) {
          const name = stringField(body.name, 60);
          if (!name) throw new HttpError(400, '请填写账号名称（1–60 字）');
          target.name = name;
        }
        if (body.email !== undefined) {
          const emailRaw = body.email === null ? '' : stringField(body.email, 160);
          if (emailRaw && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailRaw)) {
            throw new HttpError(400, '邮箱格式不正确');
          }
          target.email = emailRaw || null;
        }
        if (body.plan !== undefined) {
          const planRaw = body.plan === null ? '' : stringField(body.plan, 60);
          target.plan = planRaw || null;
        }
        current.providers.antigravity = {
          ...(current.providers.antigravity || { enabled: false }),
          accounts
        };
        await store.saveConfig(current);
        invalidateAllCaches(store);
        return jsonResponse(res, 200, { ok: true, account: target, accounts });
      }

      if (agAccMatch && req.method === 'DELETE') {
        const id = decodeURIComponent(agAccMatch[1]);
        const current = await store.load();
        const accounts = Array.isArray(current.providers.antigravity?.accounts)
          ? current.providers.antigravity.accounts
          : [];
        if (!accounts.some((item) => item.id === id)) {
          return jsonResponse(res, 404, { error: '没有这个账号' });
        }
        const next = accounts.filter((item) => item.id !== id);
        current.providers.antigravity = {
          ...(current.providers.antigravity || { enabled: false }),
          accounts: next
        };
        await store.saveConfig(current);
        invalidateAllCaches(store);
        return jsonResponse(res, 200, { ok: true, accounts: next });
      }

      if (pathname === '/api/gemini-web' && req.method === 'PUT') {
        const body = await readBody(req);
        const current = await store.load();
        const next = { ...(current.providers.geminiWeb || { enabled: false, plan: 'pro', limits: null, accounts: [] }) };
        if (body.enabled !== undefined) {
          if (typeof body.enabled !== 'boolean') throw new HttpError(400, 'enabled 必须是布尔值');
          next.enabled = body.enabled;
        }
        if (body.plan !== undefined) {
          const planKey = String(body.plan || '').trim().toLowerCase();
          if (!GEMINI_WEB_PLANS[planKey]) {
            throw new HttpError(400, 'plan 必须是：' + Object.keys(GEMINI_WEB_PLANS).join(' / '));
          }
          next.plan = planKey;
        }
        if (body.limits !== undefined) {
          if (body.limits === null) {
            next.limits = null;
          } else if (typeof body.limits === 'object' && !Array.isArray(body.limits)) {
            const custom = {};
            for (const bucket of GEMINI_WEB_BUCKETS) {
              if (body.limits[bucket] === undefined || body.limits[bucket] === null || body.limits[bucket] === '') continue;
              const n = Math.floor(Number(body.limits[bucket]));
              if (!Number.isFinite(n) || n <= 0 || n > 100000) {
                throw new HttpError(400, `限额 ${bucket} 必须是 1–100000 的整数`);
              }
              custom[bucket] = n;
            }
            next.limits = Object.keys(custom).length ? custom : null;
          } else {
            throw new HttpError(400, 'limits 必须是对象或 null');
          }
        }
        current.providers.geminiWeb = next;
        await store.saveConfig(current);
        invalidateAllCaches(store);
        return jsonResponse(res, 200, {
          ok: true,
          enabled: next.enabled,
          plan: next.plan,
          limits: resolveGeminiWebLimits(next.plan, next.limits)
        });
      }

      if (pathname === '/api/gemini-web/accounts' && req.method === 'GET') {
        const current = await store.load();
        return jsonResponse(res, 200, { accounts: normalizeGeminiWebAccounts(current.providers.geminiWeb) });
      }

      if (pathname === '/api/gemini-web/accounts' && req.method === 'POST') {
        const body = await readBody(req);
        const name = stringField(body.name, 60);
        if (!name) throw new HttpError(400, '请填写账号名称（1–60 字）');
        const current = await store.load();
        const gwCfg = { ...(current.providers.geminiWeb || { enabled: false, plan: 'pro', limits: null, accounts: [] }) };
        const existingNormalized = normalizeGeminiWebAccounts(gwCfg);
        const usedIndices = new Set(existingNormalized.map((item) => item.authIndex));
        let authIndex;
        if (body.authIndex === undefined || body.authIndex === null || body.authIndex === '') {
          authIndex = 1;
          while (usedIndices.has(authIndex) && authIndex <= 99) authIndex += 1;
        } else {
          authIndex = Number(body.authIndex);
        }
        if (!Number.isInteger(authIndex) || authIndex < 0 || authIndex > 99) {
          throw new HttpError(400, 'authIndex 必须是 0–99 的整数');
        }
        if (usedIndices.has(authIndex)) {
          return jsonResponse(res, 409, { error: `authIndex ${authIndex} 已被其他账号占用` });
        }
        const planKey = body.plan !== undefined ? String(body.plan || '').trim().toLowerCase() : 'pro';
        if (!GEMINI_WEB_PLANS[planKey]) {
          throw new HttpError(400, 'plan 必须是：' + Object.keys(GEMINI_WEB_PLANS).join(' / '));
        }
        let customLimits = null;
        if (body.limits !== undefined && body.limits !== null) {
          if (typeof body.limits !== 'object' || Array.isArray(body.limits)) {
            throw new HttpError(400, 'limits 必须是对象或 null');
          }
          const custom = {};
          for (const bucket of GEMINI_WEB_BUCKETS) {
            if (body.limits[bucket] === undefined || body.limits[bucket] === null || body.limits[bucket] === '') continue;
            const n = Math.floor(Number(body.limits[bucket]));
            if (!Number.isFinite(n) || n <= 0 || n > 100000) {
              throw new HttpError(400, `限额 ${bucket} 必须是 1–100000 的整数`);
            }
            custom[bucket] = n;
          }
          customLimits = Object.keys(custom).length ? custom : null;
        }
        const rawList = Array.isArray(gwCfg.accounts) ? [...gwCfg.accounts] : [];
        let id = 'gw-' + randomBytes(4).toString('hex');
        while (rawList.some((item) => item.id === id) || id === 'default') {
          id = 'gw-' + randomBytes(4).toString('hex');
        }
        rawList.push({ id, name, authIndex, plan: planKey, limits: customLimits });
        gwCfg.accounts = rawList;
        current.providers.geminiWeb = gwCfg;
        await store.saveConfig(current);
        invalidateAllCaches(store);
        const accounts = normalizeGeminiWebAccounts(gwCfg);
        const account = accounts.find((item) => item.id === id);
        return jsonResponse(res, 201, { ok: true, id, account, accounts });
      }

      const gwAccMatch = pathname.match(/^\/api\/gemini-web\/accounts\/([^/]+)$/);
      if (gwAccMatch && req.method === 'PUT') {
        const id = decodeURIComponent(gwAccMatch[1]);
        const body = await readBody(req);
        const current = await store.load();
        const gwCfg = { ...(current.providers.geminiWeb || { enabled: false, plan: 'pro', limits: null, accounts: [] }) };
        const normalized = normalizeGeminiWebAccounts(gwCfg);
        const existingNorm = normalized.find((item) => item.id === id);
        if (!existingNorm) return jsonResponse(res, 404, { error: '没有这个账号' });
        const rawList = Array.isArray(gwCfg.accounts) ? gwCfg.accounts.map((item) => ({ ...item })) : [];
        let entry = rawList.find((item) => item.id === id);
        if (!entry) {
          if (id !== 'default') return jsonResponse(res, 404, { error: '没有这个账号' });
          entry = {
            id: 'default',
            name: existingNorm.name,
            authIndex: 0,
            plan: gwCfg.plan || 'pro',
            limits: gwCfg.limits || null
          };
          rawList.unshift(entry);
        }
        if (body.name !== undefined) {
          const name = stringField(body.name, 60);
          if (!name) throw new HttpError(400, '请填写账号名称（1–60 字）');
          entry.name = name;
        }
        if (body.authIndex !== undefined) {
          const nextIdx = Number(body.authIndex);
          if (!Number.isInteger(nextIdx) || nextIdx < 0 || nextIdx > 99) {
            throw new HttpError(400, 'authIndex 必须是 0–99 的整数');
          }
          if (id === 'default' && nextIdx !== 0) {
            throw new HttpError(400, '主账号的 authIndex 必须为 0');
          }
          if (normalized.some((item) => item.id !== id && item.authIndex === nextIdx)) {
            return jsonResponse(res, 409, { error: `authIndex ${nextIdx} 已被其他账号占用` });
          }
          entry.authIndex = nextIdx;
        }
        if (body.plan !== undefined) {
          const planKey = String(body.plan || '').trim().toLowerCase();
          if (!GEMINI_WEB_PLANS[planKey]) {
            throw new HttpError(400, 'plan 必须是：' + Object.keys(GEMINI_WEB_PLANS).join(' / '));
          }
          entry.plan = planKey;
          if (id === 'default') gwCfg.plan = planKey;
        }
        if (body.limits !== undefined) {
          if (body.limits === null) {
            entry.limits = null;
            if (id === 'default') gwCfg.limits = null;
          } else if (typeof body.limits === 'object' && !Array.isArray(body.limits)) {
            const custom = {};
            for (const bucket of GEMINI_WEB_BUCKETS) {
              if (body.limits[bucket] === undefined || body.limits[bucket] === null || body.limits[bucket] === '') continue;
              const n = Math.floor(Number(body.limits[bucket]));
              if (!Number.isFinite(n) || n <= 0 || n > 100000) {
                throw new HttpError(400, `限额 ${bucket} 必须是 1–100000 的整数`);
              }
              custom[bucket] = n;
            }
            entry.limits = Object.keys(custom).length ? custom : null;
            if (id === 'default') gwCfg.limits = entry.limits;
          } else {
            throw new HttpError(400, 'limits 必须是对象或 null');
          }
        }
        gwCfg.accounts = rawList;
        current.providers.geminiWeb = gwCfg;
        await store.saveConfig(current);
        invalidateAllCaches(store);
        const accounts = normalizeGeminiWebAccounts(gwCfg);
        return jsonResponse(res, 200, { ok: true, account: accounts.find((item) => item.id === id), accounts });
      }

      if (gwAccMatch && req.method === 'DELETE') {
        const id = decodeURIComponent(gwAccMatch[1]);
        if (id === 'default') throw new HttpError(400, '主账号不可删除');
        const current = await store.load();
        const gwCfg = { ...(current.providers.geminiWeb || { enabled: false, plan: 'pro', limits: null, accounts: [] }) };
        const rawList = Array.isArray(gwCfg.accounts) ? gwCfg.accounts : [];
        if (!rawList.some((item) => item.id === id)) {
          return jsonResponse(res, 404, { error: '没有这个账号' });
        }
        gwCfg.accounts = rawList.filter((item) => item.id !== id);
        current.providers.geminiWeb = gwCfg;
        await store.saveConfig(current);
        invalidateAllCaches(store);
        return jsonResponse(res, 200, { ok: true, accounts: normalizeGeminiWebAccounts(gwCfg) });
      }

      if (pathname === '/api/gemini-web/sync' && req.method === 'POST') {
        const body = await readBody(req);
        const current = await store.load();
        if (current.providers.geminiWeb?.enabled !== true) throw new HttpError(409, '请先启用 Gemini 网页端');
        const targetAccountId = resolveGeminiWebAccountId(current.providers.geminiWeb, body);
        if (!targetAccountId) throw new HttpError(400, '请核对 Gemini 网页端账号及其索引');
        if (Object.hasOwn(body, 'official')) {
          const allowedOfficialKeys = new Set(['official', 'accountId', 'authIndex']);
          if (Object.keys(body).some((k) => !allowedOfficialKeys.has(k))) {
            throw new HttpError(400, '官网余量与本地记账请分别提交');
          }
          const result = await saveGeminiOfficial(
            store.dataDir,
            body.official,
            geminiSyncAuthed ? 'userscript' : 'paste',
            Date.now(),
            targetAccountId
          );
          if (!result) throw new HttpError(400, '官网窗口无效或已过期，请刷新用量页');
          if (result.updated) invalidateSnapshot(store);
          return jsonResponse(res, 200, { ok: true, ...result });
        }
        const mode = ['delta', 'set', 'reset'].includes(body.mode) ? body.mode : 'delta';
        const source = geminiSyncAuthed ? 'userscript' : body.source === 'userscript' ? 'userscript' : 'manual';
        const result = await recordGeminiWebUsage(store.dataDir, {
          accountId: targetAccountId,
          date: typeof body.date === 'string' ? body.date : null,
          prompts: body.prompts ?? 0,
          deepResearch: body.deepResearch ?? 0,
          images: body.images ?? 0,
          tokens: body.tokens ?? 0,
          mode,
          source,
          eventId: typeof body.eventId === 'string' ? body.eventId : null
        });
        if (!result.duplicate && result.day.tokens > 0) {
          const aggregated = await collectGeminiWebUsage(store.dataDir, current.providers.geminiWeb);
          const dayTotal = aggregated.daily.get(result.date) || result.day.tokens;
          await syncUsageArchive(store, null, null, new Map([[result.date, dayTotal]]));
        }
        invalidateAllCaches(store);
        return jsonResponse(res, 200, {
          ok: true,
          accountId: result.accountId,
          date: result.date,
          duplicate: result.duplicate,
          day: result.day
        });
      }

      if (pathname === '/api/gemini-web/sync-cdp' && req.method === 'POST') {
        const body = await readBody(req);
        const current = await store.load();
        if (current.providers.geminiWeb?.enabled !== true) {
          throw new HttpError(409, '请先启用 Gemini 网页端');
        }
        const portRaw = body.port === undefined || body.port === null || body.port === '' ? 9223 : Number(body.port);
        if (!Number.isInteger(portRaw) || portRaw < 1024 || portRaw > 65535) {
          throw new HttpError(400, 'CDP 端口必须是 1024–65535 的整数');
        }
        const accounts = normalizeGeminiWebAccounts(current.providers.geminiWeb);
        const targetAccountId = resolveGeminiWebAccountId(current.providers.geminiWeb, body);
        const targetAccount = accounts.find((a) => a.id === targetAccountId);
        if (!targetAccount) throw new HttpError(400, '请核对 Gemini 网页端账号及其索引');
        const authIndex = Number.isInteger(targetAccount.authIndex) ? targetAccount.authIndex : 0;
        const flightKey = `${portRaw}:${authIndex}`;
        let task = geminiCdpInFlight.get(flightKey);
        if (!task) {
          task = Promise.resolve()
            .then(() => fetchGeminiOfficialViaCdpImpl({ port: portRaw, authIndex }))
            .finally(() => {
              geminiCdpInFlight.delete(flightKey);
            });
          geminiCdpInFlight.set(flightKey, task);
        }
        const cdpResult = await task;
        if (!cdpResult?.ok) {
          return jsonResponse(res, 200, {
            ok: false,
            reason: typeof cdpResult?.reason === 'string' ? cdpResult.reason : 'cdp_unavailable',
            error: typeof cdpResult?.error === 'string' ? cdpResult.error : '无法连接本机 Edge 调试端口',
            accountId: targetAccount.id
          });
        }
        const saved = await saveGeminiOfficial(store.dataDir, cdpResult.official, 'cdp', Date.now(), targetAccount.id);
        if (!saved) {
          return jsonResponse(res, 200, {
            ok: false,
            reason: 'parse_empty',
            error: '官网窗口无效或已过期',
            accountId: targetAccount.id
          });
        }
        cdpAutoCooldown.delete(flightKey);
        if (saved.updated) invalidateSnapshot(store);
        return jsonResponse(res, 200, {
          ok: true,
          accountId: targetAccount.id,
          updated: saved.updated,
          official: saved.official
        });
      }

      if (pathname === '/api/gemini-web/userscript.user.js' && req.method === 'GET') {
        const token = await ensureGeminiWebSyncToken(store);
        const script = buildGeminiWebUserscript({ port: boundPort, syncToken: token });
        res.writeHead(200, {
          'Content-Type': 'text/javascript; charset=utf-8',
          'Content-Disposition': 'attachment; filename="quota-board-gemini-web.user.js"',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          'Cross-Origin-Resource-Policy': 'same-origin',
          'Referrer-Policy': 'no-referrer'
        });
        res.end(script);
        return;
      }

      if (pathname.startsWith('/api/')) {
        // P2/P3：已知路由 + 错误方法 → 405 + Allow；未知路径仍是 404。
        const allow = allowedMethodsFor(pathname);
        if (allow.length) {
          return jsonResponse(
            res,
            405,
            { error: `方法不允许：${req.method}（该接口只支持 ${allow.join(', ')}）` },
            { Allow: allow.join(', ') }
          );
        }
        return jsonResponse(res, 404, { error: '接口不存在' });
      }

      return await serveStatic(req, res, pathname);
    } catch (err) {
      if (err instanceof HttpError) {
        const payload = err.details ? { error: err.message, details: err.details } : { error: err.message };
        return jsonResponse(res, err.status >= 400 ? err.status : 500, payload);
      }
      // F1：配置原子写失败 → 可读状态码/文案（message 只含文件名与系统错误码，不含令牌）。
      if (err instanceof ConfigWriteError || (err && err.name === 'ConfigWriteError')) {
        const status = Number.isFinite(err.status) && err.status >= 400 ? err.status : 500;
        console.error('[quota-board] 配置写入失败:', err.message);
        return jsonResponse(res, status, { error: err.message || '配置写入失败' });
      }
      // F4：历史存档写/备份失败 → 500 + 可读文案（不回显绝对路径）。
      if (err && (err.code === 'HISTORY_WRITE_FAILED' || err.code === 'HISTORY_BACKUP_FAILED')) {
        console.error('[quota-board] 历史存档操作失败:', err.code);
        return jsonResponse(res, 500, {
          error:
            err.code === 'HISTORY_BACKUP_FAILED'
              ? '历史存档损坏且无法备份，已放弃写入（原文件未覆盖）'
              : '历史存档写入失败（磁盘或权限问题），本次操作未生效'
        });
      }
      console.error('[quota-board] 请求处理失败');
      return jsonResponse(res, 500, { error: '服务器内部错误' });
    }
  });

  // 服务就绪后再挂后台归档，并把它挂到 server.close 上（关闭时自动清理）
  startDailyArchiver();
  server.once('close', () => {
    if (archiverKick) clearTimeout(archiverKick);
    if (archiverTimer) clearInterval(archiverTimer);
    if (codexDeviceLoginDispose) {
      try {
        codexDeviceLoginDispose(store);
      } catch {
        /* 清理失败不影响关闭 */
      }
    }
  });

  return { server, store, port };
}

export async function startServer({
  dataDir,
  env = process.env,
  fetchGeminiOfficialViaCdpImpl = fetchGeminiOfficialViaCdp,
  enableAutoCdp = env.QUOTA_BOARD_DISABLE_ARCHIVER !== '1' && env.QUOTA_BOARD_DISABLE_CDP_AUTO !== '1'
} = {}) {
  const app = await createApp({ dataDir, env, fetchGeminiOfficialViaCdpImpl, enableAutoCdp });
  await new Promise((resolve, reject) => {
    app.server.once('error', reject);
    app.server.listen(app.port, '127.0.0.1', resolve);
  });
  const address = app.server.address();
  return {
    ...app,
    port: address.port,
    url: `http://127.0.0.1:${address.port}`,
    close: () =>
      new Promise((resolve, reject) => {
        app.server.close((err) => (err ? reject(err) : resolve()));
      })
  };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const start = async () => {
    // 检测到系统代理时由带 NODE_USE_ENV_PROXY=1 的子进程接管端口，父进程直接退出
    if (await ensureProxy()) return;
    const argPort = process.argv.indexOf('--port');
    const env = { ...process.env };
    if (argPort > -1 && process.argv[argPort + 1]) env.PORT = process.argv[argPort + 1];
    const app = await startServer({ env });
    console.log(`额度面板已启动：${app.url}`);
    console.log('仅监听 127.0.0.1，按 Ctrl+C 停止。');
  };
  start().catch((err) => {
    console.error(err?.code === 'EADDRINUSE' ? '启动失败，端口已被占用。' : '启动失败，请检查端口、代理配置和目录权限。');
    process.exitCode = 1;
  });
}
