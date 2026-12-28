import os from 'node:os';
import { Worker, isMainThread, parentPort } from 'node:worker_threads';
import { collectOpencodeModelUsage } from './opencode-model-usage.mjs';
import { uniqueGoSubscription } from './claw-go.mjs';
import { collectDshDaily, collectDshUsage } from './usage.mjs';

const UNAVAILABLE = { status: 'unavailable', partial: false, providers: [] };
const REFRESH_MS = 120_000;
const SCAN_TIMEOUT_MS = 90_000;
let worker;
let cached;
let pending;

// The last route of a session cannot identify individual messages after a switch.
// Include a projection only when no raw journal exists for that session.
async function collectLocalGo(home, skipSessions) {
  const result = await collectOpencodeModelUsage({ home, skipSessions, accounting: true });
  if (result.status !== 'ok') return result;
  const { byProvider, days, journalSessions } = result.accounting;
  const skip = new Set([...journalSessions, ...(skipSessions || [])]);
  const [dsh, daily] = await Promise.all([
    collectDshUsage({ home, skipSessions: skip, legacyOnly: true }),
    collectDshDaily({ home, skipSessions: skip, legacyOnly: true })
  ]);
  for (const usage of byProvider.values()) usage.sessions = usage.sessions.size;
  for (const [provider, projected] of Object.entries(dsh.opencodeGo.providers)) {
    if (!projected.tokens.total) continue;
    const usage = byProvider.get(provider) || { tokens: {}, sessions: 0 };
    usage.sessions += projected.sessions;
    usage.legacyTokens = projected.tokens.total;
    for (const [key, n] of Object.entries(projected.tokens)) usage.tokens[key] = (usage.tokens[key] || 0) + n;
    byProvider.set(provider, usage);
    let model = result.providers.find(row => row.provider === provider);
    if (!model) {
      model = { provider, totalTokens: 0, unknownTokens: 0, models: [] };
      result.providers.push(model);
    }
    model.totalTokens += projected.tokens.total;
    model.unknownTokens += projected.tokens.total;
  }
  for (const [date, row] of daily) {
    for (const [provider, n] of Object.entries(row.opencodeByProvider)) {
      if (!days.has(date)) days.set(date, new Map());
      const entry = days.get(date);
      entry.set(provider, (entry.get(provider) || 0) + n);
    }
  }
  delete result.accounting.journalSessions;
  return result;
}

if (!isMainThread) {
  parentPort?.on('message', async ({ home, skipSessions }) => {
    let result;
    try {
      result = await collectLocalGo(home, skipSessions);
    } catch {
      result = UNAVAILABLE;
    }
    parentPort.postMessage(result);
  });
}

function scanInWorker(home, skipSessions) {
  if (!worker) {
    worker = new Worker(new URL(import.meta.url));
    const createdWorker = worker;
    createdWorker.on('error', () => {});
    createdWorker.on('exit', () => {
      if (worker === createdWorker) worker = undefined;
    });
  }
  const active = worker;
  active.ref();
  return new Promise((resolve) => {
    const finish = (result) => {
      clearTimeout(timeout);
      active.off('message', finish);
      active.off('exit', fail);
      active.off('error', fail);
      active.unref();
      resolve(result);
    };
    const fail = () => finish(UNAVAILABLE);
    const timeout = setTimeout(() => {
      if (worker === active) worker = undefined;
      active.terminate().catch(() => {});
      fail();
    }, SCAN_TIMEOUT_MS);
    active.once('message', finish);
    active.once('exit', fail);
    active.once('error', fail);
    try {
      active.postMessage({ home, skipSessions });
    } catch {
      fail();
    }
  });
}

async function readModelUsage(home, force, skipSessions) {
  const key = JSON.stringify([home, [...(skipSessions || [])].sort()]);
  if (!force && cached?.key === key && cached.expiresAt > Date.now()) return cached.result;
  if (pending) {
    if (pending.key === key) return pending.result;
    await pending.result;
    return readModelUsage(home, force, skipSessions);
  }
  const result = Promise.resolve()
    .then(() => scanInWorker(home, skipSessions))
    .catch(() => UNAVAILABLE)
    .then((scan) => {
      cached = { key, result: scan, expiresAt: Date.now() + (scan.status === 'unavailable' ? 15_000 : REFRESH_MS) };
      return scan;
    })
    .finally(() => { pending = undefined; });
  pending = { key, result };
  return result;
}

export async function goAccounting(claw, force = false, home = os.homedir()) {
  if (!claw) return null;
  const scan = await readModelUsage(home, force, claw.skipSessions);
  return scan.status === 'ok' ? { ...scan.accounting, partial: scan.partial } : null;
}

// Replace only the contribution of the session projections. Manually imported
// totals and older days lacking local records stay in the archive.
export function reconcileGoDays(series, raw, accounting, subscriptions) {
  if (!accounting) return;
  const known = new Set(subscriptions.filter(s => uniqueGoSubscription(s, subscriptions)).map(s => s.provider));
  for (const day of series) {
    const local = raw.get(day.date);
    const precise = accounting.days.get(day.date);
    if (!precise && !local?.opencodeTokens && !local?.opencodeOtherTokens) continue;
    day.opencodeTokens = Math.max(0, day.opencodeTokens - (local?.opencodeTokens || 0));
    day.opencodeOtherTokens = Math.max(0, day.opencodeOtherTokens - (local?.opencodeOtherTokens || 0));
    const byProvider = new Map();
    for (const [provider, tokens] of precise || []) {
      if (!known.has(provider)) day.opencodeOtherTokens += tokens;
      else {
        byProvider.set(provider, tokens);
        day.opencodeTokens += tokens;
      }
    }
    day.opencodeByProvider = Object.fromEntries(byProvider);
  }
}

export async function opencodeModelUsageForSubscriptions(goConfig, { home = os.homedir(), force = false, claw, byom = null } = {}) {
  if (goConfig?.enabled === false) return { status: 'ok', partial: false, subscriptions: [] };
  const subscriptions = goConfig?.subscriptions?.length
    ? goConfig.subscriptions
    : [{ id: 'default', provider: 'opencode-go' }];
  const result = await readModelUsage(home, force, claw?.skipSessions);
  const providers = new Map(result.providers.map((row) => [row.provider, row]));
  const withClaw = claw?.summary.tokens > 0;
  const withByom = Number(byom?.tokens || 0) > 0;
  return {
    status: withClaw || withByom ? 'ok' : result.status,
    partial: result.partial || !!claw?.summary.partial || ((withClaw || withByom) && result.status !== 'ok'),
    subscriptions: subscriptions.map((sub) => {
      const { id, provider } = sub;
      const matched = providers.get(provider);
      const ambiguous = !uniqueGoSubscription(sub, subscriptions);
      const extra = claw?.byProvider.get(provider);
      const byomIncluded = !ambiguous && byom?.id === id && byom?.provider === provider && Number(byom.requests || 0) > 0;
      const models = new Map((matched?.models || []).map(m => [m.name, { ...m }]));
      const included = !ambiguous && extra?.id === id && extra.requests > 0;
      if (included) for (const row of extra.models.values()) {
        const current = models.get(row.name) || { name: row.name, tokens: 0, requests: 0 };
        current.tokens += row.tokens;
        current.requests += row.requests;
        models.set(row.name, current);
      }
      if (byomIncluded) for (const row of byom.models || []) {
        const name = row?.model || row?.name;
        const total = Number(row?.total ?? row?.tokens ?? 0);
        const requests = Number(row?.requests || 0);
        if (!name || !total) continue;
        const current = models.get(name) || { name, tokens: 0, requests: 0 };
        current.tokens += total;
        current.requests += requests;
        models.set(name, current);
      }
      return {
        id,
        provider,
        status: ambiguous ? 'ambiguous' : matched || included || byomIncluded ? 'ok' : 'empty',
        models: ambiguous ? [] : [...models.values()].sort((a, b) => b.tokens - a.tokens || a.name.localeCompare(b.name)),
        totalTokens: ambiguous ? 0 : (matched?.totalTokens || 0) + (included ? extra.tokens.total : 0) + (byomIncluded ? Number(byom.tokens) : 0),
        ...(included ? { clawTokens: extra.tokens.total } : {}),
        ...(byomIncluded ? { byomTokens: Number(byom.tokens) } : {}),
        unknownTokens: ambiguous ? 0 : matched?.unknownTokens || 0
      };
    })
  };
}
