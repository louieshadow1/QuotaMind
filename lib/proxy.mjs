/**
 * 代理判定与展示的纯函数（零依赖）。
 *
 * 为什么单独成模块：
 * - Windows 的「系统代理」是两个独立值：ProxyEnable（开关）与 ProxyServer（地址）。
 *   只看 ProxyServer 会在用户关闭系统代理后仍然强制走代理，而代理软件常驻时端口仍在监听，
 *   结果就是所有上游请求经代理失败（ECONNRESET / 连接超时），面板只显示「网络连接失败」。
 * - 连接探测只需要主机和端口。面板和日志不输出代理地址、账号或密码。
 */

/** 解析 reg query 输出的 ProxyEnable / ProxyServer（任一缺失返回 null）。 */
export function parseWinInetProxy(regText) {
  const text = typeof regText === 'string' ? regText : '';
  const lines = text.split(/\r?\n/);
  const enableLine = lines.find((line) => /^\s*ProxyEnable\s+REG_DWORD\s+/i.test(line));
  const serverLine = lines.find((line) => /^\s*ProxyServer\s+REG_SZ\s+/i.test(line));
  const enable = enableLine ? Number(enableLine.replace(/^[\s\S]*?REG_DWORD\s+/i, '').trim()) : null;
  const server = serverLine ? serverLine.replace(/^[\s\S]*?REG_SZ\s+/i, '').trim() : null;
  return {
    enable: Number.isFinite(enable) ? enable : null,
    server: server || null
  };
}

/** 从 ProxyServer 原始值里取一个可用地址：优先 https=，其次 http=，最后第一个。 */
export function pickProxyAddress(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const parts = raw.split(';').map((item) => item.trim()).filter(Boolean);
  const https = parts.find((item) => /^https=/i.test(item));
  const http = parts.find((item) => /^http=/i.test(item));
  const value = (https ? https.slice('https='.length) : '') || (http ? http.slice('http='.length) : '') || parts[0];
  if (!value || /^socks=/i.test(value)) return null;
  const clean = value.replace(/^[a-z]+=/i, '');
  if (!clean) return null;
  return /^https?:\/\//i.test(clean) ? clean : `http://${clean}`;
}

/**
 * 决定是否使用 Windows 系统代理。
 * enable === 0 明确表示用户关闭了系统代理 → 返回 null（直连）。
 * enable 读不到（老系统/权限）时退回旧行为：有地址就用。
 */
export function resolveWinInetProxy({ enable, server }) {
  if (enable === 0) return null;
  return pickProxyAddress(server);
}

/** 仅供内部连接探测。解析失败时丢弃输入，避免误用带凭据的原始地址。 */
export function maskProxyUrl(url) {
  if (typeof url !== 'string' || !url.trim()) return '';
  try {
    const parsed = new URL(/^[a-z]+:\/\//i.test(url) ? url : `http://${url}`);
    return `${parsed.hostname}:${parsed.port || (parsed.protocol === 'https:' ? '443' : '80')}`;
  } catch {
    return '';
  }
}
/** NO_PROXY 基础项：本机永远直连。 */
export const BASE_NO_PROXY = ['127.0.0.1', 'localhost', '::1'];

/**
 * 默认直连旁路：这些上游走代理会不稳定（同域多连接被重置），直连反而更快更稳。
 * 可用 config.proxyBypass 覆盖（域名后缀匹配，与 NO_PROXY 语义一致）。
 */
export const DEFAULT_PROXY_BYPASS = ['opencode.ai'];

/** 归一化用户填写的旁路列表：字符串（逗号/空格分隔）或数组，去掉协议与路径，只留主机后缀。 */
export function normalizeBypassList(value) {
  const items = Array.isArray(value)
    ? value
    : typeof value === 'string'
      ? value.split(/[,\s]+/)
      : [];
  const out = [];
  for (const item of items) {
    if (typeof item !== 'string') continue;
    let host = item.trim().toLowerCase();
    if (!host) continue;
    host = host.replace(/^[a-z]+:\/\//, '').replace(/\/.*$/, '').replace(/^\*?\.?/, '');
    if (host && !out.includes(host)) out.push(host);
  }
  return out;
}

/** 组装 NO_PROXY：本机 + 旁路列表（去重、保序）。 */
export function buildNoProxy(bypass, base = BASE_NO_PROXY) {
  const list = [...base];
  for (const host of normalizeBypassList(bypass)) {
    if (!list.includes(host)) list.push(host);
  }
  return list.join(',');
}

/** 当前环境是否已启用 Node 的 fetch 代理（EnvHttpProxyAgent）。 */
export function envProxyEnabled(env = process.env) {
  return env.NODE_USE_ENV_PROXY === '1' || env.NODE_USE_ENV_PROXY === 'true';
}
/**
 * 代理决策（纯函数，便于测试）：server 负责提供探测结果，这里只做判定。
 *
 * 规则：
 * - config.proxy 是具体地址 → 用它；显式空串 → 直连（由调用方在更早处短路）。
 * - 系统代理开关明确打开（enable === 1）→ 用系统代理地址。
 * - 开关关闭/读不到：代理软件在监听端口且直连 chatgpt 不通 → 仍用代理；
 *   直连能通就直连，避免多余一跳。
 * 任何情况下都返回 noProxy，把「直连更稳」的域名排除在代理外。
 */
export function decideProxyPlan({ setting, winInet, bypass, proxyPortReachable, directReachableOk }) {
  const noProxy = buildNoProxy(bypass);
  if (typeof setting === 'string' && setting && setting !== 'auto') {
    return { action: 'proxy', proxy: setting, noProxy };
  }
  // 注意：这里不因「开关关闭」直接丢弃地址——开关关闭时仍要知道代理端口在不在跑，
  // 才能判断 chatgpt 直连不通时是否可以借道代理。是否真的走代理由下面的规则决定。
  const candidate = pickProxyAddress(winInet && winInet.server);
  if (!candidate) return { action: 'direct', reason: 'no-proxy-address' };
  if (winInet && winInet.enable === 1) return { action: 'proxy', proxy: candidate, noProxy, reason: 'system-proxy-on' };
  if (!proxyPortReachable) return { action: 'direct', reason: 'proxy-port-closed' };
  if (directReachableOk) return { action: 'direct', reason: 'direct-works' };
  return { action: 'proxy', proxy: candidate, noProxy, reason: 'direct-fails' };
}
