import { parseGeminiUsage } from '../public/gemini-quota.js';

// Only read text on the requested account's Gemini usage page, including after redirects.
function usagePage(authIndex) {
  const here = new URL(location.href);
  const path = here.pathname.replace(/\/$/, '');
  const correctPage = path === '/u/' + authIndex + '/usage' || (authIndex === 0 && path === '/usage');
  const index = here.searchParams.get('authuser');
  const allowed = here.origin === 'https://gemini.google.com' && correctPage &&
    (index === null || index === String(authIndex));
  const text = allowed ? (document.querySelector('main, [role="main"]') || document.body)?.innerText : '';
  return JSON.stringify({ href: here.origin + path, allowed, text: text || '' });
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

function isValidLoopbackWsUrl(raw) {
  if (typeof raw !== 'string' || !raw) return false;
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') return false;
  return LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
}

function isLoginRedirect(href) {
  if (typeof href !== 'string' || !href) return false;
  try {
    const parsed = new URL(href);
    const host = parsed.hostname.toLowerCase();
    if (host === 'accounts.google.com') return true;
    return /\/signin(?:\/|$)/i.test(parsed.pathname);
  } catch {
    return /^https?:\/\/accounts\.google\.com(?:\/|$)|\/signin(?:[/?#]|$)/i.test(href);
  }
}

function decodeWsMessage(data) {
  if (typeof data === 'string') return data;
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf8');
  if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('utf8');
  return String(data ?? '');
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
}

function createCdpSession(ws) {
  let nextId = 1;
  let opened = ws.readyState === 1;
  let closed = false;
  const pending = new Map();

  const rejectAll = (err) => {
    for (const [id, entry] of pending) {
      clearTimeout(entry.timer);
      entry.reject(err);
      pending.delete(id);
    }
  };

  const onMessage = (event) => {
    let msg;
    try {
      msg = JSON.parse(decodeWsMessage(event?.data ?? event));
    } catch {
      return;
    }
    if (!msg || typeof msg.id !== 'number') return;
    const entry = pending.get(msg.id);
    if (!entry) return;
    pending.delete(msg.id);
    clearTimeout(entry.timer);
    if (msg.error) {
      entry.reject(new Error('cdp_command_failed'));
    } else {
      entry.resolve(msg.result);
    }
  };

  const onClose = () => {
    closed = true;
    opened = false;
    rejectAll(new Error('cdp_closed'));
  };

  const onError = () => {
    if (!opened) {
      closed = true;
      rejectAll(new Error('cdp_connect_failed'));
    }
  };

  ws.addEventListener('message', onMessage);
  ws.addEventListener('close', onClose);
  ws.addEventListener('error', onError);

  const waitOpen = (timeoutMs) =>
    new Promise((resolve, reject) => {
      if (ws.readyState === 1) {
        opened = true;
        resolve();
        return;
      }
      if (closed || ws.readyState === 3) {
        reject(new Error('cdp_connect_failed'));
        return;
      }
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error('cdp_timeout'));
      }, Math.max(100, timeoutMs));
      const cleanup = () => {
        clearTimeout(timer);
        ws.removeEventListener('open', handleOpen);
        ws.removeEventListener('error', handleError);
        ws.removeEventListener('close', handleClose);
      };
      const handleOpen = () => {
        opened = true;
        cleanup();
        resolve();
      };
      const handleError = () => {
        closed = true;
        cleanup();
        reject(new Error('cdp_connect_failed'));
      };
      const handleClose = () => {
        closed = true;
        cleanup();
        reject(new Error('cdp_closed'));
      };
      ws.addEventListener('open', handleOpen);
      ws.addEventListener('error', handleError);
      ws.addEventListener('close', handleClose);
    });

  const send = (method, params = {}, sessionId = undefined, timeoutMs = 5000) =>
    new Promise((resolve, reject) => {
      if (closed || !opened) {
        reject(new Error('cdp_closed'));
        return;
      }
      const id = nextId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error('cdp_timeout'));
      }, Math.max(100, timeoutMs));
      pending.set(id, { resolve, reject, timer });
      try {
        const payload = sessionId ? { id, method, params, sessionId } : { id, method, params };
        ws.send(JSON.stringify(payload));
      } catch {
        pending.delete(id);
        clearTimeout(timer);
        reject(new Error('cdp_send_failed'));
      }
    });

  const dispose = () => {
    rejectAll(new Error('cdp_closed'));
    try {
      ws.removeEventListener('message', onMessage);
      ws.removeEventListener('close', onClose);
      ws.removeEventListener('error', onError);
    } catch {
      /* ignore listener cleanup errors */
    }
    try {
      ws.close();
    } catch {
      /* ignore close errors */
    }
  };

  return { waitOpen, send, dispose, isOpen: () => opened && !closed };
}

export async function fetchGeminiOfficialViaCdp({
  port = 9223,
  authIndex = 0,
  timeoutMs = 15000,
  pollIntervalMs = 500,
  fetchImpl = fetch,
  WebSocketImpl = globalThis.WebSocket,
  now = () => Date.now()
} = {}) {
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    return { ok: false, reason: 'invalid_params', error: 'CDP 端口必须是 1024–65535 的整数' };
  }
  if (!Number.isInteger(authIndex) || authIndex < 0 || authIndex > 99) {
    return { ok: false, reason: 'invalid_params', error: '账号序号必须是 0–99 的整数' };
  }

  if (typeof WebSocketImpl !== 'function') {
    return { ok: false, reason: 'cdp_unavailable', error: '当前 Node.js 未提供 WebSocket，请粘贴官网用量或使用同步脚本' };
  }

  const totalTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 15000;
  const interval = Number.isFinite(pollIntervalMs) && pollIntervalMs >= 0 ? pollIntervalMs : 500;
  const deadline = Date.now() + totalTimeout;
  const remaining = () => Math.max(0, deadline - Date.now());

  let wsUrl;
  try {
    const controller = new AbortController();
    const fetchTimer = setTimeout(() => controller.abort(), Math.min(3000, totalTimeout));
    try {
      const resp = await fetchImpl(`http://127.0.0.1:${port}/json/version`, { signal: controller.signal, redirect: 'error' });
      if (!resp || !resp.ok) {
        return { ok: false, reason: 'cdp_unavailable', error: '无法连接本机 Edge 调试端口' };
      }
      const info = await resp.json();
      wsUrl = info?.webSocketDebuggerUrl;
    } finally {
      clearTimeout(fetchTimer);
    }
  } catch {
    return { ok: false, reason: 'cdp_unavailable', error: '无法连接本机 Edge 调试端口，请确认已开启远程调试' };
  }

  if (!isValidLoopbackWsUrl(wsUrl)) {
    return { ok: false, reason: 'cdp_unavailable', error: '拒绝连接非本机回环的调试地址' };
  }

  let ws;
  let session;
  let targetId = null;

  try {
    ws = new WebSocketImpl(wsUrl);
    session = createCdpSession(ws);
    await session.waitOpen(Math.min(4000, Math.max(200, remaining())));

    const targetUrl =
      authIndex > 0 ? `https://gemini.google.com/u/${authIndex}/usage` : 'https://gemini.google.com/usage';
    const created = await session.send(
      'Target.createTarget',
      { url: targetUrl, background: true },
      undefined,
      Math.min(5000, Math.max(200, remaining()))
    );
    targetId = created?.targetId || null;
    if (!targetId) {
      return { ok: false, reason: 'cdp_unavailable', error: '无法创建后台检测标签页' };
    }

    const attached = await session.send(
      'Target.attachToTarget',
      { targetId, flatten: true },
      undefined,
      Math.min(5000, Math.max(200, remaining()))
    );
    const sessionId = attached?.sessionId;
    if (!sessionId) {
      return { ok: false, reason: 'cdp_unavailable', error: '无法附着到后台检测标签页' };
    }

    while (remaining() > 0) {
      const evaluated = await session.send(
        'Runtime.evaluate',
        { expression: '(' + usagePage.toString() + ')(' + authIndex + ')', returnByValue: true },
        sessionId,
        Math.min(4000, Math.max(200, remaining()))
      );
      const rawValue = evaluated?.result?.value;
      if (typeof rawValue === 'string' && rawValue) {
        let page = null;
        try {
          page = JSON.parse(rawValue);
        } catch {
          page = null;
        }
        if (page && typeof page === 'object') {
          if (isLoginRedirect(page.href)) {
            return {
              ok: false,
              reason: 'login_required',
              error: '请先在 Edge 中登录 Google 账号后重试'
            };
          }
          if (page.allowed === false || ![targetUrl, ...(authIndex === 0 ? ['https://gemini.google.com/u/0/usage'] : [])].includes(page.href)) {
            return { ok: false, reason: 'account_mismatch', error: '未打开对应账号的 Gemini 用量页，请确认账号索引' };
          }
          const official = parseGeminiUsage(page.text || '', now());
          if (official && (official.fiveHour || official.weekly)) {
            return { ok: true, official };
          }
        }
      }
      const waitMs = Math.min(interval, remaining());
      if (waitMs <= 0) break;
      await delay(waitMs);
    }

    return { ok: false, reason: 'parse_empty', error: '未能在官网用量页识别到 5 小时或每周额度' };
  } catch (err) {
    if (err?.message === 'cdp_timeout') {
      return { ok: false, reason: 'timeout', error: '等待 Edge 调试接口响应超时' };
    }
    return { ok: false, reason: 'cdp_unavailable', error: '本机 Edge 调试会话中断，请重试' };
  } finally {
    if (targetId && session?.isOpen()) {
      try {
        await session.send('Target.closeTarget', { targetId }, undefined, 2000);
      } catch {
        /* ignore close errors */
      }
    }
    if (session) {
      session.dispose();
    } else if (ws) {
      try {
        ws.close();
      } catch {
        /* ignore close errors */
      }
    }
  }
}
