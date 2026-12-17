import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { csvDay, csvRecords } from '../public/go-quota-estimate.js';
import { withFileLock } from './file-lock.mjs';

const TOKEN_COLUMNS = [
  'input_tokens',
  'output_tokens',
  'cache_read_tokens',
  'cache_write_5m_tokens',
  'cache_write_1h_tokens'
];
const MODEL_ID = /^[a-z0-9][a-z0-9._:/@+~-]{0,159}$/i;

function isTokenCount(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function addTokens(left, right) {
  const total = left + right;
  if (!isTokenCount(total)) throw new Error('OpenCode Go Token 总数超出精确计算范围。');
  return total;
}

function sumTokens(counts) {
  return counts.reduce(addTokens, 0);
}

function accumulateModel(models, next) {
  const { model, input, output, cache, total } = next;
  const current = models.get(model);
  models.set(model, current ? {
    model,
    input: addTokens(current.input, input),
    output: addTokens(current.output, output),
    cache: addTokens(current.cache, cache),
    total: addTokens(current.total, total)
  } : next);
}

export function parseGoOfficialTokenCsv(csvText) {
  if (typeof csvText !== 'string') throw new Error('缺少 OpenCode Go 官网用量 CSV。');
  const records = csvRecords(csvText.replace(/^\uFEFF/, ''));
  const header = records.next().value?.map((name) => name.trim().toLowerCase()) || [];
  const dayIndex = header.indexOf('day');
  const providerIndex = header.indexOf('provider');
  const modelIndex = header.indexOf('model');
  const tokenIndexes = TOKEN_COLUMNS.map((column) => header.indexOf(column));
  if ([dayIndex, providerIndex, ...tokenIndexes].includes(-1) || new Set(header).size !== header.length) {
    throw new Error('OpenCode Go 官网用量 CSV 缺少必需列或包含重复列。');
  }

  const days = new Map();
  for (const record of records) {
    if (record.length !== header.length) throw new Error('OpenCode Go 官网用量 CSV 行长度无效。');
    if (record[providerIndex].trim().toLowerCase() !== 'opencode-go') continue;
    const day = csvDay(record[dayIndex]);
    if (!day) throw new Error('OpenCode Go 官网用量日期无效。');

    const counts = tokenIndexes.map((index) => {
      const value = record[index].trim();
      const count = Number(value);
      if (!/^\d+$/.test(value) || !isTokenCount(count)) {
        throw new Error('OpenCode Go 官网用量 Token 数无效。');
      }
      return count;
    });
    const total = sumTokens(counts);
    const daily = days.get(day) ?? { totalTokens: 0, models: new Map() };
    daily.totalTokens = addTokens(daily.totalTokens, total);
    const model = record[modelIndex]?.trim().toLowerCase();
    if (model && MODEL_ID.test(model)) {
      const [input, output, ...cacheCounts] = counts;
      accumulateModel(daily.models, { model, input, output, cache: sumTokens(cacheCounts), total });
    }
    days.set(day, daily);
  }
  return [...days.keys()].sort().map((day) => {
    const { totalTokens, models } = days.get(day);
    return { day, totalTokens, ...(models.size && { models: [...models.values()] }) };
  });
}

function archivePath(dataDir, identity) {
  if (typeof identity !== 'string' || !/^[a-f0-9]{64}$/.test(identity)) {
    throw new Error('OpenCode Go 用量存档的订阅标识无效。');
  }
  return path.join(dataDir, 'go-official-tokens', `${identity}.json`);
}

function isCaptureTime(value) {
  return Number.isSafeInteger(value) && value >= 0 && Number.isFinite(new Date(value).getTime());
}

function isCanonicalDay(day) {
  return typeof day === 'string' && csvDay(day) === day;
}

function validateModels(models, dayTotal) {
  if (models === undefined) return undefined;
  if (!Array.isArray(models)) throw new Error('OpenCode Go 用量存档模型明细无效。');

  const seen = new Set();
  const rows = models.map((value) => {
    const { model, input, output, cache, total } = value || {};
    if (typeof model !== 'string' || !MODEL_ID.test(model) || seen.has(model) ||
        ![input, output, cache, total].every(isTokenCount) || sumTokens([input, output, cache]) !== total) {
      throw new Error('OpenCode Go 用量存档模型明细无效。');
    }
    seen.add(model);
    return { model, input, output, cache, total };
  });
  if (sumTokens(rows.map(({ total }) => total)) > dayTotal) {
    throw new Error('OpenCode Go 用量存档模型明细超出当日合计。');
  }
  return rows.length ? rows : undefined;
}

async function readArchive(filePath) {
  let content;
  try {
    content = await fs.readFile(filePath, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return { version: 1, capturedAt: 0, days: {} };
    throw error;
  }

  let archive;
  try {
    archive = JSON.parse(content);
  } catch {
    throw new Error('OpenCode Go 用量存档无法解析。');
  }
  if (archive?.version !== 1 || !isCaptureTime(archive.capturedAt) ||
      !archive.days || typeof archive.days !== 'object' || Array.isArray(archive.days)) {
    throw new Error('OpenCode Go 用量存档格式无效。');
  }
  const days = {};
  for (const [day, record] of Object.entries(archive.days)) {
    if (!isCanonicalDay(day) || !isTokenCount(record?.totalTokens) ||
        !isCaptureTime(record?.capturedAt) || record.capturedAt > archive.capturedAt) {
      throw new Error('OpenCode Go 用量存档记录无效。');
    }
    const models = validateModels(record.models, record.totalTokens);
    days[day] = { totalTokens: record.totalTokens, capturedAt: record.capturedAt, ...(models && { models }) };
  }
  return { version: 1, capturedAt: archive.capturedAt, days };
}

function summarize(archive) {
  const days = Object.keys(archive.days).sort();
  if (!days.length) return null;
  let totalTokens = 0;
  let modelTotal = 0;
  let modelFrom;
  let modelThrough;
  const models = new Map();
  for (const day of days) {
    const daily = archive.days[day];
    totalTokens = addTokens(totalTokens, daily.totalTokens);
    if (!daily.models) continue;
    modelFrom ??= day;
    modelThrough = day;
    for (const model of daily.models) {
      accumulateModel(models, model);
      modelTotal = addTokens(modelTotal, model.total);
    }
  }
  return {
    totalTokens,
    from: days[0],
    through: days.at(-1),
    updatedAt: new Date(archive.capturedAt).toISOString(),
    ...(modelFrom && { detail: {
      totalTokens: modelTotal,
      from: modelFrom,
      through: modelThrough,
      missingTokens: totalTokens - modelTotal,
      models: [...models.values()].sort((left, right) => right.total - left.total || left.model.localeCompare(right.model))
    } })
  };
}

export async function readGoOfficialTokens({ dataDir, identity }) {
  return summarize(await readArchive(archivePath(dataDir, identity)));
}

export async function recordGoOfficialTokens({ dataDir, identity, days, now = Date.now() }) {
  const filePath = archivePath(dataDir, identity);
  if (!Array.isArray(days) || !isCaptureTime(now)) throw new Error('OpenCode Go 用量写入参数无效。');

  return withFileLock(filePath, async () => {
    const archive = await readArchive(filePath);
    let changed = now > archive.capturedAt;
    if (changed) archive.capturedAt = now;
    for (const record of days) {
      if (!isCanonicalDay(record?.day) || !isTokenCount(record?.totalTokens)) {
        throw new Error('OpenCode Go 用量写入记录无效。');
      }
      const { day, totalTokens } = record;
      const previous = archive.days[day];
      const models = validateModels(record.models, totalTokens);
      if (previous && (previous.capturedAt > now ||
          (!models && previous.capturedAt === now && previous.totalTokens === totalTokens))) continue;

      const savedModels = models ?? (previous?.totalTokens === totalTokens ? previous.models : undefined);
      archive.days[day] = { totalTokens, capturedAt: now, ...(savedModels && { models: savedModels }) };
      changed = true;
    }

    const summary = summarize(archive);
    if (!changed || !summary) return summary;
    const temporaryPath = `${filePath}.${randomUUID()}.tmp`;
    try {
      await fs.writeFile(temporaryPath, JSON.stringify(archive) + '\n', { encoding: 'utf8', flag: 'wx', mode: 0o600 });
      await fs.rename(temporaryPath, filePath);
    } catch (error) {
      await fs.unlink(temporaryPath).catch(() => {});
      throw error;
    }
    return summary;
  });
}
