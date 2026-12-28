import { promises as fs } from 'node:fs';
import path from 'node:path';
import { uniqueGoSubscription } from './claw-go.mjs';

const MAX_BINDINGS_BYTES = 256 * 1024;

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

export async function readByomBindings(dataDir) {
  if (!dataDir) return null;
  const file = path.join(dataDir, 'byom-bindings.json');
  try {
    const stat = await fs.lstat(file);
    if (!stat.isFile() || stat.size > MAX_BINDINGS_BYTES) return null;
    const raw = await fs.readFile(file, 'utf8');
    const spec = JSON.parse(raw);
    if (!spec || typeof spec !== 'object' || Array.isArray(spec) || spec.version !== 1) return null;
    const codexId = nonEmptyString(spec.codex?.accountId);
    const codex = codexId ? { accountId: codexId } : null;
    const opencodeId = nonEmptyString(spec.opencode?.id);
    const opencodeProvider = nonEmptyString(spec.opencode?.provider);
    const opencodeKeyRef = nonEmptyString(spec.opencode?.keyRef);
    const opencode = opencodeId && opencodeProvider && opencodeKeyRef
      ? { id: opencodeId, provider: opencodeProvider, keyRef: opencodeKeyRef }
      : null;
    if (!codex && !opencode) return null;
    return { codex, opencode };
  } catch {
    return null;
  }
}

export function resolveCodexByomAccount(bindings, accounts = []) {
  const id = nonEmptyString(bindings?.codex?.accountId);
  if (!id || !Array.isArray(accounts)) return null;
  const matches = accounts.filter((account) => account && account.id === id);
  return matches.length === 1 ? matches[0] : null;
}

export function resolveOpencodeByomSubscription(bindings, subscriptions = []) {
  const spec = bindings?.opencode;
  if (!spec || !Array.isArray(subscriptions)) return null;
  const sub = subscriptions.find((item) =>
    item && item.id === spec.id && item.provider === spec.provider && item.keyRef === spec.keyRef);
  return sub && uniqueGoSubscription(sub, subscriptions) ? sub : null;
}
