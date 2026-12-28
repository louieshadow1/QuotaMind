import { promises as fs } from 'node:fs';
import path from 'node:path';
import { writeHistoryFile } from './daily-history.mjs';

// 官网百分比是某个时刻的状态，单独覆盖保存，永远不参与次数、Token 或归档的加法。
const lifetime = 30 * 60_000;
const snapshotPath = dir => path.join(dir, 'gemini-web-official.json');
const pending = new Map();

function validateSnapshot(input, source, now) {
  const observed = typeof input?.observedAt === 'string' ? Date.parse(input.observedAt) : NaN;
  if (!Number.isFinite(observed) || observed > now + 60_000) return null;
  const value = {
    source: source === 'userscript' || source === 'cdp' ? source : 'paste',
    observedAt: new Date(observed).toISOString(),
    validUntil: new Date(observed + lifetime).toISOString()
  };
  for (const [key, hours] of [['fiveHour', 5], ['weekly', 168]]) {
    const win = input[key];
    if (win == null) continue;
    if (!Number.isFinite(win.usedPercent) || win.usedPercent < 0 || win.usedPercent > 100) return null;
    const usedPercent = Math.round(win.usedPercent * 100) / 100;
    let resetAt = null;
    if (win.resetAt != null) {
      const t = typeof win.resetAt === 'string' ? Date.parse(win.resetAt) : NaN;
      if (!Number.isFinite(t) || t <= observed || t - observed > hours * 3600000 + 120000) return null;
      resetAt = new Date(t).toISOString();
    }
    value[key] = { usedPercent, remainingPercent: Math.round((100 - usedPercent) * 100) / 100, resetAt };
  }
  return value.fiveHour || value.weekly ? value : null;
}

function normalizeAccountId(accountId) {
  if (typeof accountId !== 'string') return 'default';
  const clean = accountId.trim().slice(0, 80);
  if (!clean || !/^[a-zA-Z0-9._:-]+$/.test(clean)) return 'default';
  return clean;
}

async function readRawOfficialFile(dir) {
  try {
    const raw = JSON.parse(await fs.readFile(snapshotPath(dir), 'utf8'));
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : null;
  } catch (err) {
    if (err.code === 'ENOENT' || err instanceof SyntaxError) return null;
    throw err;
  }
}

export async function readGeminiOfficial(dir, now = Date.now(), accountId = 'default') {
  const id = normalizeAccountId(accountId);
  const raw = await readRawOfficialFile(dir);
  if (!raw) return null;
  const scoped = raw.accounts && typeof raw.accounts === 'object' && !Array.isArray(raw.accounts)
    ? raw.accounts[id]
    : null;
  if (scoped) return validateSnapshot(scoped, scoped?.source, now);
  if (id === 'default') return validateSnapshot(raw, raw?.source, now);
  return null;
}

export async function readAllGeminiOfficial(dir, now = Date.now()) {
  const raw = await readRawOfficialFile(dir);
  const out = {};
  if (!raw) return out;
  if (raw.accounts && typeof raw.accounts === 'object' && !Array.isArray(raw.accounts)) {
    for (const [id, entry] of Object.entries(raw.accounts)) {
      const cleanId = normalizeAccountId(id);
      const valid = validateSnapshot(entry, entry?.source, now);
      if (valid) out[cleanId] = valid;
    }
  }
  if (!out.default) {
    const legacy = validateSnapshot(raw, raw?.source, now);
    if (legacy) out.default = legacy;
  }
  return out;
}

export async function saveGeminiOfficial(dir, input, source, now = Date.now(), accountId = 'default') {
  const id = normalizeAccountId(accountId);
  const value = validateSnapshot(input, source, now);
  if (!value || Date.parse(value.validUntil) <= now) return null;
  const file = snapshotPath(dir);
  // 多个用量标签页可能同时提交，迟到的数据不能冲掉较新的状态。
  const task = (pending.get(file) || Promise.resolve()).catch(() => {}).then(async () => {
    const raw = await readRawOfficialFile(dir);
    const accounts = {};
    if (raw?.accounts && typeof raw.accounts === 'object' && !Array.isArray(raw.accounts)) {
      for (const [key, entry] of Object.entries(raw.accounts)) {
        if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
          accounts[normalizeAccountId(key)] = entry;
        }
      }
    }
    if (!accounts.default && raw) {
      const legacy = validateSnapshot(raw, raw?.source, now);
      if (legacy) accounts.default = legacy;
    }
    const existingEntry = accounts[id];
    const previous = existingEntry ? validateSnapshot(existingEntry, existingEntry?.source, now) : null;
    if (previous && previous.observedAt >= value.observedAt) {
      return { updated: false, official: previous, accountId: id };
    }
    accounts[id] = value;
    const payload = accounts.default ? { ...accounts.default, accounts } : { accounts };
    await writeHistoryFile(file, payload);
    return { updated: true, official: value, accountId: id };
  });
  pending.set(file, task);
  try {
    return await task;
  } finally {
    if (pending.get(file) === task) pending.delete(file);
  }
}
