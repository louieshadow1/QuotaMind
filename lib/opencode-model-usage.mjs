import { constants, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import zlib from 'node:zlib';
import { usageDay, isAllowedDate } from './daily-history.mjs';

const JOURNAL_NAMES = new Set(['session.v4.jsonl.zstd', 'session.v3.jsonl.zstd']);
const MESSAGE_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const SOURCE_ID = /^[a-z0-9][a-z0-9._:/@+~-]{0,159}$/i;
const UNKNOWN_MODELS = new Set(['unknown', 'n/a', 'none', 'null', 'undefined']);
const MIB = 1024 * 1024;
const MAX_JOURNAL_BYTES = 64 * MIB;
const MAX_DECODED_BYTES = 256 * MIB;
const MAX_FRAME_BYTES = 32 * MIB;
const MAX_LINE_LENGTH = 8 * MIB;
// 部分工具事件带大段内联结果。仅对这两种已知格式接受额外空间，仍须完整解析并复核类型。
const MAX_TOOL_LINE_LENGTH = 12 * MIB;
const TOOL_PREFIX = /^\s*\{\s*"type"\s*:\s*"tool\/ptc-dispatch(?:-start)?"\s*[,}]/;
function exceedsLineLimit(line) {
  return line.length > MAX_LINE_LENGTH &&
    (line.length > MAX_TOOL_LINE_LENGTH || !TOOL_PREFIX.test(line.slice(0, 128)));
}
const MAX_FRAMES = 65_536;
const MAX_JOURNALS = 4096;
const MAX_DIRECTORIES = 8192;
const MAX_MESSAGES = 250_000;
const decoderWindowLimit = zlib.constants.ZSTD_d_windowLogMax;
const decoderParams = decoderWindowLimit === undefined ? undefined : { [decoderWindowLimit]: 26 };

let cachedRoot;
let journalCache = new Map();

async function findJournals(root) {
  const directories = [root];
  const files = [];
  let partial = false;
  for (let index = 0; index < directories.length; index += 1) {
    const directory = directories[index];
    let entries;
    try {
      if (!(await fs.lstat(directory)).isDirectory()) continue;
      entries = await fs.readdir(directory, { withFileTypes: true });
    } catch (error) {
      if (directory !== root || error.code !== 'ENOENT') partial = true;
      continue;
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (directories.length < MAX_DIRECTORIES) directories.push(path.join(directory, entry.name));
        else partial = true;
      } else if (entry.isFile() && JOURNAL_NAMES.has(entry.name)) {
        if (files.length === MAX_JOURNALS) return { files, partial: true };
        files.push(path.join(directory, entry.name));
      }
    }
  }
  return { files, partial };
}

// 一次仅交给解码器一个完整帧。部分 Node 版本会连读后续帧，
// 末帧写到一半时整次调用都会失败，导致之前的有效用量丢失。
// 按 RFC 8878 §3.1/3.2 跳过帧头和各块，内容与校验和仍由 zlib 验证。
function frameEnd(bytes, offset) {
  if (offset + 5 > bytes.length) return null;
  const magic = bytes.readUInt32LE(offset);
  if (magic >= 0x184d2a50 && magic <= 0x184d2a5f) {
    if (offset + 8 > bytes.length) return null;
    const end = offset + 8 + bytes.readUInt32LE(offset + 4);
    return end <= bytes.length ? end : null;
  }
  if (magic !== 0xfd2fb528) return null;
  const flags = bytes[offset + 4];
  const single = Boolean(flags & 0x20);
  const dictSize = [0, 1, 2, 4][flags & 3];
  const sizeField = [single ? 1 : 0, 2, 4, 8][flags >>> 6];
  let cursor = offset + 5 + (single ? 0 : 1) + dictSize + sizeField;
  while (cursor + 3 <= bytes.length) {
    const header = bytes.readUIntLE(cursor, 3);
    const type = (header >>> 1) & 3;
    if (type === 3) return null;
    cursor += 3 + (type === 1 ? 1 : header >>> 3);
    if (header & 1) {
      const end = cursor + ((flags & 4) ? 4 : 0);
      return end <= bytes.length ? end : null;
    }
  }
  return null;
}

function decodeJournal(compressed, withUsage = false) {
  const decoder = new StringDecoder('utf8');
  const records = [];
  let partial = false;
  let pending = '';
  let droppingLine = false;
  let decodedBytes = 0;
  let frames = 0;

  function parseLine(line) {
    if (!line.trim()) return;
    if (exceedsLineLimit(line)) {
      partial = true;
      return;
    }
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      partial = true;
      return;
    }
    if (line.length > MAX_LINE_LENGTH) {
      if (event?.type !== 'tool/ptc-dispatch' && event?.type !== 'tool/ptc-dispatch-start') partial = true;
      return;
    }
    if (event?.type !== 'assistant/message') return;
    const source = event.data?.message?.source;
    const provider = source?.provider;
    if (source?.kind !== 'model' || typeof provider !== 'string' ||
        !provider.startsWith('opencode') || !SOURCE_ID.test(provider)) return;
    const tokens = event.data.usage?.totalTokens;
    if (!Number.isSafeInteger(tokens) || tokens <= 0) return;
    const id = event.data.message.id;
    if (typeof id !== 'string' || !MESSAGE_ID.test(id) || records.length >= MAX_MESSAGES) {
      partial = true;
      return;
    }
    const model = typeof source.model === 'string' && SOURCE_ID.test(source.model) &&
      !UNKNOWN_MODELS.has(source.model.toLowerCase()) ? source.model : null;
    const record = { id: id.toLowerCase(), provider, model, tokens };
    if (withUsage) {
      const usage = event.data.usage;
      Object.assign(record, { time: event.time, input: usage.inputTokens, output: usage.outputTokens,
        cached: usage.cacheReadTokens ?? 0, cacheWrite: usage.cacheWriteTokens ?? 0 });
    }
    records.push(record);
  }

  function readLines(text) {
    if (droppingLine) {
      const end = text.indexOf('\n');
      if (end === -1) return;
      text = text.slice(end + 1);
      droppingLine = false;
    }
    const buffer = pending + text;
    let start = 0;
    for (let end = buffer.indexOf('\n'); end !== -1; end = buffer.indexOf('\n', start)) {
      parseLine(buffer.slice(start, end));
      start = end + 1;
    }
    pending = buffer.slice(start);
    if (exceedsLineLimit(pending)) {
      partial = true;
      pending = '';
      droppingLine = true;
    }
  }

  let offset = 0;
  while (offset < compressed.length && frames < MAX_FRAMES && decodedBytes < MAX_DECODED_BYTES) {
    try {
      const end = frameEnd(compressed, offset);
      if (end === null) break;
      const buffer = zlib.zstdDecompressSync(compressed.subarray(offset, end), {
        params: decoderParams,
        maxOutputLength: Math.min(MAX_FRAME_BYTES, MAX_DECODED_BYTES - decodedBytes)
      });
      frames += 1;
      offset = end;
      decodedBytes += buffer.length;
      readLines(decoder.write(buffer));
    } catch {
      break;
    }
  }
  readLines(decoder.end());
  if (pending) parseLine(pending);
  return { records, readable: frames > 0, partial: partial || offset !== compressed.length };
}

function fileSignature(stat) {
  return [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(':');
}

async function readJournal(filename, cached, withUsage = false) {
  const unreadable = { records: [], readable: false, partial: true };
  let file;
  try {
    const entry = await fs.lstat(filename);
    if (!entry.isFile() || entry.size > MAX_JOURNAL_BYTES) return unreadable;
    const version = fileSignature(entry);
    if (cached?.version === version && (!withUsage || cached.withUsage)) return cached;
    file = await fs.open(filename, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    if (fileSignature(await file.stat()) !== version) return unreadable;
    const bytes = Buffer.allocUnsafe(entry.size);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    const decoded = decodeJournal(bytes.subarray(0, offset), withUsage);
    if (fileSignature(await file.stat()) !== version) return { ...decoded, partial: true };
    return { ...decoded, version, withUsage };
  } catch {
    return unreadable;
  } finally {
    await file?.close().catch(() => {});
  }
}

// Only explicitly bound, pre-metering Claw sessions need the full token split.
export function readClawJournal(filename) {
  return readJournal(filename, null, true);
}

export async function collectOpencodeModelUsage({ home = os.homedir(), skipSessions = new Set(), accounting = false } = {}) {
  if (typeof zlib.zstdDecompressSync !== 'function') {
    return { status: 'unsupported', partial: false, providers: [] };
  }
  const dsh = path.resolve(home, '.dsh');
  try {
    if (!(await fs.lstat(dsh)).isDirectory()) return { status: 'unavailable', partial: false, providers: [] };
  } catch (error) {
    return { status: 'unavailable', partial: error.code !== 'ENOENT', providers: [] };
  }

  const root = path.join(dsh, 'sessions');
  const { files, partial: traversalPartial } = await findJournals(root);
  const previousCache = root === cachedRoot ? journalCache : new Map();
  const nextCache = new Map();
  const unique = new Map();
  const journalSessions = new Set();
  let partial = traversalPartial;
  let readable = false;
  let cacheMessages = 0;

  for (const filename of files) {
    const session = path.basename(path.dirname(filename));
    if (skipSessions.has(session)) continue;
    journalSessions.add(session);
    const journal = await readJournal(filename, previousCache.get(filename), accounting);
    if (journal.version && cacheMessages + journal.records.length <= MAX_MESSAGES) {
      nextCache.set(filename, journal);
      cacheMessages += journal.records.length;
    }
    readable ||= journal.readable;
    partial ||= journal.partial;
    for (const record of journal.records) {
      if (accounting) record.session = session;
      const existing = unique.get(record.id);
      if (existing === null) continue;
      if (existing) {
        if (existing.provider !== record.provider || existing.tokens !== record.tokens ||
            (existing.model && record.model && existing.model !== record.model)) {
          // 相同消息的冲突副本归属无法确认。
          unique.set(record.id, null);
          partial = true;
        } else if (!existing.model && record.model) {
          unique.set(record.id, record);
        }
      } else if (unique.size < MAX_MESSAGES) {
        unique.set(record.id, record);
      } else {
        partial = true;
      }
    }
  }
  cachedRoot = root;
  journalCache = nextCache;

  const providers = new Map();
  const byProvider = new Map();
  const days = new Map();
  for (const record of unique.values()) {
    if (!record) continue;
    const { provider, model, tokens } = record;
    if (!providers.has(provider)) providers.set(provider, { provider, models: new Map(), totalTokens: 0, unknownTokens: 0 });
    const entry = providers.get(provider);
    if (!Number.isSafeInteger(entry.totalTokens + tokens)) {
      partial = true;
      continue;
    }
    entry.totalTokens += tokens;
    if (accounting) {
      if (!byProvider.has(provider)) byProvider.set(provider, {
        sessions: new Set(), tokens: { input: 0, cached: 0, cacheWrite: 0, output: 0, total: 0 }
      });
      const usage = byProvider.get(provider);
      usage.sessions.add(record.session);
      usage.tokens.total += tokens;
      const fields = ['input', 'cached', 'cacheWrite', 'output'];
      if (fields.every(k => Number.isSafeInteger(record[k]) && record[k] >= 0) &&
          fields.reduce((sum, k) => sum + record[k], 0) === tokens) {
        for (const k of fields) usage.tokens[k] += record[k];
      } else partial = true;
      if (Number.isFinite(record.time) && Number.isFinite(new Date(record.time).getTime()) && isAllowedDate(usageDay(record.time))) {
        const date = usageDay(record.time);
        if (!days.has(date)) days.set(date, new Map());
        const daily = days.get(date);
        daily.set(provider, (daily.get(provider) || 0) + tokens);
      } else partial = true;
    }
    if (!model) {
      entry.unknownTokens += tokens;
    } else {
      if (!entry.models.has(model)) entry.models.set(model, { name: model, tokens: 0, requests: 0 });
      const modelUsage = entry.models.get(model);
      modelUsage.tokens += tokens;
      modelUsage.requests += 1;
    }
  }
  return {
    status: readable ? 'ok' : 'unavailable',
    partial,
    ...(accounting ? { accounting: { byProvider, days, journalSessions } } : {}),
    providers: [...providers.values()].map(({ models, ...entry }) => ({
      ...entry,
      models: [...models.values()].sort((a, b) => b.tokens - a.tokens || a.name.localeCompare(b.name))
    })).sort((a, b) => a.provider.localeCompare(b.provider))
  };
}
