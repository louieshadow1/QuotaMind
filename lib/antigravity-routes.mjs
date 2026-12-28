const fields = ['input', 'cached', 'cacheWrite', 'output'];
const versionPattern = /^(chatgpt-sub|opencode-go)\/([^\s\p{Cc}/]+(?:\/[^\s\p{Cc}/]+)*)$/u;

function parseVersion(version) {
  return typeof version === 'string' ? versionPattern.exec(version.trim()) : null;
}

function routeFor(provider) {
  return provider === 'chatgpt-sub' ? 'codex' : 'opencode';
}

export function byomRoute(version) {
  const match = parseVersion(version);
  return match ? routeFor(match[1]) : null;
}

function validDate(date) {
  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/u.test(date) || date.length !== 10) return false;
  const day = new Date(`${date}T00:00:00Z`);
  return Number.isFinite(day.getTime()) && day.toISOString().slice(0, 10) === date;
}

function createBucket() {
  return {
    requests: 0,
    tokens: { input: 0, cached: 0, cacheWrite: 0, output: 0, total: 0 },
    daily: new Map(),
    models: new Map(),
  };
}

const compareKeys = ([a], [b]) => a < b ? -1 : a > b ? 1 : 0;

export function createRouteLedger() {
  const buckets = { codex: createBucket(), opencode: createBucket() };
  const seen = new Set();

  function record(version, id, date, tokens) {
    const match = parseVersion(version);
    if (!match) return false;
    if (typeof id !== 'string' || !id.trim() || seen.has(id) || !validDate(date)) return true;
    if (tokens === undefined) tokens = {};
    if (tokens === null || typeof tokens !== 'object' || Array.isArray(tokens)) return true;

    const counts = {};
    let total = 0;
    for (const field of fields) {
      const raw = Object.hasOwn(tokens, field) ? tokens[field] : undefined;
      const value = raw === undefined ? 0 : raw;
      if (!Number.isSafeInteger(value) || value < 0) return true;
      counts[field] = value;
      total += value;
    }

    const bucket = buckets[routeFor(match[1])];
    const model = match[2];
    // 先到的空壳记录不能占用去重键，后续同一生成可能补报真实用量。
    if (!total || !Number.isSafeInteger(bucket.tokens.total + total) ||
        !Number.isSafeInteger(bucket.requests + 1)) return true;

    seen.add(id);
    bucket.requests++;
    for (const field of fields) bucket.tokens[field] += counts[field];
    bucket.tokens.total += total;
    bucket.daily.set(date, (bucket.daily.get(date) ?? 0) + total);
    const previous = bucket.models.get(model);
    bucket.models.set(model, {
      requests: (previous?.requests ?? 0) + 1,
      total: (previous?.total ?? 0) + total,
    });
    return true;
  }

  function snapshot() {
    const freeze = Object.freeze;
    const copy = ({ requests, tokens, daily, models }) => freeze({
      requests,
      tokens: freeze({ ...tokens }),
      daily: freeze(Object.fromEntries([...daily].sort(compareKeys))),
      models: freeze([...models].sort(compareKeys).map(([model, counts]) =>
        freeze({ model, ...counts }),
      )),
    });
    return freeze({ codex: copy(buckets.codex), opencode: copy(buckets.opencode) });
  }

  return { record, snapshot };
}
