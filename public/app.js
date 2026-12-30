import { buildGoQuotaEstimate, firstFullGoCycleDay, readGoWorkspaceCosts } from './go-quota-estimate.js';

const cardsEl = document.querySelector('#cards');
const usageCardsEl = document.querySelector('#usage-cards');
const usageUpdatedEl = document.querySelector('#usage-updated');
const dailyRowsEl = document.querySelector('#daily-rows');
const dailyUpdatedEl = document.querySelector('#daily-updated');
const updatedEl = document.querySelector('#updated');
const countdownEl = document.querySelector('#countdown');
const refreshBtn = document.querySelector('#refresh');
const autoEl = document.querySelector('#auto');
const bannerEl = document.querySelector('#banner');
const addForm = document.querySelector('#add-form');
const addResult = document.querySelector('#add-result');
const relayType = document.querySelector('#relay-type');
const rowNewapi = document.querySelector('#row-newapi');
const goForm = document.querySelector('#go-form');
const goResult = document.querySelector('#go-result');
const goList = document.querySelector('#go-list');
const deepseekForms = document.querySelectorAll('form[data-ds-account]');
const dataDirEl = document.querySelector('#data-dir');
const codexList = document.querySelector('#codex-list');
const codexForm = document.querySelector('#codex-form');
const codexScan = document.querySelector('#codex-scan');
const codexResult = document.querySelector('#codex-result');
const codexCandidates = document.querySelector('#codex-candidates');
const deviceLoginBody = document.querySelector('#device-login-body');
const deviceLoginState = document.querySelector('#device-login-state');
const deviceLoginDevice = document.querySelector('#device-login-device');
const deviceLoginLink = document.querySelector('#device-login-link');
const deviceLoginCode = document.querySelector('#device-login-code');
const deviceLoginCountdown = document.querySelector('#device-login-countdown');
const deviceLoginStart = document.querySelector('#device-login-start');
const deviceLoginName = document.querySelector('#device-login-name');
const deviceLoginCopy = document.querySelector('#device-login-copy');
const deviceLoginCancel = document.querySelector('#device-login-cancel');
const DEVICE_LOGIN_PATH = '/api/codex/device-login';
/* OpenCode Go API Key 形状：与服务端 lib/opencode-key.mjs 保持一致。
   填错（贴了模型名/路由名）时立刻提示，不让它变成"上游 HTTP 401"的假故障。 */
const GO_KEY_PATTERN = /^oc_sk_[A-Za-z0-9_]{12,}$/;
const GO_KEY_HINT = '这不是 OpenCode Go API Key：应以 oc_sk_ 开头，请从 opencode.ai 控制台重新复制';
const DEVICE_LOGIN_TERMINAL = ['success', 'failed', 'expired', 'cancelled'];
let deviceLoginSession = null;
let deviceLoginTimer = null;

/* 自动刷新节拍：服务端 refreshSeconds（buildSnapshot 下限 10s，默认 60s）。
   页面隐藏时暂停一切定时轮询，回到可见时立即补一次刷新。 */
const MIN_REFRESH_SECONDS = 10;
function refreshDelayMs(data) {
  const seconds = Number(data && data.refreshSeconds);
  return Math.max(MIN_REFRESH_SECONDS, Number.isFinite(seconds) && seconds > 0 ? seconds : 60) * 1000;
}
function pageHidden() {
  return typeof document !== 'undefined' && document.hidden === true;
}

const state = {
  data: null,
  usage: null,
  usageFailed: false,
  dailyData: null,
  dailyFailed: false,
  goModels: null,
  goSelection: null,
  agSelection: null,
  gwSelection: null,
  config: null,
  loading: false,
  auto: true,
  nextAt: 0,
  byomOpen: false,
  windowExpand: new Set()
};
/* ── H4 主题：配色自定义（应用 / 交互 / 缓存）──────────────────────────
   契约：GET/PUT /api/theme → {presets,current,vars,warnings}；
   config.ui.theme = {preset, mode, accent, modules:{codex,deepseek,opencodeGo,relay,other}}。
   后端 lib/theme.mjs 是事实来源，这里保留一份最小 resolver 用于「本地即时预览/离线缓存」。 */
const THEME_CACHE_KEY = 'qb-theme-cache';
const THEME_PENDING_KEY = 'qb-theme-pending';
const THEME_MODULE_KEYS = ['codex', 'deepseek', 'opencodeGo', 'relay', 'other'];
const THEME_MODULE_VARS = {
  codex: '--mod-codex',
  deepseek: '--mod-deepseek',
  opencodeGo: '--mod-opencode',
  relay: '--mod-relay',
  other: '--mod-other'
};
const THEME_MODES = ['light', 'dark', 'auto'];
const THEME_DEFAULT = {
  preset: 'claude',
  mode: 'light',
  accent: null,
  modules: { codex: null, deepseek: null, opencodeGo: null, relay: null, other: null }
};
const themeRuntime = {
  current: null,
  presets: [],
  vars: {},
  cached: null,
  saved: null,
  loading: true,
  loadError: ''
};
let themeSaveTimer = null;
let pendingTheme = null;
let savingTheme = null;
let pendingThemeStored = false;
let themeSavedByPage = false;
let themeSaveError = '';

function cloneTheme(theme) {
  const source = theme && typeof theme === 'object' ? theme : {};
  const modules = {};
  for (const key of THEME_MODULE_KEYS) {
    modules[key] = source.modules && isValidThemeHex(source.modules[key]) ? normalizeThemeHex(source.modules[key]) : null;
  }
  return {
    preset: typeof source.preset === 'string' && source.preset ? source.preset : THEME_DEFAULT.preset,
    mode: THEME_MODES.indexOf(source.mode) > -1 ? source.mode : THEME_DEFAULT.mode,
    accent: isValidThemeHex(source.accent) ? normalizeThemeHex(source.accent) : null,
    modules
  };
}

function isValidThemeHex(value) {
  return typeof value === 'string' && /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.test(value.trim());
}

function normalizeThemeHex(value) {
  if (!isValidThemeHex(value)) return null;
  let hex = value.trim().toLowerCase();
  if (hex.length === 4) hex = '#' + hex[1] + hex[1] + hex[2] + hex[2] + hex[3] + hex[3];
  return hex;
}

function hexToRgb(hex) {
  const clean = normalizeThemeHex(hex);
  if (!clean) return null;
  return { r: parseInt(clean.slice(1, 3), 16), g: parseInt(clean.slice(3, 5), 16), b: parseInt(clean.slice(5, 7), 16) };
}

function rgbToHex(rgb) {
  const part = (value) => Math.max(0, Math.min(255, Math.round(value))).toString(16).padStart(2, '0');
  return '#' + part(rgb.r) + part(rgb.g) + part(rgb.b);
}

/** 两色混合，ratio 是第二个颜色的占比（0-1）。 */
function mixThemeHex(base, overlay, ratio) {
  const a = hexToRgb(base);
  const b = hexToRgb(overlay);
  if (!a || !b) return normalizeThemeHex(base) || normalizeThemeHex(overlay) || null;
  const t = Number.isFinite(Number(ratio)) ? Math.max(0, Math.min(1, Number(ratio))) : 0.5;
  return rgbToHex({ r: a.r + (b.r - a.r) * t, g: a.g + (b.g - a.g) * t, b: a.b + (b.b - a.b) * t });
}

function themeSystemDark() {
  try {
    return Boolean(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
  } catch {
    return false;
  }
}

function themePresetById(id) {
  const presets = Array.isArray(themeRuntime.presets) ? themeRuntime.presets : [];
  return presets.find((preset) => preset && preset.id === id) || null;
}

/** 默认模块色（与 lib/theme.mjs DEFAULT_MODULE_COLORS 对齐，作为 CSS 变量缺失兜底）。 */
const DEFAULT_MODULE_COLORS = { codex: '#c96442', deepseek: '#4f7bbf', opencodeGo: '#7e8f6b', relay: '#b8892f', other: '#918b7f' };

function effectiveModeOf(theme, systemDark) {
  return theme.mode === 'auto' ? (systemDark ? 'dark' : 'light') : theme.mode;
}

/** 本地最小 resolver：preset 当前明暗基础色 + accent 派生 + 模块色（空值用模块默认色）。 */
function computeThemeVars(theme, systemDark) {
  const preset = themePresetById(theme.preset) || themePresetById(THEME_DEFAULT.preset) || (themeRuntime.presets[0] || null);
  if (!preset) return {};
  const dark = typeof systemDark === 'boolean' ? systemDark : themeSystemDark();
  const effectiveMode = effectiveModeOf(theme, dark);
  const base = Object.assign({}, preset[effectiveMode] || preset.light || {});
  if (theme.accent) {
    const bg = base['--paper'] || '#f6f4ee';
    base['--accent'] = theme.accent;
    base['--accent-ink'] = mixThemeHex(theme.accent, '#000000', 0.22);
    base['--accent-soft'] = mixThemeHex(theme.accent, bg, 0.82);
    base['--accent-wash'] = mixThemeHex(theme.accent, bg, 0.92);
  }
  for (const key of THEME_MODULE_KEYS) {
    base[THEME_MODULE_VARS[key]] = (theme.modules && theme.modules[key]) || DEFAULT_MODULE_COLORS[key];
  }
  return base;
}

function applyThemeVars(vars) {
  const root = document.documentElement;
  for (const name of Object.keys(themeRuntime.vars)) {
    if (!Object.hasOwn(vars, name)) root.style.removeProperty(name);
  }
  for (const [name, value] of Object.entries(vars || {})) {
    if (typeof value === 'string' && value) root.style.setProperty(name, value);
  }
}

function sameThemeColors(theme, source) {
  return source && theme.preset === source.preset && theme.accent === source.accent &&
    THEME_MODULE_KEYS.every((key) => theme.modules[key] === source.modules[key]);
}

/** 只有同一组配色才可以复用服务端或首屏缓存的变量。 */
function pickThemeVars(theme, effectiveMode) {
  const snapshot = themeRuntime.saved || themeRuntime.cached;
  if (snapshot && sameThemeColors(theme, snapshot.theme)) {
    const vars = effectiveMode === 'dark' ? snapshot.varsDark : snapshot.varsLight;
    if (vars && Object.keys(vars).length) return vars;
    if (effectiveMode === snapshot.effectiveMode && snapshot.vars && Object.keys(snapshot.vars).length) return snapshot.vars;
  }
  return computeThemeVars(theme, effectiveMode === 'dark');
}

function writeThemeCache(theme, runtime) {
  try {
    localStorage.setItem(
      THEME_CACHE_KEY,
      JSON.stringify({
        preset: theme.preset,
        mode: theme.mode,
        effectiveMode: runtime.effectiveMode,
        current: theme,
        vars: runtime.vars,
        varsLight: runtime.varsLight || {},
        varsDark: runtime.varsDark || {}
      })
    );
  } catch {
    /* 隐私模式/配额满：忽略缓存失败 */
  }
}

function applyTheme(theme) {
  const normalized = cloneTheme(theme);
  const effectiveMode = effectiveModeOf(normalized, themeSystemDark());
  const vars = pickThemeVars(normalized, effectiveMode);
  const snapshot = themeRuntime.saved || themeRuntime.cached;
  const matches = snapshot && sameThemeColors(normalized, snapshot.theme);
  const root = document.documentElement;
  root.dataset.preset = normalized.preset;
  root.dataset.mode = effectiveMode;
  root.style.colorScheme = effectiveMode;
  applyThemeVars(vars);
  themeRuntime.current = normalized;
  themeRuntime.vars = vars;
  writeThemeCache(normalized, {
    effectiveMode,
    vars,
    varsLight: matches ? snapshot.varsLight : {},
    varsDark: matches ? snapshot.varsDark : {}
  });
  syncThemeControls();
  refreshThemeViews();
}

function applyThemeCache() {
  try {
    const cached = JSON.parse(localStorage.getItem(THEME_CACHE_KEY) || 'null');
    const source = cached && (cached.current || (cached.preset ? cached : null));
    if (!source) return;
    const theme = cloneTheme(source);
    themeRuntime.cached = { ...cached, theme };
    applyTheme(theme);
  } catch {
    /* 无可用缓存时交由服务端主题初始化。 */
  }
}

function rememberSavedTheme(data, systemDark) {
  if (!data?.current || typeof data.current !== 'object') throw new Error('没有收到有效的主题数据');
  const theme = cloneTheme(data.current);
  if (Array.isArray(data.presets)) themeRuntime.presets = data.presets;
  themeRuntime.saved = { ...data, theme, effectiveMode: effectiveModeOf(theme, systemDark) };
  themeRuntime.loadError = '';
}

async function loadTheme() {
  const systemDark = themeSystemDark();
  try {
    const data = await api('/api/theme?systemDark=' + (systemDark ? '1' : '0'));
    rememberSavedTheme(data, systemDark);
    applyTheme(pendingTheme || themeRuntime.saved.theme);
  } catch (error) {
    themeRuntime.loadError = error.message || String(error);
  } finally {
    themeRuntime.loading = false;
    updateThemeStatus();
    void flushThemeSave();
  }
}

function themeStatusEl() {
  return document.querySelector('#theme-status');
}

function setThemeStatus(message, tone) {
  const node = themeStatusEl();
  if (!node) return;
  node.textContent = message || '';
  node.className = 'theme-status' + (tone ? ' ' + tone : '');
}

function themePresetLabel(id) {
  const preset = themePresetById(id);
  return (preset && (preset.name || preset.id)) || id || THEME_DEFAULT.preset;
}

function effectiveThemeWarnings() {
  const saved = themeRuntime.saved;
  if (!saved) return [];
  const mode = document.documentElement.dataset.mode;
  const list = mode === 'dark' ? saved.warningsDark : saved.warningsLight;
  return Array.isArray(list) ? list : Array.isArray(saved.warnings) ? saved.warnings : [];
}

function themeSummaryText() {
  const theme = themeRuntime.current || cloneTheme(THEME_DEFAULT);
  const effectiveMode = document.documentElement.dataset.mode === 'dark' ? 'dark' : 'light';
  const effectiveLabel = effectiveMode === 'dark' ? '深色' : '浅色';
  const modeText = theme.mode === 'auto' ? '跟随系统（当前' + effectiveLabel + '）' : effectiveLabel;
  return themePresetLabel(theme.preset) + ' · ' + modeText;
}

function updateThemeStatus() {
  if (pendingTheme) {
    if (themeSaveError) {
      const retry = pendingThemeStored ? '。所选配色仍待保存，重开后将重试。' : '。所选配色只保留在此页，请重新选择以重试。';
      setThemeStatus('保存失败：' + themeSaveError + retry, 'err');
    } else {
      setThemeStatus((savingTheme === pendingTheme ? '正在保存 · ' : '待保存 · ') + themeSummaryText(), '');
    }
    return;
  }
  if (themeRuntime.loading) return;
  if (themeRuntime.loadError) {
    setThemeStatus('主题读取失败：' + themeRuntime.loadError + '（使用本地配色）', 'err');
    return;
  }
  const messages = effectiveThemeWarnings()
    .map((warning) => (warning && typeof warning === 'object' ? warning.message || warning.code : String(warning || '')))
    .filter(Boolean);
  const summary = (themeSavedByPage ? '已保存 · ' : '') + themeSummaryText();
  setThemeStatus(messages.length ? summary + ' · ' + messages.join('；') : summary,
    messages.length ? 'warn' : themeSavedByPage ? 'ok' : '');
}

function syncThemeControls() {
  const theme = themeRuntime.current || cloneTheme(THEME_DEFAULT);
  const root = document.documentElement;
  const effectiveMode = root.dataset.mode === 'dark' ? 'dark' : 'light';
  const vars = themeRuntime.vars || {};
  document.querySelectorAll('#theme-mode [data-mode]').forEach((node) => {
    const active = node.dataset.mode === theme.mode;
    node.classList.toggle('active', active);
    node.setAttribute('aria-pressed', active ? 'true' : 'false');
  });
  document.querySelectorAll('#theme-presets [data-preset]').forEach((node) => {
    const preset = themePresetById(node.dataset.preset);
    const active = node.dataset.preset === theme.preset;
    node.classList.toggle('active', active);
    node.setAttribute('aria-pressed', active ? 'true' : 'false');
    if (preset) {
      const colors = preset[effectiveMode];
      for (const key of ['paper', 'surface', 'accent', 'ink']) {
        const color = normalizeThemeHex(colors?.['--' + key]);
        if (color) node.style.setProperty('--sample-' + key, color);
      }
      const nameEl = node.querySelector('.theme-card-name');
      if (nameEl && preset.name) nameEl.textContent = preset.name;
      const descEl = node.querySelector('.theme-card-desc');
      if (descEl && preset.description) descEl.textContent = preset.description;
      node.title = preset.description ? preset.name + ' · ' + preset.description : preset.name || node.dataset.preset;
    }
  });
  const accentColor = document.querySelector('#accent-color');
  const accentDefault =
    accentColor && (effectiveMode === 'dark' ? accentColor.dataset.defaultDark : accentColor.dataset.defaultLight);
  const accentEffective = theme.accent || vars['--accent'] || accentDefault || '#c96442';
  if (accentColor) accentColor.value = accentEffective;
  const accentHex = document.querySelector('#accent-hex');
  if (accentHex) accentHex.value = theme.accent || vars['--accent'] || accentEffective;
  document.querySelectorAll('#module-colors [data-module]').forEach((row) => {
    const key = row.dataset.module;
    const input = row.querySelector('input[type="color"]');
    const inputDefault = input ? (effectiveMode === 'dark' ? input.dataset.defaultDark : input.dataset.defaultLight) : null;
    const color =
      (theme.modules && theme.modules[key]) ||
      vars[THEME_MODULE_VARS[key]] ||
      inputDefault ||
      DEFAULT_MODULE_COLORS[key] ||
      accentEffective;
    if (input) input.value = color;
    row.querySelectorAll('[data-color-hex], .module-hex, .module-color-hex, code').forEach((node) => {
      if (node !== input) node.textContent = String(color).toUpperCase();
    });
  });
  const preview = document.querySelector('#theme-preview');
  if (preview) {
    preview.dataset.preset = theme.preset;
    preview.dataset.mode = effectiveMode;
    preview.style.setProperty('--preview-accent', vars['--accent'] || '');
    for (const key of THEME_MODULE_KEYS) preview.style.setProperty(THEME_MODULE_VARS[key], vars[THEME_MODULE_VARS[key]] || DEFAULT_MODULE_COLORS[key] || '');
    preview.title = '当前：' + themeSummaryText();
  }
  syncSidebarThemeToggle(effectiveMode);
}

function syncSidebarThemeToggle(mode = document.documentElement.dataset.mode) {
  const btn = document.querySelector('#sidebar-theme-toggle');
  if (!btn) return;
  const dark = mode === 'dark';
  btn.title = dark ? '切换为浅色模式' : '切换为深色模式';
  btn.setAttribute('aria-label', btn.title);
  btn.replaceChildren(quotaIcon(dark ? 'Sun' : 'Moon'));
}

function restorePendingTheme() {
  try {
    const raw = localStorage.getItem(THEME_PENDING_KEY);
    if (!raw || raw.length > 512) return;
    const theme = JSON.parse(raw);
    if (!theme || !/^[a-z]{1,16}$/.test(theme.preset) || !THEME_MODES.includes(theme.mode)) return;
    pendingTheme = cloneTheme(theme);
    pendingThemeStored = true;
    applyTheme(pendingTheme);
    updateThemeStatus();
  } catch {
    /* 存储不可用或待办已损坏时继续正常加载。 */
  }
}

function previewAndSaveTheme(theme) {
  pendingTheme = cloneTheme(theme);
  themeSaveError = '';
  pendingThemeStored = false;
  try {
    // 先记下选择，即使关掉页面时防抖计时尚未触发，也可以重试。
    localStorage.setItem(THEME_PENDING_KEY, JSON.stringify(pendingTheme));
    pendingThemeStored = true;
  } catch {
    /* 存储不可用时仍尝试正常保存。 */
  }
  if (themeSaveTimer !== null) clearTimeout(themeSaveTimer);
  themeSaveTimer = setTimeout(() => {
    themeSaveTimer = null;
    void flushThemeSave();
  }, 300);
  applyTheme(pendingTheme);
  updateThemeStatus();
}

async function flushThemeSave() {
  if (themeRuntime.loading || savingTheme || themeSaveTimer !== null || !pendingTheme) return;
  const payload = pendingTheme;
  savingTheme = payload;
  themeSaveError = '';
  updateThemeStatus();
  const systemDark = themeSystemDark();
  try {
    const data = await api('/api/theme?systemDark=' + (systemDark ? '1' : '0'), { method: 'PUT', body: payload });
    rememberSavedTheme(data, systemDark);
  } catch (error) {
    if (pendingTheme === payload) themeSaveError = error.message || String(error);
  } finally {
    savingTheme = null;
  }
  // 只处理当前版本。期间的操作共用同一个待办，旧响应不会盖掉当前预览。
  if (pendingTheme !== payload) {
    void flushThemeSave();
    return;
  }
  if (!themeSaveError) {
    try {
      if (localStorage.getItem(THEME_PENDING_KEY) === JSON.stringify(payload)) localStorage.removeItem(THEME_PENDING_KEY);
    } catch {
      /* 留下的待办在下次打开时可以安全重试。 */
    }
    pendingTheme = null;
    themeSavedByPage = true;
    applyTheme(themeRuntime.saved.theme);
  }
  updateThemeStatus();
}

function themeAllModulesEmpty(modules) {
  return !modules || THEME_MODULE_KEYS.every((key) => !modules[key]);
}

function setThemeMode(mode) {
  if (!THEME_MODES.includes(mode)) return;
  previewAndSaveTheme({ ...cloneTheme(themeRuntime.current), mode });
}

function selectThemePreset(presetId) {
  if (!presetId) return;
  previewAndSaveTheme({ ...THEME_DEFAULT, preset: presetId, mode: cloneTheme(themeRuntime.current).mode });
}

function setThemeAccent(value) {
  const hex = normalizeThemeHex(value);
  if (!hex) return;
  previewAndSaveTheme({ ...cloneTheme(themeRuntime.current), accent: hex, preset: 'custom' });
}

function resetThemeAccent() {
  const next = cloneTheme(themeRuntime.current);
  next.accent = null;
  next.preset = themeAllModulesEmpty(next.modules) ? 'claude' : 'custom';
  previewAndSaveTheme(next);
}

function setThemeModuleColor(key, value) {
  if (!THEME_MODULE_KEYS.includes(key)) return;
  const hex = normalizeThemeHex(value);
  if (!hex) return;
  const next = cloneTheme(themeRuntime.current);
  next.modules[key] = hex;
  next.preset = 'custom';
  previewAndSaveTheme(next);
}

function resetThemeModuleColor(key) {
  if (!THEME_MODULE_KEYS.includes(key)) return;
  const next = cloneTheme(themeRuntime.current);
  next.modules[key] = null;
  next.preset = next.accent || !themeAllModulesEmpty(next.modules) ? 'custom' : 'claude';
  previewAndSaveTheme(next);
}

function onThemeClick(event) {
  const target = event.target && event.target.closest ? event.target : null;
  if (!target) return;
  const modeButton = target.closest('#theme-mode [data-mode]');
  if (modeButton) {
    setThemeMode(modeButton.dataset.mode);
    return;
  }
  const presetCard = target.closest('#theme-presets [data-preset]');
  if (presetCard) {
    selectThemePreset(presetCard.dataset.preset);
    return;
  }
  if (target.closest('#accent-reset')) {
    resetThemeAccent();
    return;
  }
  const moduleRow = target.closest('#module-colors [data-module]');
  if (moduleRow && target.closest('button')) {
    resetThemeModuleColor(moduleRow.dataset.module);
  }
}

function onThemeInput(event) {
  const target = event.target;
  if (!target || !target.matches) return;
  if (target.id === 'accent-color' || target.id === 'accent-hex') {
    setThemeAccent(target.value);
    return;
  }
  if (target.matches('#module-colors input[type="color"]')) {
    const row = target.closest('[data-module]');
    if (row) setThemeModuleColor(row.dataset.module, target.value);
  }
}

function refreshThemeViews() {
  try {
    if (state.usage) renderUsage(state.usage);
    if (state.dailyData) renderActiveHistoryView(state.dailyData);
    if (state.data) render();
  } catch {
    /* 主题刷新图表失败不影响页面 */
  }
}

/** 图表用色：优先 CSS 变量（主题），保留回退。 */
function themeColor(varName, fallback) {
  try {
    const value = getComputedStyle(document.documentElement).getPropertyValue(varName).trim();
    if (value) return value;
  } catch {
    /* ignore */
  }
  return fallback;
}

function moduleColor(kind, fallback) {
  if (kind === 'codex') return themeColor('--mod-codex', fallback || DEFAULT_MODULE_COLORS.codex);
  if (kind === 'deepseek') return themeColor('--mod-deepseek', fallback || DEFAULT_MODULE_COLORS.deepseek);
  if (kind === 'opencode-go' || kind === 'opencode') return themeColor('--mod-opencode', fallback || DEFAULT_MODULE_COLORS.opencodeGo);
  if (kind === 'relay') return themeColor('--mod-relay', fallback || DEFAULT_MODULE_COLORS.relay);
  if (kind === 'antigravity') return document.documentElement.dataset.mode === 'dark' ? '#7baaf7' : '#2563eb';
  if (kind === 'gemini-web' || kind === 'geminiWeb') return document.documentElement.dataset.mode === 'dark' ? '#c084fc' : '#7c3aed';
  return themeColor('--mod-other', fallback || DEFAULT_MODULE_COLORS.other);
}

const themeMediaQuery = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;
function onSystemThemeChange() {
  const theme = themeRuntime.current;
  if (!theme || theme.mode !== 'auto') return;
  applyTheme(theme);
  updateThemeStatus();
}

if (themeMediaQuery) {
  if (themeMediaQuery.addEventListener) themeMediaQuery.addEventListener('change', onSystemThemeChange);
  else if (themeMediaQuery.addListener) themeMediaQuery.addListener(onSystemThemeChange);
}
document.addEventListener('click', onThemeClick);
document.addEventListener('input', onThemeInput);
document.addEventListener('change', onThemeInput);
window.addEventListener('online', flushThemeSave);

// 尽早应用缓存主题（DOM 已解析、脚本在 body 尾部），再异步拉取服务端主题。
applyThemeCache();
restorePendingTheme();


function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

async function api(path, options = {}) {
  const response = await fetch(path, {
    headers: { 'Content-Type': 'application/json' },
    ...options,
    body: options.body ? JSON.stringify(options.body) : undefined
  });
  let payload = null;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }
  if (!response.ok) {
    const base = (payload && payload.error) || 'HTTP ' + response.status + (response.statusText ? ' ' + response.statusText : '');
    const hint =
      response.status === 405
        ? '（该接口不支持此操作）'
        : response.status === 400
          ? ''
          : response.status >= 500
            ? '（服务端内部错误，稍后重试）'
            : '';
    throw new Error(base + hint);
  }
  return payload;
}

function clampPercent(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(100, n));
}

function levelClass(percent) {
  if (percent === null || percent === undefined) return '';
  if (percent >= 80) return 'danger';
  if (percent >= 50) return 'warn';
  return '';
}

function fmtMoney(value, unit) {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return '—';
  const n = Math.abs(Number(value)) >= 1000 ? Number(value).toFixed(0) : Number(value).toFixed(2);
  if (unit === 'USD') return `$${n}`;
  if (unit === 'CNY') return `¥${n}`;
  if (unit === 'CREDITS') return `${n} 积分`;
  return `${n} ${unit || ''}`.trim();
}

function fmtPercent(value) {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return '—';
  return `${Math.round(Number(value))}%`;
}

// F7：超长名称展示截断（title 保留全文）与额度百分比 clamp（0-100）
const DISPLAY_NAME_LIMIT = 48;
const PLAN_NAME_LIMIT = 24;

function truncateText(value, max) {
  const text = String(value === null || value === undefined ? '' : value);
  const limit = Number.isFinite(Number(max)) && Number(max) > 0 ? Math.floor(Number(max)) : DISPLAY_NAME_LIMIT;
  return text.length > limit ? text.slice(0, Math.max(1, limit - 1)) + '…' : text;
}

function setDisplayText(node, value, max) {
  if (!node) return node;
  const full = String(value === null || value === undefined ? '' : value);
  node.textContent = truncateText(full, max);
  if (node.textContent !== full && full) node.title = full;
  return node;
}

function clampQuotaPercent(value) {
  if (value === null || value === undefined) return null;
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  return Math.max(0, Math.min(100, n));
}

function fmtQuotaPercent(value) {
  const n = clampQuotaPercent(value);
  return n === null ? '—' : Math.round(n) + '%';
}

/** 路径展示：把本机用户目录缩成 ~，避免页面/接口路径泄露完整用户名。 */
function shortenDisplayPath(value) {
  const text = String(value || '');
  if (!text) return '';
  if (text.indexOf('~') === 0) return text;
  let match = text.match(/^[A-Za-z]:[\\/]Users[\\/][^\\/]+[\\/](.*)$/);
  if (match) return '~\\' + match[1];
  match = text.match(/^[A-Za-z]:[\\/]Documents and Settings[\\/][^\\/]+[\\/](.*)$/i);
  if (match) return '~\\' + match[1];
  match = text.match(/^(?:[A-Za-z]:)?[\\/]home[\\/][^\\/]+[\\/](.*)$/);
  if (match) return '~/' + match[1];
  return text;
}

function fmtTokens(value) {
  const n = Number(value) || 0;
  if (n >= 1e8) return `${(n / 1e8).toFixed(2)} 亿`;
  if (n >= 1e4) return `${(n / 1e4).toFixed(1)} 万`;
  return String(n);
}

function usageTile({ name, total, cost, detail, badge, className, title }) {
  const card = el('article', `usage-card ${className || ''}`.trim());
  if (title) card.title = title;
  const top = el('div', 'usage-top');
  top.append(el('span', 'usage-name', name));
  if (badge) top.append(el('span', 'usage-badge', badge));
  card.append(top);
  const totalEl = el('div', 'usage-total', fmtTokens(total));
  totalEl.append(el('small', '', 'tokens'));
  card.append(totalEl);
  const costEl = el('div', `usage-cost ${cost && cost.muted ? 'muted' : ''}`.trim(), cost ? cost.text : '');
  card.append(costEl);
  card.append(el('div', 'usage-detail', detail));
  return card;
}

// F7/H4：图表取色走主题变量（--mod-*），未配置时回退 Claude 土色系
function usagePalette() {
  const codex = moduleColor('codex', '#c15f3c');
  const deepseek = moduleColor('deepseek', '#bb8a52');
  const opencode = moduleColor('opencode', '#7e8f6b');
  const dark = document.documentElement.dataset.mode === 'dark';
  const antigravity = dark ? '#7baaf7' : '#2563eb';
  const geminiWeb = dark ? '#c084fc' : '#7c3aed';
  return {
    codex: [
      [codex, mixThemeHex(codex, '#ffffff', 0.26) || codex],
      [mixThemeHex(codex, '#000000', 0.2) || codex, codex],
      [deepseek, mixThemeHex(deepseek, '#ffffff', 0.26) || deepseek]
    ],
    deepseek: [deepseek, mixThemeHex(deepseek, '#ffffff', 0.26) || deepseek],
    opencode: [opencode, mixThemeHex(opencode, '#ffffff', 0.2) || opencode],
    antigravity: [antigravity, mixThemeHex(antigravity, '#ffffff', 0.24) || antigravity],
    geminiWeb: [geminiWeb, mixThemeHex(geminiWeb, '#ffffff', 0.24) || geminiWeb]
  };
}

// 图标只反映显示渠道。订阅和金额仍使用原始账号及路由。
function providerMark(channel) {
  if (channel === 'opencode' || channel === 'opencodeOther') return openCodeMark();
  const className = {
    codex: 'openai-mark', deepseek: 'deepseek-mark', 'deepseek-platform': 'deepseek-mark',
    antigravity: 'google-emblem ag-icon', geminiWeb: 'google-emblem gemini-icon'
  }[channel];
  if (!className) return null;
  const icon = el('i', className);
  icon.setAttribute('aria-hidden', 'true');
  return icon;
}

function overviewAmount(node, text) {
  const parts = /^(.*) ([万亿])$/.exec(text);
  if (parts) node.append(parts[1], ' ', el('span', 'ub-unit', parts[2]));
  else node.textContent = text;
  return node;
}

function usageBreakdownItem(channel, name, value, metaLeft, share, palette, tag = '') {
  const item = el('div', 'ub-item');
  item.dataset.seriesKey = channel + 'Tokens';
  if (value != null && Number.isFinite(Number(value))) {
    item.title = `精确值：${Number(value).toLocaleString('en-US')} tokens`;
  }
  const color = palette[0];
  item.style.setProperty('--ub-color', color);
  item.style.setProperty('--ub-color2', palette[1] || color);
  const head = el('div', 'ub-name');
  head.append(providerMark(channel), el('span', 'ub-label', name));
  if (tag) head.append(el('span', 'ub-tag', tag));
  item.append(head);
  item.append(overviewAmount(el('div', 'ub-value'), value == null ? '—' : fmtTokens(value)));
  // 不在数值与「亿、万」之间换行。
  const meta = metaLeft.replace(/(\d) (?=[亿万])/g, '$1\u00a0');
  item.append(el('div', 'ub-meta', meta), el('span', 'ub-share', fmtShare(share)));
  const bar = el('div', 'ub-bar');
  const fill = el('i');
  fill.style.width = `${Math.min(100, share)}%`;
  bar.append(fill);
  item.append(bar);
  return item;
}

// 只读与总览相同的逐日归档，每条线按本渠道峰值缩放。累计及进度条不参与绘图。
function updateChannelTrends(days) {
  const ready = !state.dailyFailed && days.length >= 2 && days.every(({ date }, i) =>
    i === 0 || Date.parse(date) - Date.parse(days[i - 1].date) === 86400000);
  for (const item of usageCardsEl.querySelectorAll('.ub-item[data-series-key]')) {
    item.querySelector('.ub-trend')?.remove();
    item.querySelector('.ub-window')?.remove();
    if (!ready) continue;
    const key = item.dataset.seriesKey;
    const values = days.map(d => d[key]);
    if (values.some(v => !Number.isSafeInteger(v) || v < 0)) continue;
    const peak = Math.max(...values);
    if (!peak) continue;
    const trend = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    trend.setAttribute('class', 'ub-trend');
    trend.setAttribute('viewBox', '0 0 96 26');
    trend.setAttribute('role', 'img');
    const title = document.createElementNS(trend.namespaceURI, 'title');
    title.textContent = `${dateSpan(days)} · 按日归档 · 峰值 ${fmtTokens(peak)} tokens`;
    trend.setAttribute('aria-label', title.textContent);
    const line = document.createElementNS(trend.namespaceURI, 'polyline');
    const points = values.map((v, i) => `${(2 + i * 92 / (values.length - 1)).toFixed(1)},${(24 - 21 * v / peak).toFixed(1)}`).join(' ');
    line.setAttribute('points', points);
    const area = document.createElementNS(trend.namespaceURI, 'polygon');
    area.setAttribute('points', `2,24 ${points} 94,24`);
    trend.append(title, area, line);
    item.querySelector('.ub-name').append(trend);
    // 没有账号明细的单渠道补上图表区间和最近一次记录，不改变累计值。
    const meta = item.querySelector('.ub-meta');
    if (meta.classList.contains('ub-accounts') || !['deepseekTokens', 'geminiWebTokens'].includes(key)) continue;
    const recent = el('div', 'ub-window');
    const sum = values.reduce((n, v) => n + v, 0);
    const last = days[values.findLastIndex(v => v > 0)].date;
    recent.title = `${dateSpan(days)} · 按日归档 ${sum.toLocaleString('zh-CN')} tokens`;
    recent.append(el('span', '', `近 ${days.length} 天用量`), el('span', 'ub-account-value', fmtTokens(sum)),
      el('span', '', '最近活跃日'), el('span', 'ub-account-value', last));
    meta.append(recent);
  }
}

function fmtShare(percent) {
  return percent > 0 && percent < 0.05 ? '<0.1%' : percent.toFixed(1) + '%';
}

const usageShareEl = document.querySelector('#usage-share-chart');
const usageShareContent = document.querySelector('#usage-share-content');
const usageShareList = document.querySelector('#usage-share-list');
const usageShareEmpty = document.querySelector('#usage-share-empty');
let usageShareChart = null;

new ResizeObserver(() => {
  if (usageShareEl.clientWidth && usageShareEl.clientHeight) usageShareChart?.resize();
}).observe(usageShareEl);

function disposeUsageShare() {
  usageShareChart?.dispose();
  usageShareChart = null;
}

const shareScopeEl = document.querySelector('#share-scope');
const shareCaptionEl = document.querySelector('#share-caption');
let shareScope = 'period';
let displayedArchive = null;

function setShareScope(scope) {
  shareScope = scope;
  for (const button of shareScopeEl.querySelectorAll('button')) {
    const selected = button.dataset.scope === scope;
    button.setAttribute('aria-pressed', String(selected));
    button.classList.toggle('active', selected);
  }
}

function showEmptyShare(message) {
  disposeUsageShare();
  usageShareContent.hidden = true;
  usageShareEmpty.hidden = false;
  usageShareEmpty.textContent = message;
  shareCaptionEl.textContent = '';
  displayedArchive = null;
  document.querySelector('#usage-share-total').textContent = '';
  usageShareList.replaceChildren();
}

shareScopeEl.addEventListener('click', (event) => {
  const button = event.target.closest('button[data-scope]');
  if (!button || button.dataset.scope === shareScope) return;
  setShareScope(button.dataset.scope);
  if (shareScope === 'lifetime') {
    if (state.usage) renderUsage(state.usage);
    else showEmptyShare(state.usageFailed ? '累计用量读取失败' : '正在读取累计用量…');
  } else if (state.dailyData) {
    renderTotalChart(state.dailyData);
  } else {
    showEmptyShare(state.dailyFailed ? '每日归档读取失败' : '正在读取每日归档…');
  }
});

function renderUsageShare(sources, totalTokens, caption) {
  shareCaptionEl.textContent = caption;
  displayedArchive = shareScope === 'period' && totalRange === 'all' ? sources : null;
  renderArchiveDifference();
  const parts = sources.filter(({ value }) => value > 0);
  usageShareContent.hidden = parts.length === 0;
  usageShareEmpty.hidden = parts.length > 0;
  usageShareEmpty.textContent = shareScope === 'period' ? '所选时段暂无已记录的用量' : '暂无已记录的用量';
  document.querySelector('#usage-share-total').textContent = fmtTokens(totalTokens);
  usageShareList.replaceChildren(...parts.map(({ name, value, color }) => {
    const row = el('li', 'usage-share-item');
    row.title = `${name} · ${value.toLocaleString('zh-CN')} tokens`;
    const dot = el('span', 'usage-share-dot');
    dot.style.backgroundColor = color;
    const details = el('div', 'usage-share-details');
    details.append(el('span', 'usage-share-name', name), el('span', 'usage-share-value', fmtTokens(value) + ' tokens'));
    row.append(dot, details, el('span', 'usage-share-percent', fmtShare(value / totalTokens * 100)));
    return row;
  }));

  if (!parts.length) {
    disposeUsageShare();
    return;
  }
  const echarts = echartsLib();
  if (!echarts || !usageShareEl.clientWidth || !usageShareEl.clientHeight) return;
  usageShareChart ??= echarts.init(usageShareEl, null, { renderer: 'canvas' });
  usageShareChart.setOption({
    animation: false,
    tooltip: {
      trigger: 'item',
      confine: true,
      backgroundColor: themeColor('--surface', '#fffefb'),
      borderColor: themeColor('--line', '#e4dfd2'),
      textStyle: { color: themeColor('--ink', '#1f1e1d') },
      formatter: ({ name, value }) => `${name}<br>${fmtTokens(value)} tokens · ${escapeHtml(fmtShare(value / totalTokens * 100))}`
    },
    series: [{
      type: 'pie',
      radius: ['62%', '90%'],
      label: { show: false },
      labelLine: { show: false },
      data: parts.map(({ name, value, color }) => ({ name, value, itemStyle: { color } }))
    }]
  }, true);
}

function recordedTokens(channel) {
  const total = Number(channel?.tokens?.total);
  return Number.isFinite(total) && total > 0 ? total : 0;
}

function recordedGoTokens(channel, other) {
  if (channel?.scope === 'subscriptions') return recordedTokens(channel);
  // OpenCode 的聚合包含其它路由。按唯一来源求和，避免重复订阅重复计数。
  const providers = Object.values(channel?.providers || {});
  const aggregate = providers.length
    ? providers.reduce((sum, provider) => sum + recordedTokens(provider), 0)
    : recordedTokens(channel);
  return Math.max(0, aggregate - recordedTokens(other));
}

// 总览的短期数字来自每日存档，独立于累计接口和热力图的筛选。
function recordedStat(label, value, description) {
  const stat = el('div', 'recorded-stat');
  const text = value > 0 ? (value < 1 ? '<1' : fmtTokens(Math.round(value))) : '—';
  stat.append(el('span', 'recorded-label', label), el('strong', 'recorded-value', text));
  const amount = value > 0 ? `${value.toLocaleString('zh-CN', { maximumFractionDigits: 2 })} tokens` : '暂无已记录用量';
  stat.title = `${description} · ${amount}`;
  return stat;
}

// 只展示本机能确认的来源，不把路由金额或 token 再加到账户合计中。
function renderByomBreakdown() {
  const summaryCard = usageCardsEl.querySelector?.('.usage-summary') || null;
  let box = (summaryCard && summaryCard.querySelector?.('#byom-breakdown')) || document.querySelector('#byom-breakdown');
  const usage = state.usage;
  const recorded = usage && recordedUsage(usage);
  const { codex, opencode, antigravity } = recorded || {};
  const cx = codex?.byom;
  const go = opencode?.byom;
  if (!cx?.requests && !go?.requests) {
    box?.remove?.();
    state.byomOpen = false;
    return;
  }
  let needsMount = false;
  if (box) {
    state.byomOpen = Boolean(box.open);
    if (summaryCard && box.parentNode && box.parentNode !== summaryCard) {
      box.remove?.();
      box = null;
    }
  }
  const previous = box;
  const restoreFocus = Boolean(previous && previous.querySelector('summary') === document.activeElement);
  if (!box) {
    box = el('details', 'byom-breakdown');
    box.id = 'byom-breakdown';
    box.open = Boolean(state.byomOpen);
    if (typeof box.addEventListener === 'function') {
      box.addEventListener('toggle', () => { state.byomOpen = Boolean(box.open); });
    }
    needsMount = true;
  }
  const fmt = n => Number(n || 0).toLocaleString('zh-CN');
  const short = typeof fmtTokens === 'function' ? fmtTokens : n => fmt(n);
  const palette = typeof usagePalette === 'function' ? usagePalette() : null;
  const amountNodeSafe = (tag, className, text) =>
    typeof overviewAmount === 'function' ? overviewAmount(el(tag, className), text) : el(tag, className, text);
  const iconOf = channel => (typeof providerMark === 'function' ? providerMark(channel) : null);
  const palColor = (entry, fallback) => {
    const c = Array.isArray(entry) ? entry[0] : entry;
    return typeof c === 'string' ? c : fallback;
  };
  const cxColor = palColor(palette?.codex?.[0], '#c15f3c');
  const goColor = palColor(palette?.opencode?.[0], '#7e8f6b');
  const agColor = palColor(palette?.antigravity?.[0], '#2563eb');
  const routeCards = [];
  const routeCard = ({ color, channel, title, count, amount, exact, note, pairs, extraPairs }) => {
    const card = el('section', 'byom-route');
    card.style?.setProperty('--route-color', color);
    const head = el('div', 'byom-route-head');
    const nameWrap = el('div', 'byom-route-title');
    const icon = iconOf(channel);
    if (icon) nameWrap.append(icon);
    nameWrap.append(el('h3', '', title));
    head.append(nameWrap, el('span', 'ub-tag', fmt(count) + ' 次'));
    const metric = el('div', 'byom-route-metric');
    metric.append(amountNodeSafe('strong', '', short(amount)), el('span', 'byom-exact', fmt(exact) + ' tokens'));
    card.append(head, metric, el('p', 'byom-route-note', note));
    const list = el('div', 'byom-route-pairs');
    for (const [label, value] of pairs) {
      const line = el('div', 'byom-route-pair');
      line.append(el('span', '', label), el('b', '', fmt(value)));
      list.append(line);
    }
    for (const [label, value] of extraPairs || []) {
      const line = el('div', 'byom-route-pair byom-route-pair-muted');
      line.append(el('span', '', label), el('b', '', fmt(value)));
      list.append(line);
    }
    if (pairs.length || (extraPairs && extraPairs.length)) card.append(list);
    return card;
  };
  const modelPairs = route => (route.models || []).map(m => [m.model, m.total]);
  if (cx?.requests) {
    routeCards.push(routeCard({
      color: cxColor, channel: 'codex', title: 'Codex 路由',
      count: cx.requests, amount: cx.tokens.total, exact: cx.tokens.total,
      note: cx.includedInLocal ? '计入本机估算' : (cx.accountName ? '已登记至 ' + cx.accountName + '，账户累计不再加一次' : '仅列来源，账户累计不再加一次'),
      pairs: modelPairs(cx)
    }));
  }
  if (go?.requests) {
    const goTarget = go.subscriptionId
      ? goAccount({ name: go.subscriptionName, subscription: go.subscriptionId }).label
      : '';
    routeCards.push(routeCard({
      color: goColor, channel: 'opencode', title: 'OpenCode Go 路由',
      count: go.requests, amount: go.tokens.total, exact: go.tokens.total,
      note: goTarget ? '已登记至 ' + goTarget + ' 订阅，计入 Go 合计' : '计入 Go 合计，未绑定到具体订阅',
      pairs: modelPairs(go)
    }));
  }
  let nativeLive = null;
  let nativeTotal = 0;
  if (antigravity) {
    const pools = Object.values(antigravity.byPool || {});
    const poolSum = pools.reduce((n, p) => n + Number(p?.total || 0), 0);
    nativeTotal = recorded.antigravityTokens;
    if (pools.length && poolSum <= nativeTotal) {
      nativeLive = poolSum;
      routeCards.push(routeCard({
        color: agColor, channel: 'antigravity', title: '反重力原生',
        count: antigravity.requests || 0, amount: nativeLive, exact: nativeLive,
        note: '仅列本机可读记录，历史归档单独保留',
        pairs: [],
        extraPairs: [
          ['归档比本机多', nativeTotal - nativeLive],
          ['含历史归档', nativeTotal]
        ]
      }));
    }
  }
  const summary = el('summary', 'byom-summary');
  const title = el('span', 'byom-title');
  const titleIcon = iconOf('antigravity');
  if (titleIcon) title.append(titleIcon);
  title.append(el('span', '', '反重力分账与核对'));
  const chips = el('span', 'byom-chips');
  const addChip = (color, name, value, exact) => {
    const chip = el('span', 'byom-chip');
    chip.title = name + '：' + fmt(exact) + ' tokens';
    const dot = el('i', 'byom-dot');
    if (dot.style) dot.style.backgroundColor = color;
    chip.append(dot, name + ' ', el('b', '', short(value)));
    chips.append(chip);
  };
  if (cx?.requests) addChip(cxColor, 'Codex 路由', cx.tokens.total, cx.tokens.total);
  if (go?.requests) addChip(goColor, 'Go 路由', go.tokens.total, go.tokens.total);
  if (nativeLive != null) addChip(agColor, '原生本机', nativeLive, nativeLive);
  summary.append(title, chips, el('span', 'byom-toggle'));
  const body = el('div', 'byom-body');
  const routes = el('div', 'byom-routes');
  routes.append(...routeCards);
  body.append(routes);
  const notes = el('div', 'byom-notes');
  const note = text => notes.append(el('p', '', text));
  const unit = state.usageFailed ? '累计更新失败，沿用上次数据' : '单位为 token';
  const stale = codex?.accounts?.filter(a => a.cached) || [];
  const extra = stale.length ? '，含 ' + stale.length + ' 个历史快照' : '';
  note(unit + (cx && !cx.includedInLocal ? '。Codex 账户累计 ' + fmt(recorded.codexTokens) + extra + '。' : '。'));
  const daily = state.dailyData;
  const first = daily?.history?.firstDate;
  if (!state.usageFailed && !state.dailyFailed && first && daily.series?.[0]?.date <= first && daily.totals) {
    const labels = { codexTokens:'Codex', deepseekTokens:'DeepSeek', opencodeTokens:'OpenCode Go',
      opencodeOtherTokens:'其它路由', antigravityTokens:'反重力原生', geminiWebTokens:'Gemini 网页' };
    const provisional = daily.series.reduce((n, d) => n + (d.codexByomLocal ? d.codexByomTokens || 0 : 0), 0);
    const deltas = Object.entries(labels).map(([key, label]) => {
      const amount = Number(daily.totals[key] || 0) - recorded[key];
      if (key === 'codexTokens' && amount === provisional && provisional > 0) label += ' 本机估算';
      return { label, amount };
    }).filter(d => d.amount);
    if (deltas.length) {
      const gap = deltas.reduce((n, d) => n + d.amount, 0);
      const titleText = gap ? '全部按日归档比累计' + (gap > 0 ? '多 ' : '少 ') + fmt(Math.abs(gap)) : '归档和累计合计相同';
      note(titleText + '，差额来自 ' + deltas.map(d => d.label + (d.amount > 0 ? ' +' : ' −') + fmt(Math.abs(d.amount))).join(' 和 ') + '。');
    }
  }
  if (opencode?.partial || opencode?.claw?.partial) note('部分本机用量暂时无法核对。');
  const subs = opencode?.subs?.filter(s => s.provider) || [];
  if (go?.requests && subs.length) {
    const subsCard = el('section', 'byom-subs-card');
    const subsHead = el('div', 'byom-subs-head');
    const goIcon = iconOf('opencode');
    if (goIcon) subsHead.append(goIcon);
    subsHead.append(el('h4', '', 'OpenCode Go 各订阅与回执'));
    const subsTotal = el('span', 'byom-subs-total');
    subsTotal.append(amountNodeSafe('strong', '', fmt(recorded.opencodeTokens)), ' tokens');
    subsHead.append(subsTotal);
    subsCard.append(subsHead);
    const wrap = el('div', 'byom-table-wrap');
    const table = el('table', 'byom-table');
    const header = table.createTHead().insertRow();
    const hasBoundGoByom = Boolean(go?.subscriptionId && subs.some(s => s.byom?.requests));
    const columns = hasBoundGoByom
      ? ['来源', '会话记录', '另计 Claw', '反重力 BYOM', '合计']
      : ['来源', '会话记录', '另计 Claw', '合计'];
    for (const label of columns) header.append(el('th', '', label));
    const tbody = table.createTBody();
    const cell = (tr, value, isName = false) => {
      const td = tr.insertCell();
      if (isName) {
        const name = el('span', 'byom-sub-name');
        if (value.icon) name.append(value.icon);
        name.append(el('span', '', value.label));
        td.append(name);
      } else {
        td.textContent = value;
      }
    };
    for (const s of subs) {
      const tr = tbody.insertRow();
      const account = goAccount(s);
      cell(tr, { label: account.label, icon: typeof goAccountMark === 'function' ? goAccountMark(account.kind) : null }, true);
      cell(tr, s.status ? '待核对' : fmt(s.dshTokens ?? s.tokens.total));
      cell(tr, s.claw ? fmt(s.claw.tokens.total) : '—');
      if (hasBoundGoByom) cell(tr, s.byom ? fmt(s.byom.tokens.total) : '—');
      cell(tr, s.status ? '—' : fmt(s.tokens.total));
    }
    if (!hasBoundGoByom) {
      const byomRow = tbody.insertRow();
      cell(byomRow, { label: '反重力 BYOM', icon: iconOf('antigravity') }, true);
      cell(byomRow, '—');
      cell(byomRow, '—');
      cell(byomRow, fmt(go.tokens.total));
    }
    wrap.append(table);
    subsCard.append(wrap);
    const info = subs.filter(s => s.legacyTokens).map(s =>
      goAccount(s).label + ' 有 ' + fmt(s.legacyTokens) + ' 个历史 token 仅有汇总。');
    if (opencode.claw?.unconfirmed) info.push('Claw 有 ' + fmt(opencode.claw.unconfirmed) + ' 条待确认记录，暂未计入。');
    if (info.length) subsCard.append(el('p', 'byom-subs-note', info.join('')));
    body.append(subsCard);
  }
  body.append(notes);
  box.replaceChildren(summary, body);
  if (needsMount) {
    if (summaryCard) {
      const footer = summaryCard.querySelector('.usage-stale-line');
      if (footer && typeof footer.before === 'function') footer.before(box);
      else summaryCard.append(box);
    } else if (typeof usageCardsEl.before === 'function') {
      usageCardsEl.before(box);
    } else {
      usageCardsEl.append(box);
    }
  }
  if (restoreFocus) summary.focus?.({ preventScroll: true });
}

function renderRecentUsage() {
  renderByomBreakdown();
  const root = usageCardsEl.querySelector('.usage-recent');
  if (!root) return;
  const note = usageCardsEl.querySelector('.usage-asof');
  const data = state.dailyData;
  const days = historySeries(data, '30');
  updateChannelTrends(days);
  if (!days.length) {
    root.replaceChildren();
    note.textContent = state.dailyFailed ? '每日归档暂时无法读取' : data ? '暂无每日归档' : '正在读取每日归档…';
    return;
  }

  const last = days.at(-1).date;
  const today = new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10);
  const stats = [
    [last === today ? '今日' : last.slice(5), days.slice(-1)],
    ['近 7 天', days.slice(-7)],
    [last === today ? '本月' : last.slice(0, 7), historySeries(data, 'month')]
  ];
  const metrics = el('div', 'recent-metrics');
  for (const [label, entries] of stats) {
    const sum = entries.reduce((n, entry) => n + totalOf(entry), 0);
    metrics.append(recordedStat(label, sum, dateSpan(entries)));
  }

  const trend = el('button', 'recent-trend');
  trend.type = 'button';
  trend.setAttribute('aria-label', '查看近 30 天用量趋势');
  const label = el('span', 'recorded-label', '近 30 天走势');
  trend.append(label);
  const bars = el('span', 'recent-bars');
  bars.setAttribute('aria-hidden', 'true');
  const totals = days.map(totalOf);
  const max = Math.max(1, ...totals);
  for (const [index, value] of totals.entries()) {
    const bar = el('span', 'recent-day');
    bar.title = `${days[index].date} · ${value ? value.toLocaleString('zh-CN') + ' tokens' : '暂无已记录用量'}`;
    bar.dataset.preview = `${days[index].date.slice(5)} · ${value ? fmtTokens(value) : '—'}`;
    const fill = el('i');
    if (value > 0) fill.style.height = `${Math.max(5, value / max * 100)}%`;
    bar.append(fill);
    bars.append(bar);
  }
  // 不增加浮层。指针移过小柱时，原位显示当天的用量。
  bars.addEventListener('pointerover', (event) => {
    if (event.pointerType === 'touch') return;
    const day = event.target.closest('.recent-day');
    if (day) label.textContent = day.dataset.preview;
  });
  bars.addEventListener('pointerleave', () => { label.textContent = '近 30 天走势'; });
  trend.append(bars);
  trend.addEventListener('click', () => {
    totalRange = totalRangeEl.value = '30';
    setTotalMode('bar');
    setShareScope('period');
    navigateDashboard('total');
  });
  const restoreFocus = root.contains(document.activeElement);
  root.replaceChildren(metrics, trend);
  if (restoreFocus) trend.focus({ preventScroll: true });
  const freshness = state.dailyFailed ? '更新失败，保留上次数据' : '含本机估算';
  const dateNote = last === today ? '近期用量按日归档' : `每日归档至 ${last}`;
  note.textContent = `${dateNote} · UTC+8 · ${freshness}`;
}

// 汇总总览和对照归档共用同一套去重规则，不能把其它路由再次算入 Go。
function recordedUsage(data) {
  const channels = Array.isArray(data.channels) ? data.channels : [];
  const codex = channels.find((channel) => channel.id === 'codex');
  const deepseek = channels.find((channel) => channel.id === 'deepseek');
  const opencode = channels.find((channel) => channel.id === 'opencode');
  const other = channels.find((channel) => channel.id === 'opencode-other');
  const antigravity = channels.find((channel) => channel.id === 'antigravity');
  const geminiWeb = channels.find((channel) => channel.id === 'gemini-web');
  return {
    codex, deepseek, opencode, other, antigravity, geminiWeb,
    codexTokens: recordedTokens(codex),
    deepseekTokens: recordedTokens(deepseek),
    opencodeTokens: recordedGoTokens(opencode, other),
    opencodeOtherTokens: recordedTokens(other),
    antigravityTokens: recordedTokens(antigravity),
    geminiWebTokens: recordedTokens(geminiWeb)
  };
}

function renderArchiveDifference() {
  shareCaptionEl.querySelector('.archive-difference')?.remove();
  if (!displayedArchive || !state.usage || state.usageFailed || state.dailyFailed) return;
  const recorded = recordedUsage(state.usage);
  const differences = displayedArchive.map(({ key, name, value }) =>
    ({ name, delta: value - recorded[key] })).filter(({ delta }) => delta !== 0);
  if (!differences.length) return;
  const net = differences.reduce((sum, source) => sum + source.delta, 0);
  const amount = Math.abs(net).toLocaleString('zh-CN');
  const message = net ? `归档比总览${net > 0 ? '多' : '少'} ${amount} Token` : '归档与总览合计相同';
  const names = differences.map(({ name }) => name).join('、');
  const note = el('span', 'archive-difference', `${message}，差异在${names}`);
  note.title = differences.map(({ name, delta }) =>
    `${name} ${delta > 0 ? '+' : ''}${delta.toLocaleString('zh-CN')} Token`).join(' · ');
  shareCaptionEl.append(note);
}

function renderCodexAmounts(item, accounts, notes) {
  const names = accounts.map((account, i) =>
    account.displayName || account.username || account.name || `账号 ${i + 1}`);
  const counts = new Map();
  for (const name of names) counts.set(name, (counts.get(name) || 0) + 1);
  const meta = item.querySelector('.ub-meta');
  meta.replaceChildren();
  meta.classList.add('ub-accounts');
  accounts.forEach((account, index) => {
    const name = disambiguateAccountName(names[index], account.id, counts);
    const archive = account.source === 'daily-archive' && account.archive;
    const source = archive ? '按日归档' : account.cached ? '累计快照' : '官方累计';
    const sourceLabel = account.byom?.requests ? source + ' · 含 BYOM' : source;
    const amount = account.lifetimeTokens;
    const row = el('div', 'ub-account');
    const caption = el('span', 'ub-account-name', name);
    caption.prepend(el('i', 'ub-source-dot' + (archive || account.cached ? ' archived' : '')));
    row.append(caption, el('span', '', sourceLabel),
      el('span', 'ub-account-value', fmtTokens(amount)));
    row.title = `${name} · ${source} · ${Number(amount).toLocaleString('en-US')} tokens`;
    if (account.byom?.requests) {
      const byomTokens = Number(account.byom.tokens?.total || 0);
      const models = (account.byom.models || []).map(m => `${m.model} ${Number(m.total || 0).toLocaleString('zh-CN')}`).join(' · ');
      row.title += ` · 含反重力 BYOM ${account.byom.requests} 次 · ${byomTokens.toLocaleString('zh-CN')} tokens` +
        (models ? ` · ${models}` : '') + '（已计入官方累计，不重复叠加）';
    }
    if (archive) {
      const range = `${archive.firstDate} 至 ${archive.lastDate}（${archive.days} 天有记录）`;
      row.title += ` · ${range}`;
      notes.push(`${name} 暂无实时累计，已计入按日归档 · ${range}`);
    } else if (account.cached) {
      const fetched = Date.parse(account.fetchedAt);
      const date = Number.isFinite(fetched) ? new Date(fetched).toLocaleDateString('zh-CN') + ' ' : '';
      notes.push(`${name} 已计入 ${date}累计快照。`);
    }
    meta.append(row);
  });
}

function renderUsage(data) {
  const overviewVisible = !usageCardsEl.closest('#usage').hidden;
  const shareVisible = !usageShareEl.closest('#total').hidden && shareScope === 'lifetime';
  if (!overviewVisible && !shareVisible) return;
  const { codex, deepseek, opencode, other, antigravity, geminiWeb, codexTokens, deepseekTokens,
    opencodeTokens: goTokens, opencodeOtherTokens: otherTokens, antigravityTokens, geminiWebTokens } = recordedUsage(data);
  const palette = usagePalette();
  const otherColor = moduleColor('other', '#8c8379');
  const sources = [
    { name: 'Codex', value: codexTokens, color: palette.codex[0][0] },
    { name: 'DeepSeek', value: deepseekTokens, color: palette.deepseek[0] },
    { name: 'OpenCode Go', value: goTokens, color: palette.opencode[0] },
    { name: 'OpenCode 其它路由', value: otherTokens, color: otherColor },
    { name: 'Google Antigravity（客户端）', value: antigravityTokens, color: palette.antigravity[0] },
    { name: 'Gemini 网页端', value: geminiWebTokens, color: palette.geminiWeb[0] }
  ];
  const totalTokens = sources.reduce((sum, part) => sum + part.value, 0);
  if (shareVisible) {
    renderUsageShare(sources, totalTokens, state.usageFailed
      ? '总览累计 · 更新失败，沿用上次数据'
      : '按各渠道累计值汇总，OpenCode Go 按本机统计，不受上方日期筛选影响。');
    return;
  }
  const restoreTrendFocus = usageCardsEl.querySelector('.recent-trend') === document.activeElement;
  const prevByom = usageCardsEl.querySelector('#byom-breakdown');
  if (prevByom) state.byomOpen = Boolean(prevByom.open);
  const restoreByomFocus = Boolean(prevByom && prevByom.querySelector('summary') === document.activeElement);
  usageCardsEl.replaceChildren();
  const card = el('article', 'usage-card total usage-summary');
  const top = el('div', 'usage-top');
  top.append(el('span', 'usage-name', '累计用量'), el('span', 'usage-badge', '各渠道合计'));
  card.append(top);
  const totalEl = overviewAmount(el('div', 'usage-total usage-total-big'), fmtTokens(totalTokens));
  totalEl.append(el('small', '', 'tokens'));
  totalEl.title = `精确值：${Number(totalTokens).toLocaleString('en-US')} tokens（各块按亿四舍五入，逐项相加可能差 0.01）`;
  card.append(totalEl, el('div', 'usage-recent'));
  const breakdown = el('div', 'usage-breakdown');
  const codexNotes = [];
  if (codex) {
    const accounts = Array.isArray(codex.accounts) ? codex.accounts : [];
    const item = usageBreakdownItem(
      'codex', 'Codex',
      codexTokens,
      codex.source === 'local' ? '本机会话日志' : '官方累计',
      totalTokens ? (codexTokens / totalTokens) * 100 : 0,
      palette.codex[0],
      accounts.length > 1 ? `${accounts.length} 个账号` : ''
    );
    if (accounts.length) renderCodexAmounts(item, accounts, codexNotes);
    if (codex.byom?.requests && !codex.byom.accountId) {
      const meta = item.querySelector('.ub-meta');
      if (meta) {
        if (accounts.length === 0) meta.replaceChildren();
        meta.classList.add('ub-accounts');
        const byomTokens = Number(codex.byom.tokens.total || 0);
        const models = (codex.byom.models || []).map(m => `${m.model} ${fmtTokens(m.total)}`).join(' · ');
        const row = el('div', 'ub-account ub-account-route' + (codex.byom.includedInLocal ? '' : ' ub-account-info'));
        const caption = el('span', 'ub-account-name', '反重力 BYOM');
        caption.prepend(providerMark('antigravity'));
        row.append(caption, el('span', '', codex.byom.includedInLocal ? '本机估算' : '仅列来源'),
          el('span', 'ub-account-value', fmtTokens(byomTokens)));
        row.title = `反重力 BYOM 调用 Codex 共 ${codex.byom.requests} 次 · ${byomTokens.toLocaleString('zh-CN')} tokens` +
          (models ? ` · ${models}` : '') +
          (codex.byom.includedInLocal ? ' · 已计入本机估算' : ' · 仅列来源，不再加到账户累计');
        meta.append(row);
      }
    }
    if (codex.unavailableAccounts?.length) {
      codexNotes.push(`${codex.unavailableAccounts.join('、')} 缺少累计和按日记录，未计入账号合计。`);
    }
    if (codex.warning) codexNotes.push(codex.warning);
    breakdown.append(item);
  }

  if (deepseek) {
    const value = deepseek.tokens.total;
    const archive = deepseek.archive;
    const basis = deepseek.source === 'archive'
      ? (archive ? `本机累计 · 已记录 ${archive.days} 天` : '本机归档累计')
      : deepseek.source === 'unavailable' ? '暂无已记录用量'
        : deepseek.source === 'local' ? '本机会话日志' : '旧版统计 · 重开应用后更新';
    const item = usageBreakdownItem(
      'deepseek', 'DeepSeek',
      value,
      basis,
      totalTokens ? (deepseekTokens / totalTokens) * 100 : 0,
      palette.deepseek,
      deepseek.accounts?.length > 1 ? '2 个账户' : ''
    );
    if (deepseek.accounts?.length > 1) {
      const meta = item.querySelector('.ub-meta');
      meta.classList.add('ub-accounts');
      meta.replaceChildren();
      for (const account of deepseek.accounts) {
        const row = el('div', 'ub-account');
        const status = account.status === 'duplicate' ? '重复登录' : account.status === 'mismatch' ? '账户不符'
          : account.status === 'error' ? '同步失败' : account.tokens30d != null ? '已同步' : account.tokens ? '本机记录' : '待同步';
        const value = account.tokens || (account.tokens30d === 0 ? 0 : null);
        row.append(el('span', 'ub-account-name', account.name), el('span', '', status),
          el('span', 'ub-account-value', value == null ? '—' : fmtTokens(value)));
        row.title = [value == null ? '暂无记录' : value.toLocaleString('zh-CN') + ' tokens',
          account.requests == null ? '' : account.requests.toLocaleString('zh-CN') + ' 次请求',
          account.costCny == null ? '' : '已记录费用 ' + fmtMoney(account.costCny, 'CNY')].filter(Boolean).join(' · ');
        meta.append(row);
      }
    }
    if (archive?.firstDate) item.title += `\n归档范围：${archive.firstDate} 至 ${archive.lastDate}`;
    breakdown.append(item);
    if (archive?.warning) card.append(el('p', 'usage-note', archive.warning));
  }

  if (opencode) {
    const value = goTokens;
    const subs = Array.isArray(opencode.subs) ? opencode.subs : [];
    const realSubs = subs.filter(item => item.provider);
    if (opencode.byom?.requests && !opencode.byom.subscriptionId) {
      realSubs.push({ name: '反重力 BYOM', unboundByom: true, tokens: opencode.byom.tokens });
    }
    const cost = Math.max(0, Number(opencode.costCny || 0) -
      (opencode.scope === 'subscriptions' ? 0 : Number(other?.costCny || 0)));
    const metaLeft = `会话估算 ≈ ¥${cost.toFixed(2)}`;
    const item = usageBreakdownItem(
      'opencode', 'OpenCode Go',
      value,
      metaLeft,
      totalTokens ? (value / totalTokens) * 100 : 0,
      palette.opencode,
      opencode.byom ? '含反重力 BYOM' : realSubs.length > 1 ? `${realSubs.length} 个订阅` : ''
    );
    if (realSubs.length) {
      const meta = item.querySelector('.ub-meta');
      meta.classList.add('ub-accounts');
      meta.replaceChildren();
      for (const sub of realSubs) {
        const row = el('div', 'ub-account');
        const account = sub.unboundByom ? null : goAccount({ name: sub.name, subscription: sub.id });
        const name = account ? account.label : sub.name;
        const amount = sub.status === 'ambiguous' ? null : sub.tokens.total;
        const source = sub.unboundByom ? '未绑定订阅' : amount == null ? '归属不明' : sub.claw?.requests && sub.byom?.requests ? '含 Claw · BYOM' :
          sub.byom?.requests ? '含 BYOM' : sub.claw?.requests ? '含 Claw' :
          sub.legacyTokens ? '含旧汇总' : '本机会话';
        const caption = el('span', 'ub-account-name', name);
        caption.prepend(account ? goAccountMark(account.kind) : providerMark('antigravity'));
        row.append(caption, el('span', '', source),
          el('span', 'ub-account-value', amount == null ? '—' : fmtTokens(amount)));
        if (sub.unboundByom) {
          const byom = opencode.byom || {};
          row.classList.add('ub-account-route');
          const models = (byom.models || []).map(m => `${m.model} ${m.total.toLocaleString('zh-CN')}`).join(' · ');
          row.title = `${name} · ${byom.requests || 0} 次 · ${Number(sub.tokens?.total || 0).toLocaleString('zh-CN')} tokens` +
            (models ? ` · ${models}` : '') + ' · 未绑定到具体订阅';
        } else if (amount != null) {
          row.title = `${name} · ${amount.toLocaleString('zh-CN')} Token` +
            (sub.claw?.requests ? ` · 其中 Claw ${sub.claw.tokens.total.toLocaleString('zh-CN')}` : '') +
            (sub.byom?.requests
              ? ` · 其中反重力 BYOM ${sub.byom.requests} 次 · ${Number(sub.byom.tokens?.total || 0).toLocaleString('zh-CN')} tokens` +
                ((sub.byom.models || []).length
                  ? ' · ' + sub.byom.models.map(m => `${m.model} ${Number(m.total || 0).toLocaleString('zh-CN')}`).join(' · ')
                  : '')
              : '');
        }
        meta.append(row);
      }
      const note = el('span', 'ub-go-cost', metaLeft + (opencode.claw?.requests || opencode.byom ? '（仅 DSH）' : ''));
      meta.append(note);
    }
    breakdown.append(item);
  }
  if (other) {
    const value = otherTokens;
    breakdown.append(
      usageBreakdownItem(
        'opencodeOther', 'OpenCode 其它路由',
        value,
        `未计入 Go 订阅 · 套餐外 ≈ ¥${Number(other.costCny || 0).toFixed(2)}`,
        totalTokens ? (value / totalTokens) * 100 : 0,
        [otherColor]
      )
    );
  }
  if (antigravity) {
    const value = antigravityTokens;
    const archive = antigravity.archive;
    const parts = [];
    if (antigravity.sessions > 0) parts.push(`${antigravity.sessions} 个会话`);
    if (codex?.byom || opencode?.byom) parts.push('已剔除 Codex 和 Go 路由');
    if (antigravity.requests > 0) parts.push(`${antigravity.requests} 次请求`);
    if (archive?.days > 0) parts.push(`已记录 ${archive.days} 天`);
    const source = antigravity.source === 'archive' ? '本机归档' : antigravity.source === 'local-cache' ? '本机缓存' : '本机会话';
    const meta = value > 0 ? [source, ...parts].join(' · ') : '暂无本机会话记录';
    const item = usageBreakdownItem(
      'antigravity', 'Google Antigravity',
      value > 0 ? value : null,
      meta,
      totalTokens ? (value / totalTokens) * 100 : 0,
      palette.antigravity
    );
    item.querySelector('.ub-name').append(el('span', 'channel-surface-pill client', '客户端'));
    const byPool = antigravity.byPool && typeof antigravity.byPool === 'object' ? antigravity.byPool : null;
    const poolEntries = byPool
      ? [
          ['gemini', 'Gemini 共享池'],
          ['claude-gpt', 'Claude / 第三方池'],
          ['other', '其他模型']
        ].map(([k, label]) => ({ label, tokens: Number(byPool[k]?.total ?? byPool[k]?.tokens ?? byPool[k] ?? 0) })).filter((p) => p.tokens > 0)
      : [];
    if (poolEntries.length) {
      const metaEl = item.querySelector('.ub-meta');
      if (metaEl) {
        metaEl.classList.add('ub-accounts');
        for (const p of poolEntries) {
          const sub = el('div', 'ub-account');
          sub.append(el('span', 'ub-account-name', p.label), el('span', '', '本机'), el('span', 'ub-account-value', fmtTokens(p.tokens)));
          metaEl.append(sub);
        }
        const liveTotal = poolEntries.reduce((n, p) => n + p.tokens, 0);
        const archiveExtra = value - liveTotal;
        if (archiveExtra > 0) {
          const sub = el('div', 'ub-account ub-account-route ub-account-info');
          sub.append(el('span', 'ub-account-name', '历史归档'), el('span', '', '仅归档'), el('span', 'ub-account-value', fmtTokens(archiveExtra)));
          sub.title = `历史归档中另有 ${archiveExtra.toLocaleString('zh-CN')} tokens 不在本机实时池内`;
          metaEl.append(sub);
        }
      }
    }
    breakdown.append(item);
  }
  if (geminiWeb) {
    const value = geminiWebTokens;
    const planText = geminiWeb.plan === 'ultra' ? 'AI Ultra' : geminiWeb.plan === 'free' ? 'Free' : 'AI Pro';
    const parts = [planText];
    if (geminiWeb.requests > 0) parts.push(`累计 ${geminiWeb.requests} 次`);
    if (geminiWeb.sessions > 0) parts.push(`${geminiWeb.sessions} 天有记录`);
    parts.push(geminiWeb.source === 'archive' ? '本地归档估算' :
      geminiWeb.source === 'userscript' ? '脚本估算' : value ? '本地估算' : '未记录 Token');
    const item = usageBreakdownItem(
      'geminiWeb', 'Gemini',
      value > 0 ? value : null,
      parts.join(' · '),
      totalTokens ? (value / totalTokens) * 100 : 0,
      palette.geminiWeb
    );
    item.querySelector('.ub-name').append(el('span', 'channel-surface-pill web', '网页端'));
    const gwAccounts = Array.isArray(geminiWeb.accounts) ? geminiWeb.accounts : [];
    if (gwAccounts.length >= 2) {
      const metaEl = item.querySelector('.ub-meta');
      if (metaEl) {
        metaEl.classList.add('ub-accounts');
        for (const acc of gwAccounts) {
          const sub = el('div', 'ub-account');
          const subName = `${acc.name || acc.id} (u/${Number(acc.authIndex || 0)})`;
          const subSrc = acc.source === 'userscript' ? '脚本' : '本地';
          const subVal = recordedTokens(acc);
          sub.append(el('span', 'ub-account-name', subName), el('span', '', subSrc), el('span', 'ub-account-value', subVal > 0 ? fmtTokens(subVal) : '0'));
          metaEl.append(sub);
        }
      }
    }
    breakdown.append(item);
  }

  card.append(breakdown);
  const footer = el('div', 'usage-stale-line');
  for (const note of codexNotes) footer.append(el('span', '', note));
  footer.append(el('span', 'usage-asof'));
  card.append(footer);
  usageCardsEl.append(card);
  renderRecentUsage();
  if (restoreTrendFocus) card.querySelector('.recent-trend')?.focus({ preventScroll: true });
  if (restoreByomFocus) card.querySelector('#byom-breakdown > summary')?.focus({ preventScroll: true });
  usageUpdatedEl.textContent = state.usageFailed ? '累计更新失败，沿用上次数据' : `统计于 ${new Date(data.generatedAt).toLocaleTimeString('zh-CN', { hour12: false })}`;
}
async function loadUsage(force = false) {
  try {
    const data = await api(`/api/usage${force ? '?refresh=1' : ''}`);
    const firstLoad = !state.usage;
    state.usageFailed = false;
    state.usage = data;
    renderUsage(data);
    if (firstLoad) syncInitialDailyAnchor();
    if (state.data) render();
  } catch {
    state.usageFailed = true;
    usageUpdatedEl.textContent = state.usage ? '累计更新失败，沿用上次数据' : '累计用量读取失败';
    if (!state.usage) {
      usageCardsEl.replaceChildren(el('div', 'skeleton small', '暂时无法读取累计用量，可点击右上角刷新重试。'));
    }
    if (shareScope === 'lifetime') {
      if (state.usage) renderUsage(state.usage);
      else showEmptyShare('累计用量读取失败');
    }
    if (cardsEl.querySelector('.go-deck, .google-quota')) render();
  } finally {
    // 累计与按日归档可以按任意先后顺序返回。
    renderArchiveDifference();
  }
}

function syncInitialDailyAnchor() {
  if (location.hash !== '#daily') return;
  requestAnimationFrame(() => {
    if (location.hash === '#daily') document.querySelector('#daily').scrollIntoView({ block: 'start' });
  });
}

function fmtDateShort(date) {
  return String(date || '').slice(5).replace('-', '/');
}

// ── 每日用量：ECharts 日历热力图（Apache ECharts 5.5.1，本地 vendor）──────────
const DAILY_MODES = ['day', 'week', 'cum'];
let dailyMode = 'day';
// 每日用量的时间范围：90 天 / 1 年 / 全部（长期存档都在 data/daily-history.json）
const DAILY_RANGES = ['90', '371', 'all'];
let dailyRange = '371';
// 分渠道/分订阅热力图是否展开（记忆在 localStorage）
let dailyDetailVisible = (() => {
  try {
    return window.localStorage.getItem('qb-daily-detail') !== '0';
  } catch {
    return true;
  }
})();

// 每日用量筛选：null 表示不筛选；否则只显示集合里的 key
let dailyFilter = (() => {
  try {
    const raw = window.localStorage.getItem('qb-daily-filter');
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? new Set(parsed) : null;
  } catch {
    return null;
  }
})();

let subGroupVisible = (() => {
  try {
    return window.localStorage.getItem('qb-daily-sub-group') !== '0';
  } catch {
    return true;
  }
})();

const dailyToggleEl = document.querySelector('#daily-toggle');
const dailyDetailCountEl = document.querySelector('#daily-detail-count');

function saveDailyFilter() {
  try {
    window.localStorage.setItem('qb-daily-filter', JSON.stringify(dailyFilter ? [...dailyFilter] : []));
  } catch {
    /* 隐私模式忽略 */
  }
}

function renderFilterPopover() {
  const list = document.querySelector('#daily-filter-list');
  const label = document.querySelector('#daily-filter-label');
  const options = (state.dailyFilterOptions || []).slice();
  if (label) {
    const total = options.length;
    const active = dailyFilter ? options.filter((item) => dailyFilter.has(item.key)).length : total;
    label.textContent = dailyFilter ? `筛选 ${active}/${total}` : '筛选';
  }
  if (!list) return;
  list.replaceChildren();
  if (!options.length) {
    list.append(el('div', 'filter-empty', '暂无可用热力图'));
    return;
  }
  let lastKind = null;
  for (const option of options) {
    if (option.kind !== lastKind) {
      lastKind = option.kind;
      list.append(el('div', 'filter-group', option.kind));
    }
    const row = el('label', 'filter-item');
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.checked = !dailyFilter || dailyFilter.has(option.key);
    input.addEventListener('change', () => {
      if (!dailyFilter) dailyFilter = new Set(options.map((item) => item.key));
      if (input.checked) dailyFilter.add(option.key);
      else dailyFilter.delete(option.key);
      // 全选等价于不筛选，存 null 更直观
      if (options.every((item) => dailyFilter.has(item.key))) dailyFilter = null;
      saveDailyFilter();
      renderFilterPopover();
      if (state.dailyData) renderDaily(state.dailyData);
    });
    row.append(input, document.createTextNode(option.name));
    list.append(row);
  }
}

const dailyFilterBtn = document.querySelector('#daily-filter');
const dailyFilterPop = document.querySelector('#daily-filter-pop');
if (dailyFilterBtn && dailyFilterPop) {
  dailyFilterBtn.addEventListener('click', (event) => {
    event.stopPropagation();
    const open = dailyFilterPop.hidden;
    if (open) renderFilterPopover();
    dailyFilterPop.hidden = !open;
    dailyFilterBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
  });
  document.addEventListener('click', (event) => {
    if (dailyFilterPop.hidden) return;
    if (dailyFilterPop.contains(event.target) || dailyFilterBtn.contains(event.target)) return;
    dailyFilterPop.hidden = true;
    dailyFilterBtn.setAttribute('aria-expanded', 'false');
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !dailyFilterPop.hidden) {
      dailyFilterPop.hidden = true;
      dailyFilterBtn.setAttribute('aria-expanded', 'false');
    }
  });
  document.querySelector('#daily-filter-all')?.addEventListener('click', (event) => {
    event.stopPropagation();
    dailyFilter = null;
    saveDailyFilter();
    renderFilterPopover();
    if (state.dailyData) renderDaily(state.dailyData);
  });
  document.querySelector('#daily-filter-none')?.addEventListener('click', (event) => {
    event.stopPropagation();
    dailyFilter = new Set();
    saveDailyFilter();
    renderFilterPopover();
    if (state.dailyData) renderDaily(state.dailyData);
  });
}

function updateDailyToggle(count) {
  if (dailyToggleEl) {
    dailyToggleEl.setAttribute('aria-expanded', dailyDetailVisible ? 'true' : 'false');
    dailyToggleEl.classList.toggle('active', dailyDetailVisible);
    const label = document.querySelector('#daily-toggle-label');
    if (label) label.textContent = dailyDetailVisible ? '分渠道' : '仅合计';
  }
  if (dailyDetailCountEl) {
    dailyDetailCountEl.textContent = count ? `（${count} 项）` : '';
  }
  dailyToggleEl.classList.toggle('is-off', !dailyDetailVisible);
}

if (dailyToggleEl) {
  dailyToggleEl.addEventListener('click', () => {
    dailyDetailVisible = !dailyDetailVisible;
    try {
      window.localStorage.setItem('qb-daily-detail', dailyDetailVisible ? '1' : '0');
    } catch {
      /* 隐私模式下忽略 */
    }
    const detail = document.querySelector('#daily-detail');
    if (detail) detail.style.display = dailyDetailVisible ? '' : 'none';
    const count = detail ? detail.querySelectorAll('.heat-row').length : 0;
    updateDailyToggle(count);
  });
}
let dailyCharts = [];

function disposeDailyCharts() {
  for (const chart of dailyCharts) {
    try {
      chart.dispose();
    } catch {
      /* 已销毁 */
    }
  }
  dailyCharts = [];
}

function echartsLib() {
  return typeof window !== 'undefined' ? window.echarts : undefined;
}

function mondayOf(date) {
  const cursor = new Date(date + 'T00:00:00Z');
  cursor.setUTCDate(cursor.getUTCDate() - ((cursor.getUTCDay() + 6) % 7));
  return cursor.toISOString().slice(0, 10);
}

/** 按视图模式把每天的原始值换算成热力图上的值（每天 / 每周合计 / 累计）。 */
function metricValue(entry, metric) {
  if (!entry) return 0;
  if (typeof metric.getValue === 'function') return Number(metric.getValue(entry) || 0);
  return Number(entry[metric.key] || 0);
}

function dailyValues(series, metric) {
  const raw = series.map((entry) => metricValue(entry, metric));
  if (dailyMode === 'cum') {
    let acc = 0;
    return series.map((entry, index) => {
      acc += raw[index];
      return { date: entry.date, raw: raw[index], value: acc };
    });
  }
  if (dailyMode === 'week') {
    const weekTotals = new Map();
    series.forEach((entry, index) => {
      const key = mondayOf(entry.date);
      weekTotals.set(key, (weekTotals.get(key) || 0) + raw[index]);
    });
    return series.map((entry, index) => ({
      date: entry.date,
      raw: raw[index],
      value: weekTotals.get(mondayOf(entry.date)) || 0,
    }));
  }
  return series.map((entry, index) => ({ date: entry.date, raw: raw[index], value: raw[index] }));
}

const DARK_QUERY = typeof window !== 'undefined' && window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;

function echartsTheme() {
  const dark = document.documentElement.dataset.mode === 'dark';
  const surface = themeColor('--surface', dark ? '#30302e' : '#fffefb');
  const ink = themeColor('--ink', dark ? '#f3f0e9' : '#1f1e1d');
  return {
    empty: dark ? 'rgba(233,239,249,.08)' : 'rgba(45,58,79,.065)',
    gap: surface,
    label: themeColor('--muted', dark ? '#a9a49a' : '#6f6a60'),
    tipBg: surface,
    tipBorder: themeColor('--line', dark ? '#423f3a' : '#e4dfd2'),
    tipText: ink,
    emphasis: ink,
    accent: themeColor('--accent', '#c96442'),
    animate: !window.matchMedia('(prefers-reduced-motion: reduce)').matches
  };
}

function providerLabel(provider) {
  if (provider === 'antigravity-byom') return '反重力 BYOM';
  const subs = (state.config && state.config.providers && state.config.providers.opencodeGo && state.config.providers.opencodeGo.subscriptions) || [];
  const hits = subs.filter(sub => sub.provider === provider);
  return hits.length > 1 ? '归属不明' : hits[0]?.name || provider;
}

function accountLabel(accountId) {
  const info = accountInfo(accountId);
  if (info.name) return info.name;
  const id = String(accountId || '');
  return id.length > 10 ? id.slice(0, 8) + '…' : id || '未知账号';
}

/* ── 计划 / 窗口 / 多号同登（U2）────────────────────────────────────── */
// 计划显示名（服务端 planMeta.name 优先；缺失时按原始 plan_type 回退）
const PLAN_LABELS = { free: 'Free', plus: 'Plus', pro: 'Pro', prolite: 'Pro Lite', 'pro-lite': 'Pro Lite', go: 'Go', team: '团队', enterprise: '企业' };
// 窗口 kind → 中文标签（18000s=session / 604800s=weekly / 2592000s=monthly / 其他=custom）
const WINDOW_KIND_LABELS = { session: '5 小时', '5h': '5 小时', weekly: '每周', monthly: '每月', custom: '自定义' };

function escapeHtml(value) {
  return String(value === null || value === undefined ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function planDisplayName(planMeta, plan) {
  if (planMeta && planMeta.name) return String(planMeta.name);
  const key = String(plan || '').toLowerCase().replace(/[\s_-]+/g, '');
  return PLAN_LABELS[key] || (plan ? String(plan) : '');
}

function planMetaOf(provider) {
  const meta = provider && provider.planMeta;
  if (!meta || typeof meta !== 'object') return null;
  return {
    id: String(meta.id || (provider && provider.plan) || ''),
    name: String(meta.name || ''),
    tier: String(meta.tier || ''),
    expectedWindows: Array.isArray(meta.expectedWindows) ? meta.expectedWindows : [],
    note: String(meta.note || '')
  };
}

function normalizeKindName(value) {
  const raw = String(value || '').toLowerCase();
  if (raw === '5h' || raw === 'session' || raw === '5 小时') return 'session';
  if (raw === 'weekly') return 'weekly';
  if (raw === 'monthly') return 'monthly';
  if (raw === 'custom' || raw === 'generic') return 'custom';
  return '';
}

/** 服务端契约：18000→session、604800→weekly、2592000→monthly、其他→custom。 */
function windowKindForSeconds(seconds) {
  const value = Number(seconds);
  if (!Number.isFinite(value) || value <= 0) return null;
  if (value === 18000) return 'session';
  if (value === 604800) return 'weekly';
  if (value === 2592000) return 'monthly';
  return 'custom';
}

/** kind 优先，其次按 windowSeconds 派生，最后按旧 key 回退（兼容无 kind 的旧快照）。 */
function windowKindOf(window) {
  if (!window) return null;
  const explicit = normalizeKindName(window.kind);
  if (explicit) return explicit;
  const fromSeconds = windowKindForSeconds(window.windowSeconds);
  if (fromSeconds) return fromSeconds;
  const key = normalizeKindName(window.key);
  if (key) return key;
  return window.windowSeconds ? 'custom' : null;
}

function formatWindowSeconds(seconds) {
  const value = Number(seconds);
  if (!Number.isFinite(value) || value <= 0) return '';
  if (value % 86400 === 0) return value / 86400 + ' 天';
  if (value >= 3600) return Math.round(value / 3600) + ' 小时';
  return Math.round(value / 60) + ' 分钟';
}

/** 窗口中文标题：kind 优先；custom 用 label 或按秒数生成「N 天/N 小时」。 */
function windowDisplayLabel(window) {
  const kind = windowKindOf(window);
  if (kind && kind !== 'custom' && WINDOW_KIND_LABELS[kind]) return WINDOW_KIND_LABELS[kind];
  if (window && window.label) return String(window.label);
  return formatWindowSeconds(window && window.windowSeconds) || '额度窗口';
}

function windowKindLabelShort(kind) {
  return WINDOW_KIND_LABELS[kind] || (kind === 'custom' ? '自定义窗口' : String(kind || '窗口'));
}

function fallbackExpectedWindows(plan) {
  const key = String(plan || '').toLowerCase().replace(/[\s_-]+/g, '');
  if (key === 'plus') return ['session', 'weekly'];
  if (key === 'pro' || key === 'prolite') return ['weekly'];
  return [];
}

/** expectedWindows 兼容 ['5h'] / [{kind:'5h'}] / [{seconds:604800}]；无元数据时按计划本地兜底。 */
function expectedWindowKinds(planMeta, plan) {
  const fromMeta = planMeta && Array.isArray(planMeta.expectedWindows) ? planMeta.expectedWindows : null;
  const source = fromMeta || fallbackExpectedWindows(plan);
  const kinds = [];
  for (const item of source) {
    let kind = '';
    if (typeof item === 'string') kind = normalizeKindName(item);
    else if (item && typeof item === 'object') {
      kind = normalizeKindName(item.kind || item.key) || windowKindForSeconds(item.seconds || item.windowSeconds) || '';
    }
    if (kind && kinds.indexOf(kind) === -1) kinds.push(kind);
  }
  return kinds;
}

/** 克隆 index.html 里的 <template>（U1 DOM 契约）；旧页面没有模板时返回 null。 */
function cloneTemplate(id) {
  const template = document.getElementById(id);
  if (!template || !template.content) return null;
  const node = template.content.firstElementChild;
  return node ? node.cloneNode(true) : null;
}

/** 计划徽标：优先克隆 #tpl-plan-badge（details 弹层），缺失时回退普通 span。 */
function planBadgeNode({ plan, planName, meta }) {
  const name = planName || planDisplayName(meta, plan);
  if (!name) return null;
  const planId = String((meta && meta.id) || plan || '').toLowerCase();
  const tier = String((meta && meta.tier) || 'unknown');
  const expected = expectedWindowKinds(meta, plan);
  const note =
    (meta && meta.note) ||
    (expected.length ? '窗口：' + expected.map(windowKindLabelShort).join(' + ') : '按接口实际窗口显示');
  const node = cloneTemplate('tpl-plan-badge');
  if (node) {
    node.dataset.plan = planId || 'unknown';
    node.dataset.tier = tier;
    const nameEl = node.querySelector('.plan-badge-name');
    if (nameEl) setDisplayText(nameEl, name, PLAN_NAME_LIMIT);
    const popName = node.querySelector('.plan-badge-pop-name');
    if (popName) setDisplayText(popName, name, DISPLAY_NAME_LIMIT);
    const popTier = node.querySelector('.plan-badge-pop-tier');
    if (popTier) popTier.textContent = tier === 'unknown' ? '未知计划' : tier;
    const popNote = node.querySelector('.plan-badge-pop-note');
    if (popNote) setDisplayText(popNote, note, 200);
    const windowList = node.querySelector('.plan-badge-windows');
    if (windowList) {
      windowList.replaceChildren();
      if (expected.length) {
        for (const kind of expected) windowList.append(el('li', '', windowKindLabelShort(kind)));
      } else {
        windowList.append(el('li', '', '按接口实际窗口显示'));
      }
    }
    return node;
  }
  const badge = el('span', 'plan-badge', name);
  if (planId) badge.dataset.plan = planId;
  badge.dataset.tier = tier;
  badge.title = note;
  return badge;
}

function planBadge(provider, planOverride) {
  const meta = planMetaOf(provider);
  const plan = planOverride || (provider && provider.plan) || (meta && meta.id) || '';
  return planBadgeNode({ plan, planName: planDisplayName(meta, plan), meta });
}

/** 账号 id → {name, planName}：daily.codexAccounts → codexSummary → config.accounts。 */
function accountInfo(accountId) {
  const id = String(accountId || '');
  if (!id) return { name: '', planName: '' };
  const dailyAccounts = (state.dailyData && state.dailyData.codexAccounts) || [];
  const hitDaily = dailyAccounts.find((item) => item && String(item.id) === id);
  if (hitDaily) return { name: hitDaily.name || '', planName: hitDaily.planName || '' };
  const summary = (state.data && (state.data.codexSummary || state.data.accountsSummary)) || null;
  const hitSummary = summary && Array.isArray(summary.accounts) ? summary.accounts.find((item) => item && String(item.id) === id) : null;
  if (hitSummary) return { name: hitSummary.name || '', planName: hitSummary.planName || '' };
  const configAccounts = (state.config && state.config.providers && state.config.providers.codex && state.config.providers.codex.accounts) || [];
  const hitConfig = configAccounts.find((account) => account && String(account.accountId) === id);
  if (hitConfig) {
    const meta = planMetaOf(hitConfig);
    return { name: hitConfig.displayName || hitConfig.name || '', planName: planDisplayName(meta, hitConfig.plan) };
  }
  return { name: '', planName: '' };
}

/** 当前参与展示的 Codex 账号列表（codexSummary 优先，缺失时从 providers 推导）。 */
function codexAccountsForDisplay() {
  const summary = (state.data && (state.data.codexSummary || state.data.accountsSummary)) || null;
  if (summary && Array.isArray(summary.accounts) && summary.accounts.length) return summary.accounts;
  return codexProviders().map((provider) => ({
    id: provider.accountId || '',
    name: String(provider.name || '').replace(/^Codex · /, '')
  }));
}

/** name → 出现次数；同名冲突时前端追加 accountId 短码区分（数据层两个账号可能同名）。 */
function codexNameCounts() {
  if (state.nameCountsCache && state.nameCountsCache.data === state.data) return state.nameCountsCache.map;
  const map = new Map();
  for (const account of codexAccountsForDisplay()) {
    if (!account) continue;
    const name = String(account.name || '').trim();
    if (!name) continue;
    map.set(name, (map.get(name) || 0) + 1);
  }
  state.nameCountsCache = { data: state.data, map };
  return map;
}

/** 仅当同名冲突时才追加 ' · ' + id 前 8 位，避免两行看起来一模一样。 */
function disambiguateAccountName(name, accountId, counts) {
  const text = String(name || '').trim() || 'Codex 账号';
  const idText = String(accountId || '').trim();
  const map = counts || codexNameCounts();
  if (idText && (map.get(text) || 0) > 1) return text + ' · ' + idText.slice(0, 8);
  return text;
}

/** 卡片标题：'Codex · 名字' 前缀保留，名字部分按需消歧。 */
function disambiguateProviderName(provider) {
  const raw = String((provider && provider.name) || 'Codex 账户');
  const label = raw.replace(/^Codex · /, '');
  const configAccount = configCodexAccountByName(label);
  const accountId = (provider && provider.accountId) || (configAccount && configAccount.accountId) || '';
  const display = disambiguateAccountName(label, accountId);
  return raw.indexOf('Codex · ') === 0 ? 'Codex · ' + display : display;
}

function accountDetailLabel(accountId) {
  const info = accountInfo(accountId);
  const name = info.name || accountLabel(accountId);
  const display = disambiguateAccountName(name, accountId);
  return info.planName ? display + ' · ' + info.planName : display;
}

/** 当天按来源的明细行：账号（Codex）/ 订阅（OpenCode Go）。 */
function dailyDetailLines(entry, metric) {
  if (!entry) return [];
  const lines = [];
  if (metric.key === '__total') {
    const parts = [
      ['Codex', entry.codexTokens],
      ['DeepSeek', entry.deepseekTokens],
      ['OpenCode Go', entry.opencodeTokens],
      ['其它路由', entry.opencodeOtherTokens],
      ['Antigravity（客户端）', entry.antigravityTokens],
      ['Gemini 网页端', entry.geminiWebTokens]
    ];
    for (const [name, tokens] of parts) {
      if (Number(tokens) > 0) lines.push(`${name}：${fmtTokens(tokens)}`);
    }
    return lines;
  }
  if (metric.key === 'deepseekTokens' && entry.deepseekByAccount) {
    const accounts = state.dailyData?.deepseekAccounts || [{ id: 'primary', name: '原账户' }, { id: 'secondary', name: '账户 2' }];
    for (const { id, name } of accounts) {
      const tokens = entry.deepseekByAccount[id];
      if (tokens > 0) {
        const requests = id === 'secondary' ? entry.deepseekSecondRequests : entry.deepseekRequests;
        lines.push(name + ' · ' + fmtTokens(tokens) + (requests == null ? '' : ' · ' + requests.toLocaleString('zh-CN') + ' 次请求'));
      }
    }
  }
  if (metric.key === 'codexTokens' && entry.codexByAccount) {
    const items = Object.entries(entry.codexByAccount)
      .map(([accountId, tokens]) => ({ accountId, tokens: Number(tokens) || 0 }))
      .filter((item) => item.tokens > 0)
      .sort((a, b) => b.tokens - a.tokens);
    const total = items.reduce((sum, item) => sum + item.tokens, 0);
    const MAX_ACCOUNT_LINES = 6;
    const shown = items.slice(0, MAX_ACCOUNT_LINES);
    for (const item of shown) lines.push(accountDetailLabel(item.accountId) + '：' + fmtTokens(item.tokens));
    if (items.length > shown.length) {
      const rest = items.slice(MAX_ACCOUNT_LINES);
      const restTotal = rest.reduce((sum, item) => sum + item.tokens, 0);
      lines.push('其余 ' + rest.length + ' 个账号：' + fmtTokens(restTotal));
    }
    if (items.length >= 2) lines.push('合计：' + fmtTokens(total));
  }
  if (metric.key === 'codexTokens' && entry.codexByomTokens) {
    const who = entry.codexByomAccountId ? accountLabel(entry.codexByomAccountId) : '';
    const basis = entry.codexByomLocal
      ? (who ? `已登记至 ${who} · 本机估算` : '本机估算')
      : (who ? `已登记至 ${who}` : '只列来源');
    lines.push(`反重力 BYOM · ${fmtTokens(entry.codexByomTokens)}（${basis}）`);
  }
  if (metric.key === 'opencodeTokens' && entry.opencodeByProvider) {
    for (const [provider, tokens] of Object.entries(entry.opencodeByProvider)) {
      const claw = entry.clawByProvider?.[provider];
      const byom = entry.byomByProvider?.[provider];
      if (Number(tokens) > 0) lines.push(`${providerLabel(provider)}：${fmtTokens(tokens)}` +
        (claw || byom
          ? `（${[
              claw ? `含 Claw ${fmtTokens(claw)}` : '',
              byom ? `含 BYOM ${fmtTokens(byom)}` : ''
            ].filter(Boolean).join('、')}）`
          : ''));
    }
  }
  if (metric.key.startsWith('sub:')) {
    const provider = metric.key.slice(4);
    const claw = entry.clawByProvider?.[provider];
    const byom = entry.byomByProvider?.[provider];
    if (claw) lines.push(`其中 Claw：${fmtTokens(claw)}`);
    if (byom) lines.push(`其中反重力 BYOM：${fmtTokens(byom)}`);
  }
  if (metric.key.startsWith('acc:')) {
    const id = metric.key.slice(4);
    if (entry.codexByomTokens && entry.codexByomAccountId === id) {
      lines.push(`其中反重力 BYOM：${fmtTokens(entry.codexByomTokens)}（${entry.codexByomLocal ? '本机估算' : '已计入官方按天'}）`);
    }
  }
  return lines;
}

function calendarOption({ series, metric, values, max, cell }) {
  const echarts = echartsLib();
  const first = series[0].date;
  const last = series[series.length - 1].date;
  // 0 值不画（像 GitHub 那样留空），避免整片浅色块糊住
  const data = values.filter((item) => item.value > 0).map((item) => [item.date, item.value]);
  const rawByDate = new Map(values.map((item) => [item.date, item]));
  const entryByDate = new Map(series.map((entry) => [entry.date, entry]));
  const levels = [0.16, 0.36, 0.58, 0.8, 1];
  const theme = echartsTheme();

  return {
    animation: theme.animate,
    animationDuration: 260,
    backgroundColor: 'transparent',
    tooltip: {
      trigger: 'item',
      backgroundColor: theme.tipBg,
      borderColor: theme.tipBorder,
      borderWidth: 1,
      padding: [8, 11],
      textStyle: { color: theme.tipText, fontSize: 12 },
      extraCssText: 'border-radius:10px;box-shadow:0 12px 30px rgba(31,30,29,.16)',
      formatter: (params) => {
        const item = rawByDate.get(params.value[0]);
        if (!item) return '';
        const costText = metric.costKey
          ? ` · ≈ ¥${Number(series.find((e) => e.date === item.date)?.[metric.costKey] || 0).toFixed(2)}`
          : '';
        const details = dailyDetailLines(entryByDate.get(item.date), metric);
        const detailHtml = details.length
          ? '<br/><span style="opacity:.75">' + details.map(escapeHtml).join('<br/>') + '</span>'
          : '';
        return `<b>${item.date}</b><br/>${fmtTokens(item.raw)} tokens${costText}${detailHtml}`;
      },
    },
    calendar: {
      top: 26,
      left: 'center',
      cellSize: cell,
      range: [first, last],
      itemStyle: { color: theme.empty, borderWidth: 2, borderColor: theme.gap, borderRadius: 3 },
      splitLine: { show: false },
      yearLabel: { show: false },
      dayLabel: { firstDay: 0, nameMap: ['', '一', '', '三', '', '五', ''], color: theme.label, fontSize: 10, margin: 4 },
      monthLabel: { show: true, nameMap: 'ZH', color: theme.label, fontSize: 11, margin: 10, align: 'left' },
    },
    visualMap: {
      show: false,
      min: 0,
      max: max || 1,
      calculable: false,
      inRange: {
        color: levels.map((alpha) => {
          const value = String(metric.color).replace('#', '');
          const num = parseInt(value, 16);
          return `rgba(${(num >> 16) & 255}, ${(num >> 8) & 255}, ${num & 255}, ${alpha})`;
        }),
      },
    },
    series: [
      {
        type: 'heatmap',
        coordinateSystem: 'calendar',
        data,
        itemStyle: { borderRadius: 3, borderWidth: 2, borderColor: theme.gap },
        emphasis: { itemStyle: { borderColor: theme.emphasis, borderWidth: 1 } },
      },
    ],
  };
}

function renderDailyRow(metric, series, scrollOffset) {
  const values = dailyValues(series, metric);
  const total = series.reduce((sum, entry) => sum + metricValue(entry, metric), 0);
  const cost = metric.costKey
    ? series.reduce((sum, entry) => sum + Number(entry[metric.costKey] || 0), 0)
    : null;
  const activeDays = series.filter((entry) => metricValue(entry, metric) > 0).length;
  const peak = Math.max(0, ...series.map((entry) => metricValue(entry, metric)));
  const max = Math.max(1, ...values.map((item) => item.value));

  const row = el('div', 'daily-row heat-row');
  row.style.setProperty('--row-color', metric.color || '#c96442');
  const head = el('div', 'daily-head');
  const right = el('span', '');
  right.append(document.createTextNode(`${fmtTokens(total)} tokens`));
  if (cost !== null) right.append(el('span', 'daily-cost', ` · ≈ ¥${cost.toFixed(2)}`));
  const left = el('span', 'daily-name', metric.name);
  if (metric.key.endsWith('Tokens')) {
    const mark = providerMark(metric.key.slice(0, -6));
    if (mark) left.prepend(mark);
  }
  left.append(el('span', 'hm-meta', `活跃 ${activeDays} 天 · 峰值 ${fmtTokens(peak)}`));
  head.append(left, right);

  const weeks = Math.ceil((series.length + 6) / 7);
  const availableWidth = dailyRowsEl.clientWidth - 56;
  const cell = Math.max(11, Math.min(22, Math.floor(availableWidth / weeks)));
  const scroll = el('div', 'hm-scroll');
  scroll.dataset.metric = metric.key;
  const chartEl = el('div', 'hm-chart');
  chartEl.style.height = cell * 7 + 50 + 'px';
  chartEl.style.minWidth = weeks * cell + 26 + 'px';
  scroll.append(chartEl);
  const footer = el('div', 'hm-footer');
  const legend = el('div', 'hm-legend');
  legend.append(el('span', 'hm-legend-label', '少'));
  for (let level = 0; level < 5; level += 1) {
    const chip = el('i', 'hm-legend-chip');
    const value = String(metric.color).replace('#', '');
    const num = parseInt(value, 16);
    const alpha = [0.16, 0.36, 0.58, 0.8, 1][level];
    chip.style.background = `rgba(${(num >> 16) & 255}, ${(num >> 8) & 255}, ${num & 255}, ${alpha})`;
    legend.append(chip);
  }
  legend.append(el('span', 'hm-legend-label', '多'));
  footer.append(legend);

  row.append(head, scroll, footer);

  // 等元素进 DOM 后再初始化，否则拿不到宽高
  requestAnimationFrame(() => {
    const echarts = echartsLib();
    if (!echarts || !chartEl.isConnected || chartEl.closest('#usage').hidden) return;
    const maxScroll = scroll.scrollWidth - scroll.clientWidth;
    if (maxScroll > 0) {
      scroll.tabIndex = 0;
      scroll.setAttribute('role', 'region');
      scroll.setAttribute('aria-label', metric.name + '日期，可横向滚动');
      scroll.scrollLeft = maxScroll - (scrollOffset || 0);
    }
    let chart = echarts.getInstanceByDom(chartEl);
    if (!chart) chart = echarts.init(chartEl, null, { renderer: 'canvas' });
    chart.setOption(calendarOption({ series, metric, values, max, cell }), true);
    dailyCharts.push(chart);
  });

  return row;
}

// 只拆分已经包含在渠道中的用量。官方日数据到达时，Codex 路由仅保留在来源提示里。
function byomDailySources(series) {
  const cx = day => day.codexByomLocal ? Number(day.codexByomTokens || 0) : 0;
  const go = day => Number(day.opencodeByProvider?.['antigravity-byom'] || 0);
  const hasLocalCodex = series.some(cx);
  const rows = [];
  if (series.some(go)) rows.push({
    key: 'route:go', name: '反重力 BYOM → Go（未绑定）', color: '#568572', getValue: go
  });
  if (hasLocalCodex) rows.push({
    key: 'route:codex', name: '反重力 BYOM → Codex（本机估算）', color: '#c15f3c', getValue: cx
  });
  return { codexLabel: hasLocalCodex ? 'Codex（含本机估算）' : 'Codex（官方按天）', rows };
}

function renderDaily(data) {
  if (dailyRowsEl.closest('#usage').hidden) return;
  const offsets = new Map();
  if (dailyRowsEl.dataset.range === dailyRange) {
    for (const scroll of dailyRowsEl.querySelectorAll('.hm-scroll[tabindex]')) {
      offsets.set(scroll.dataset.metric, scroll.scrollWidth - scroll.clientWidth - scroll.scrollLeft);
    }
  }
  dailyRowsEl.dataset.range = dailyRange;
  disposeDailyCharts();
  dailyRowsEl.replaceChildren();
  const series = historySeries(data, dailyRange);
  if (!series.length) {
    dailyRowsEl.append(el('div', 'skeleton small', '暂无每日用量数据'));
    return;
  }

  // ① 合计热力图（所有来源相加，常驻显示）
  const totalMetric = {
    key: '__total',
    name: '按日归档合计',
    color: themeColor('--accent', '#5b4a3e'),
    getValue: totalOf,
  };
  if (!dailyFilter || dailyFilter.has(totalMetric.key)) dailyRowsEl.append(renderDailyRow(totalMetric, series, offsets.get(totalMetric.key)));

  // ② 分渠道（可整体折叠）
  const detail = el('div', 'daily-detail');
  detail.id = 'daily-detail';
  const routes = byomDailySources(series);
  const channelMetrics = [
    { key: 'codexTokens', name: routes.codexLabel, color: moduleColor('codex', '#c15f3c'), costKey: null },
    {
      key: 'deepseekTokens',
      name: data.deepseekSource === 'accounts' ? 'DeepSeek（分账户归档）'
        : data.deepseekSource === 'official' ? 'DeepSeek（官方按天）' : 'DeepSeek（本机估算）',
      color: moduleColor('deepseek', '#bb8a52'),
      costKey: 'deepseekCostCny',
    },
    { key: 'opencodeTokens', name: 'OpenCode Go（本机估算）', color: moduleColor('opencode', '#7e8f6b'), costKey: 'opencodeCostCny' },
    {
      key: 'opencodeOtherTokens',
      name: 'OpenCode 其它路由（本机估算）',
      color: moduleColor('other', '#9c958c'),
      costKey: 'opencodeOtherCostCny',
      hideIfZero: true,
    },
    {
      key: 'antigravityTokens',
      name: 'Google Antigravity（客户端本机）',
      color: moduleColor('antigravity', '#2563eb'),
      costKey: null,
      hideIfZero: true,
    },
    {
      key: 'geminiWebTokens',
      name: 'Gemini 网页端（网页端估算）',
      color: moduleColor('gemini-web', '#7c3aed'),
      costKey: null,
      hideIfZero: true,
    },
  ];
  const visibleChannels = channelMetrics.filter((metric) => {
    const sum = series.reduce((acc, entry) => acc + metricValue(entry, metric), 0);
    if (metric.hideIfZero && sum === 0) return false;
    return !dailyFilter || dailyFilter.has(metric.key);
  });
  for (const metric of visibleChannels) detail.append(renderDailyRow(metric, series, offsets.get(metric.key)));

  // ③ 每个订阅源 / 账号一份热力图（单独一个折叠按钮）
  const subs = (state.config && state.config.providers && state.config.providers.opencodeGo && state.config.providers.opencodeGo.subscriptions) || [];
  const accounts = (state.config && state.config.providers && state.config.providers.codex && state.config.providers.codex.accounts) || [];
  const sourceMetrics = [];
  subs.forEach((sub, index) => {
    if (!sub?.provider || subs.some(s => s !== sub && s.provider === sub.provider)) return;
    sourceMetrics.push({
      key: `sub:${sub.provider}`,
      name: `订阅 · ${sub.name}`,
      color: ['#7e8f6b', '#93a381', '#a8b598'][index % 3],
      getValue: (entry) => Number((entry.opencodeByProvider || {})[sub.provider] || 0),
    });
  });
  accounts.forEach((account, index) => {
    const id = account && account.accountId;
    if (!id) return;
    const dailyAccount = data.codexAccounts?.find((entry) => entry.id === id && !entry.orphan);
    sourceMetrics.push({
      key: `acc:${id}`,
      name: truncateText('账号 · ' + (dailyAccount?.name || disambiguateAccountName(account.displayName || account.name, id)), DISPLAY_NAME_LIMIT),
      color: ['#c15f3c', '#cf795a', '#dc9a80'][index % 3],
      getValue: (entry) => Number((entry.codexByAccount || {})[id] || 0),
    });
  });

  sourceMetrics.push(...routes.rows);
  const visibleSources = sourceMetrics.filter((metric) => {
    const sum = series.reduce((acc, entry) => acc + metricValue(entry, metric), 0);
    // 新订阅即使还没用量也显示，提醒它已被纳入统计
    if (sum <= 0 && !metric.key.startsWith('sub:')) return false;
    return !dailyFilter || dailyFilter.has(metric.key);
  });
  // 记录可选项，供筛选弹层渲染
  state.dailyFilterOptions = [
    { key: totalMetric.key, name: '所有来源合计', kind: '汇总' },
    ...channelMetrics
      .filter((metric) => {
        if (metric.hideIfZero && series.reduce((acc, entry) => acc + metricValue(entry, metric), 0) === 0) return false;
        return true;
      })
      .map((metric) => ({ key: metric.key, name: metric.name, kind: '分渠道' })),
    ...sourceMetrics
      .filter((metric) => {
        const sum = series.reduce((acc, entry) => acc + metricValue(entry, metric), 0);
        return sum > 0 || metric.key.startsWith('sub:');
      })
      .map((metric) => ({ key: metric.key, name: metric.name, kind: metric.key.startsWith('route:') ? '反重力路由' : '订阅 / 账号' }))
  ];

  if (visibleSources.length) {
    const head = el('div', 'daily-group-head');
    const group = visibleSources.some(metric => metric.key.startsWith('route:')) ? '按订阅 / 账号 / 路由拆分' : '按订阅 / 账号拆分';
    head.append(el('span', 'daily-group-label', `${group}（${visibleSources.length}）`));
    const toggle = el('button', 'group-toggle', subGroupVisible ? '收起' : '展开');
    toggle.type = 'button';
    toggle.setAttribute('aria-expanded', subGroupVisible ? 'true' : 'false');
    toggle.classList.toggle('is-off', !subGroupVisible);
    toggle.addEventListener('click', () => {
      subGroupVisible = !subGroupVisible;
      try {
        window.localStorage.setItem('qb-daily-sub-group', subGroupVisible ? '1' : '0');
      } catch {
        /* 隐私模式忽略 */
      }
      const wrap = document.querySelector('#daily-sub-rows');
      if (wrap) wrap.style.display = subGroupVisible ? '' : 'none';
      toggle.textContent = subGroupVisible ? '收起' : '展开';
      toggle.setAttribute('aria-expanded', subGroupVisible ? 'true' : 'false');
      toggle.classList.toggle('is-off', !subGroupVisible);
    });
    head.append(toggle);
    detail.append(head);

    const subWrap = el('div', 'daily-sub-rows');
    subWrap.id = 'daily-sub-rows';
    subWrap.style.display = subGroupVisible ? '' : 'none';
    for (const metric of visibleSources) subWrap.append(renderDailyRow(metric, series, offsets.get(metric.key)));
    detail.append(subWrap);
  }

  dailyRowsEl.append(detail);
  detail.style.display = dailyDetailVisible ? '' : 'none';
  updateDailyToggle(visibleChannels.length + visibleSources.length);
  renderFilterPopover();

  // ④ 覆盖说明
  const notes = [];
  if (data.history && data.history.days) {
    notes.push(`已存档 ${data.history.days} 天${data.history.firstDate ? `（自 ${data.history.firstDate}）` : ''}，此后每天自动累积；取消订阅/删账号后历史仍保留`);
  }
  const staleList = Array.isArray(data.codexStale) ? data.codexStale.filter((item) => item && !item.noData) : [];
  const noDataList = Array.isArray(data.codexStale) ? data.codexStale.filter((item) => item && item.noData) : [];
  if (staleList.length) notes.push(`Codex：${staleList.length} 个账号用历史快照补全天数据`);
  if (noDataList.length) {
    notes.push(`Codex：${noDataList.map((item) => item.name).join('、')} 暂无按天数据（登录态失效，重新登录后自动补）`);
  }
  if (!dailyRowsEl.querySelector('.heat-row')) {
    dailyRowsEl.append(el('div', 'daily-note', '没有勾选任何热力图：点右上角「筛选」重新选择'));
  }
  if (notes.length) dailyRowsEl.append(el('div', 'daily-note', notes.join(' · ')));

  const modeLabel = dailyMode === 'day' ? '按天' : dailyMode === 'week' ? '按周合计' : '累计总量';
  const history = data.history && data.history.days
    ? `已存档 ${data.history.days} 天${data.history.firstDate ? `（自 ${data.history.firstDate}）` : ''}`
    : '长期存档已开启';
  const rangeLabel = dailyRange === '90' ? '近 90 天' : dailyRange === 'all' ? '全部历史' : '近一年';
  dailyUpdatedEl.textContent = state.dailyFailed ? '每日归档更新失败，沿用上次数据' : `${rangeLabel} · ${modeLabel} · ${history}`;
}

function renderActiveHistoryView(data) {
  renderDaily(data);
  renderTotalChart(data);
}

function historySeries(data, range) {
  const series = Array.isArray(data?.series) ? data.series : [];
  if (range === 'month' && series.length) {
    const month = series.at(-1).date.slice(0, 7);
    return series.filter(({ date }) => date.startsWith(month));
  }
  if (range !== 'all') return series.slice(-Number(range));
  const firstDate = data?.history?.firstDate;
  return firstDate ? series.filter(({ date }) => date >= firstDate) : [];
}

let dailyRequest = 0;

async function loadDaily(force = false) {
  const request = ++dailyRequest;
  try {
    const days = dailyRange === 'all' || totalRange === 'all' ? 0 : Number(dailyRange);
    const data = await api(`/api/daily?days=${days}${force ? '&refresh=1' : ''}`);
    if (request !== dailyRequest) return;
    const firstLoad = !state.dailyData;
    state.dailyFailed = false;
    state.dailyData = data;
    renderRecentUsage();
    renderGoTrends();
    renderActiveHistoryView(data);
    if (firstLoad) syncInitialDailyAnchor();
  } catch {
    if (request !== dailyRequest) return;
    state.dailyFailed = true;
    dailyUpdatedEl.textContent = '每日用量统计失败';
    renderRecentUsage();
    renderGoTrends();
    renderTotalChart(state.dailyData);
  }
}

function fmtClock(iso) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleTimeString('zh-CN', { hour12: false });
}

function fmtAgo(iso) {
  const ms = Date.now() - new Date(iso).getTime();
  if (!Number.isFinite(ms) || ms < 0) return '刚刚';
  const seconds = Math.floor(ms / 1000);
  if (seconds < 10) return '刚刚';
  if (seconds < 60) return `${seconds} 秒前`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} 小时前`;
  return `${Math.floor(hours / 24)} 天前`;
}

function fmtReset(iso) {
  const target = new Date(iso).getTime();
  if (!Number.isFinite(target)) return '';
  const ms = target - Date.now();
  if (ms <= 0) return '即将重置';
  const seconds = Math.floor(ms / 1000);
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  if (days > 0) return `${days} 天 ${hours} 小时后重置`;
  if (hours > 0) return `${hours} 小时 ${minutes} 分后重置`;
  if (minutes > 0) return `${minutes} 分钟后重置`;
  return `${seconds} 秒后重置`;
}

function statusChip(status) {
  const map = {
    ok: ['正常', 'ok'],
    error: ['查询失败', 'error'],
    unsubscribed: ['本月未订阅', 'unconfigured'],
    unconfigured: ['未配置', 'unconfigured'],
    stale: ['历史数据', 'stale']
  };
  const [label, cls] = map[status] || ['未知', ''];
  const node = el('span', `status ${cls}`);
  node.append(el('span', 'dot'), el('span', '', label));
  return node;
}

function kindBadge(kind) {
  if (kind === 'codex') return el('span', 'badge codex', 'Codex');
  if (kind === 'opencode-go') return el('span', 'badge go', 'OpenCode Go');
  if (kind === 'antigravity') return el('span', 'badge antigravity', '客户端 · Antigravity');
  if (kind === 'gemini-web') return el('span', 'badge gemini-web', '网页端 · Gemini');
  return el('span', 'badge relay', '中转站');
}

function windowMeta(window) {
  const fragment = document.createDocumentFragment();
  const used = clampQuotaPercent(window.usedPercent);
  const hasCounts = Number.isFinite(Number(window.usedCount)) && Number.isFinite(Number(window.limitCount)) && Number(window.limitCount) > 0;
  if (hasCounts) {
    const usedCount = Number(window.usedCount);
    const limitCount = Number(window.limitCount);
    const remainCount = Math.max(0, limitCount - usedCount);
    fragment.append(
      el('span', 'window-usage', `已用 ${usedCount}/${limitCount} 次（${fmtQuotaPercent(used)}）· 剩余 ${remainCount} 次`)
    );
  } else if (used !== null) {
    fragment.append(el('span', 'window-usage', `已用 ${fmtQuotaPercent(used)} · 剩余 ${fmtQuotaPercent(100 - used)}`));
  }
  if (window.resetAt) {
    if (fragment.childNodes.length) fragment.append(el('span', 'reset-delimiter', ' · '));
    const timer = el('span', '', fmtReset(window.resetAt));
    timer.dataset.reset = window.resetAt;
    fragment.append(timer);
  }
  if (!fragment.childNodes.length) fragment.append(el('span', '', window.unlimited ? '无限额度' : ''));
  return fragment;
}

function renderWindow(window) {
  const used = window.usedPercent;
  const row = el('div', 'window');
  const kind = windowKindOf(window);
  if (kind) row.dataset.kind = kind;
  const head = el('div', 'window-head');
  head.append(el('span', 'wlabel', windowDisplayLabel(window)), el('span', 'wmeta'));
  if (kind === 'custom' && window.windowSeconds) {
    head.firstChild.title = '接口返回周期：' + formatWindowSeconds(window.windowSeconds) + '（' + window.windowSeconds + ' 秒）';
  }
  head.lastChild.append(windowMeta(window));

  const bar = el('div', 'bar');
  const fill = el('div', `fill ${levelClass(used)}`.trim());
  fill.style.width = `${clampPercent(used)}%`;
  bar.append(fill);
  row.append(head, bar);
  return row;
}

function renderBalance(window, provider) {
  const wrap = el('div', 'balance');
  const amount = el('div', 'amount');
  if (window.unlimited) amount.textContent = '无限额度';
  else amount.textContent = fmtMoney(window.remaining, window.unit);

  const parts = [];
  if (window.spend !== null && window.spend !== undefined) parts.push(`已用 ${fmtMoney(window.spend, window.unit)}`);
  if (window.limit !== null && window.limit !== undefined) parts.push(`共 ${fmtMoney(window.limit, window.unit)}`);
  wrap.append(amount);
  if (parts.length) wrap.append(el('div', 'balance-sub', parts.join(' / ')));
  if (window.usedPercent !== null && window.usedPercent !== undefined) {
    const bar = el('div', 'bar');
    const fill = el('div', `fill ${levelClass(window.usedPercent)}`.trim());
    fill.style.width = `${clampPercent(window.usedPercent)}%`;
    bar.append(fill);
    wrap.append(bar);
  }
  return wrap;
}

function cardAction(label, onClick, className = 'icon-btn') {
  const button = el('button', className, label);
  button.type = 'button';
  button.addEventListener('click', onClick);
  return button;
}

function platformMetrics(provider) {
  const balance = provider.windows && provider.windows[0] ? provider.windows[0].remaining : null;
  const wrap = el('div', 'ds-metrics');
  const metric = (label, value, extra = '') => {
    const box = el('div', 'ds-metric');
    box.append(el('div', 'ds-label', label), el('div', `ds-value ${extra}`.trim(), value));
    return box;
  };
  wrap.append(metric('余额', fmtMoney(balance, 'CNY')));
  wrap.append(metric('累计消费', fmtMoney(provider.spentCny, 'CNY'), 'spend'));

  const body = el('div', 'ds-body');
  const ds = state.usage?.channels?.find(channel => channel.id === 'deepseek');
  const account = ds?.accounts?.find(a => a.id === provider.accountId);
  if (account?.tokens) {
    const total = el('div', 'ds-30d');
    total.append(el('span', 'ds-30d-label', '已登记 '), el('b', '', account.tokens.toLocaleString('zh-CN') + ' tokens'));
    const metrics = [];
    if (account.requests != null) metrics.push(account.requests.toLocaleString('zh-CN') + ' 次请求');
    if (account.costCny != null) metrics.push('已记录费用 ' + fmtMoney(account.costCny, 'CNY'));
    body.append(total);
    if (metrics.length) body.append(el('div', 'ds-30d', metrics.join(' · ')));
  }
  if (provider.status === 'ok' || provider.stale || !account?.tokens) body.append(wrap);
  if (provider.tokens30d !== null && provider.tokens30d !== undefined) {
    const strip = el('div', 'ds-30d');
    strip.append(el('span', 'ds-30d-label', '近 30 天用量 '));
    strip.append(el('b', '', `${fmtTokens(provider.tokens30d)} tokens`));
    body.append(strip);
  } else if (provider.status === 'ok') {
    body.append(el('div', 'ds-30d', '近 30 天用量暂时不可用'));
  }
  return body;
}

/** 判断一个 Codex 卡片是否来自设备码登录的托管账号（优先用服务端字段，缺失时按名字匹配配置兜底）。 */
function isManagedCodexProvider(provider) {
  if (provider.managed === true) return true;
  if (provider.kind !== 'codex') return false;
  const label = String(provider.name || '').replace(/^Codex · /, '');
  const accounts = (state.config && state.config.providers && state.config.providers.codex && state.config.providers.codex.accounts) || [];
  return accounts.some(
    (account) =>
      account &&
      account.name === label &&
      (account.managed === true || /codex-profiles/i.test(account.authPath || ''))
  );
}

let goModelRequest;
const goEstimateDialog = document.querySelector('#go-estimate-dialog');
const goEstimateForm = document.querySelector('#go-estimate-form');
const goEstimateScope = document.querySelector('#go-estimate-scope');
const goEstimateError = document.querySelector('#go-estimate-error');
let goEstimateTarget;

function goEstimateKey(provider) {
  return 'qb-go-estimate:' + JSON.stringify([provider.subscription ?? provider.id, provider.provider]);
}

function activeGoCycleEnd(provider) {
  const end = provider.status === 'ok' && provider.windows?.find((item) => item.key === 'monthly')?.resetAt;
  return end && Date.parse(end) > Date.now() ? new Date(end).toISOString() : null;
}

function savedGoEstimate(provider) {
  try {
    return JSON.parse(localStorage.getItem(goEstimateKey(provider)) || 'null');
  } catch {
    return null;
  }
}

function clearGoEstimate(subscription) {
  const key = goEstimateKey(subscription);
  if (goEstimateTarget?.key === key) goEstimateTarget = null;
  goModelRequest = null;
  if (state.goModels) {
    state.goModels.subscriptions = state.goModels.subscriptions.filter(({ id }) => id !== subscription.id);
  }
  try {
    localStorage.removeItem(key);
  } catch {}
}

function openGoEstimateDialog(provider) {
  const cycleEnd = activeGoCycleEnd(provider);
  if (!cycleEnd) return;
  const existing = savedGoEstimate(provider);
  goEstimateTarget = { key: goEstimateKey(provider), cycleEnd };
  goEstimateForm.reset();
  goEstimateForm.elements.from.min = firstFullGoCycleDay(cycleEnd);
  goEstimateForm.elements.from.max = new Date().toISOString().slice(0, 10);
  goEstimateForm.elements.from.value = existing?.cycleEnd === cycleEnd ? existing.from : goEstimateForm.elements.from.min;
  if (existing?.plan) goEstimateForm.elements.plan.value = existing.plan;
  goEstimateScope.textContent = `${provider.name} · ${new Date(cycleEnd).toLocaleString('zh-CN')} 续订`;
  goEstimateError.textContent = '';
  goEstimateDialog.showModal();
}

goEstimateForm.elements.cancel.addEventListener('click', () => goEstimateDialog.close());
goEstimateForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  const target = goEstimateTarget;
  if (!target) return;
  const { csv, from: fromField, plan: planField, save } = goEstimateForm.elements;
  const file = csv.files[0];
  const from = fromField.value;
  const plan = planField.value;
  const through = new Date().toISOString().slice(0, 10);
  goEstimateError.textContent = '';
  if (!from || from < firstFullGoCycleDay(target.cycleEnd) || from > through) {
    goEstimateError.textContent = '请从本账期的完整 UTC 日期中选择起始日。';
    return;
  }
  if (!file || !/\.csv$/i.test(file.name) || file.size > 16 * 1024 * 1024) {
    goEstimateError.textContent = '请选择一个不超过 16 MB 的官网用量 CSV。';
    return;
  }
  if (/^usage-(?:user_|svcacct_)/i.test(file.name)) {
    goEstimateError.textContent = '请导出工作区的用量 CSV。成员或服务账号明细只覆盖部分请求。';
    return;
  }
  save.disabled = true;
  try {
    const catalog = await api('/go-model-limits.json', { cache: 'no-store' });
    const limits = new Map(catalog.models.map(({ id, limits }) => [id, limits[plan]]));
    const rows = readGoWorkspaceCosts(await file.text(), { from, through, limits });
    const payload = { cycleEnd: target.cycleEnd, from, through, plan, catalogDate: catalog.retrievedAt, rows };
    if (!buildGoQuotaEstimate(payload, target.cycleEnd)) throw new Error('这段账期没有可用于估算的 Go 模型费用。');
    const live = state.data?.providers?.find((item) => item.kind === 'opencode-go' && goEstimateKey(item) === target.key);
    if (goEstimateTarget !== target || !goEstimateDialog.open) return;
    if (!live || activeGoCycleEnd(live) !== target.cycleEnd) throw new Error('订阅账期已更新，请重新打开这张卡再导入。');
    localStorage.setItem(target.key, JSON.stringify(payload));
    goEstimateDialog.close();
    render();
  } catch (error) {
    if (goEstimateTarget === target && goEstimateDialog.open) {
      goEstimateError.textContent = error?.name === 'QuotaExceededError' ? '浏览器没有足够空间保存估算。' : String(error?.message || '无法导入这份 CSV。');
    }
  } finally {
    save.disabled = false;
  }
});

function loadGoModelUsage(force = false) {
  if (goModelRequest || !cardsEl.clientWidth ||
      !state.data?.providers?.some((provider) => provider.kind === 'opencode-go' && provider.subscription)) return;
  const request = api(`/api/opencode-go/model-usage${force ? '?refresh=1' : ''}`)
    .catch(() => ({ status: 'unavailable', subscriptions: [] }))
    .then((data) => {
      if (goModelRequest !== request) return;
      const changed = JSON.stringify(state.goModels) !== JSON.stringify(data);
      state.goModels = data;
      if (changed) render();
    })
    .finally(() => {
      if (goModelRequest === request) goModelRequest = null;
    });
  goModelRequest = request;
}

function goEstimateSyncHint(official, cycleEnd) {
  if (!cycleEnd || !official) return '';
  if (official.cycleEnd && official.cycleEnd !== cycleEnd) return '正在等待本期官网明细。';
  switch (official.status) {
    case 'denied': return '官网明细需要用量读取权限。';
    case 'incomplete': return '官网明细或模型权重暂不完整。';
    case 'pending': return '正在等待本期官网明细。';
    case 'unavailable': return '暂时无法同步官网明细。';
    default: return '';
  }
}

function goModelEntry(provider) {
  const configured = state.config?.providers?.opencodeGo?.subscriptions?.find(({ id }) => id === provider.subscription);
  const route = provider.provider || configured?.provider;
  return state.goModels?.subscriptions?.find((item) =>
    item.id === provider.subscription && (!route || item.provider === route));
}

function quotaIcon(name) {
  const icon = window.lucide?.icons?.[name];
  const node = icon && window.lucide.createElement ? window.lucide.createElement(icon) : el('span');
  node.setAttribute('aria-hidden', 'true');
  return node;
}

function quotaSection(title, caption, icon) {
  const head = el('div', 'usage-head quota-group-head');
  const heading = el('h2', '', title);
  heading.prepend(typeof icon === 'string' ? quotaIcon(icon) : icon);
  head.append(heading, el('span', 'usage-updated', caption));
  return head;
}

// 产品标记只放在分组标题上，账号页签继续使用各自的登录来源图标。
function openCodeMark() {
  const mark = el('span', 'opencode-mark');
  mark.setAttribute('aria-hidden', 'true');
  return mark;
}

// 只根据用户设置的显示名选择图标，归属、切换和刷新始终按 subscription 匹配。
function goAccount(provider) {
  const label = shortGoName(provider.name || provider.subscription);
  if (/^(谷歌|google)$/i.test(label)) return { kind: 'google', label: 'Google' };
  if (/^github$/i.test(label)) return { kind: 'github', label: 'GitHub' };
  if (/^outlook$/i.test(label)) return { kind: 'outlook', label: 'Outlook' };
  return { kind: 'custom', label: label || 'OpenCode Go' };
}

// 本机绘制账号标识，不向第三方发送页面请求。
const goAccountPaths = {
  google: [
    ['#4285f4', 'M22.6 12.25c0-.78-.07-1.54-.2-2.25H12v4.26h5.94a5.1 5.1 0 0 1-2.2 3.34v2.76h3.56c2.08-1.91 3.3-4.72 3.3-8.11Z'],
    ['#34a853', 'M12 23c2.97 0 5.46-.98 7.3-2.64l-3.56-2.76a6.6 6.6 0 0 1-3.74 1.07 6.65 6.65 0 0 1-6.26-4.59H2.06v2.85A11 11 0 0 0 12 23Z'],
    ['#fbbc05', 'M5.74 14.08a6.7 6.7 0 0 1 0-4.16V7.07H2.06a11.08 11.08 0 0 0 0 9.86Z'],
    ['#ea4335', 'M12 5.33a6 6 0 0 1 4.21 1.65l3.15-3.15A10.55 10.55 0 0 0 12 1a11 11 0 0 0-9.94 6.07l3.68 2.85A6.65 6.65 0 0 1 12 5.33Z']
  ],
  github: [
    ['currentColor', 'M12 .8a11.5 11.5 0 0 0-3.64 22.4c.57.11.78-.25.78-.55v-2.14c-3.19.69-3.86-1.36-3.86-1.36-.52-1.33-1.28-1.68-1.28-1.68-1.05-.72.08-.71.08-.71 1.16.08 1.77 1.18 1.77 1.18 1.03 1.77 2.7 1.26 3.36.97.11-.75.41-1.26.74-1.55-2.55-.29-5.23-1.28-5.23-5.68 0-1.25.45-2.28 1.18-3.08-.12-.29-.51-1.46.11-3.04 0 0 .97-.31 3.17 1.18a10.9 10.9 0 0 1 5.76 0c2.19-1.49 3.16-1.18 3.16-1.18.63 1.58.24 2.75.12 3.04.73.8 1.17 1.83 1.17 3.08 0 4.41-2.68 5.38-5.24 5.67.41.36.78 1.06.78 2.14v3.16c0 .31.2.67.79.55A11.5 11.5 0 0 0 12 .8Z']
  ],
  outlook: [
    ['#0e54ad', 'M6 3a1 1 0 0 1 1-1h13a1 1 0 0 1 1 1v17H6Z'],
    ['#35baff', 'M7 5h13v10H7Z'],
    ['#0d6abe', 'M7 10h16v11H7Z'],
    ['#5acaff', 'M6 9h17l-9 7Z'],
    ['#1896ec', 'M23 10v10a1 1 0 0 1-1 1H6Z'],
    ['#1454ad', 'M1 6h11a1 1 0 0 1 1 1v11a1 1 0 0 1-1 1H1a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1Z'],
    ['white', 'M6.5 8.2c-4.9 0-5.2 8.6-.1 8.6s5.3-8.6.1-8.6Zm0 1.6c2.7 0 2.55 5.4 0 5.4s-2.7-5.4 0-5.4Z']
  ]
};

function goAccountMark(kind) {
  const mark = el('span', 'go-account-mark');
  mark.setAttribute('aria-hidden', 'true');
  const paths = goAccountPaths[kind];
  if (!paths) {
    mark.append(quotaIcon('UserRound'));
    return mark;
  }
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  for (const [fill, shape] of paths) {
    const path = document.createElementNS(svg.namespaceURI, 'path');
    path.setAttribute('fill', fill);
    path.setAttribute('fill-rule', 'evenodd');
    path.setAttribute('d', shape);
    svg.append(path);
  }
  mark.append(svg);
  return mark;
}

function createGoIdentity(account, card) {
  const header = el('header', 'go-identity');
  const head = card.querySelector('.card-head');
  const name = head.querySelector('.card-name');
  // 标准账号名已在页签中展示。自定义长名称在卡内保留完整可见文本。
  if (account.kind === 'custom') name.textContent = account.label;
  else name.remove();
  if (!head.querySelector('.card-title').childElementCount) head.querySelector('.card-title').remove();
  const trend = el('div', 'go-trend');
  trend.hidden = true;
  header.append(head, card.querySelector('.card-foot'), trend);
  return header;
}

// 沿用每日用量热力图的 UTC+8 归档。缺路由记录的日期按零计，来源不唯一时隐藏趋势。
function renderGoTrends() {
  const days = historySeries(state.dailyData, '14');
  const configured = state.config?.providers?.opencodeGo?.subscriptions || [];
  const providers = (state.data?.providers || []).filter(p => p.kind === 'opencode-go' && p.subscription);
  const routeFor = p => p.provider || configured.find(s => s.id === p.subscription)?.provider;
  const ready = !state.dailyFailed && days.length === 14 && days.every(({ date }, i) =>
    i === 0 || Date.parse(date) - Date.parse(days[i - 1].date) === 86400000);
  for (const pair of cardsEl.querySelectorAll('.go-quota-pair')) {
    const trend = pair.querySelector('.go-trend');
    trend.hidden = true;
    if (!ready) continue;
    const p = providers.find(item => item.subscription === pair.dataset.subscription);
    if (!p || p.status !== 'ok' || p.stale) continue;
    const route = routeFor(p);
    if (!route || goModelEntry(p)?.status === 'ambiguous' ||
        providers.some(other => other !== p && routeFor(other) === route) ||
        configured.some(other => other.id !== p.subscription && other.provider === route)) continue;
    const values = days.map(day => Number(day.opencodeByProvider?.[route] ?? 0));
    const peak = Math.max(...values);
    if (!(peak > 0) || !values.every(v => Number.isSafeInteger(v) && v >= 0)) continue;
    const sum = values.reduce((a, b) => a + b, 0);
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 108 30');
    svg.setAttribute('aria-hidden', 'true');
    const points = values.map((value, i) => `${2 + i * 8} ${(27 - 24 * value / peak).toFixed(2)}`).join(' L');
    for (const d of [`M2 29 L${points} L106 29 Z`, `M${points}`]) {
      const path = document.createElementNS(svg.namespaceURI, 'path');
      path.setAttribute('d', d);
      svg.append(path);
    }
    const caption = el('span', '', '本机近 14 天');
    trend.title = `本机归档 UTC+8 · ${dateSpan(days)} · ${sum.toLocaleString('zh-CN')} Token`;
    trend.setAttribute('aria-label', trend.title);
    trend.setAttribute('role', 'img');
    trend.replaceChildren(caption, el('strong', '', fmtTokens(sum)), svg);
    trend.hidden = false;
  }
}

function goLocalUsage(provider) {
  const go = state.usage?.channels?.find(channel => channel.id === 'opencode');
  const sub = go?.subs?.find(item => item.id === provider.subscription &&
    (!provider.provider || item.provider === provider.provider));
  if (!sub) return null;
  if (sub.status === 'ambiguous' || go.subs.some(other => other !== sub && other.provider === sub.provider)) {
    return { status: 'ambiguous' };
  }
  return sub;
}

function goTokenEquation(current) {
  const dsh = Number(current.dshTokens ?? current.tokens?.total ?? 0).toLocaleString('zh-CN');
  const parts = [`本机会话 ${dsh}`];
  if (current.claw?.requests) parts.push(`Claw ${Number(current.claw.tokens?.total || 0).toLocaleString('zh-CN')}`);
  if (current.byom?.requests) parts.push(`反重力 BYOM ${Number(current.byom.tokens?.total || 0).toLocaleString('zh-CN')}`);
  return `${parts.join(' + ')} = ${Number(current.tokens?.total || 0).toLocaleString('zh-CN')} Token。输入已扣除缓存，官网累计单列。`;
}

function goClawBreakdown(current, summary) {
  const block = el('div', 'go-claw');
  const claw = current.claw;
  const head = el('div', 'go-claw-head');
  const label = el('span', 'go-claw-label', '其中 Claw');
  label.prepend(quotaIcon('Layers'));
  head.append(label);
  block.append(head);
  if (!claw?.requests) {
    head.append(el('span', 'go-claw-empty', summary.partial ? '未能完整读取' :
      claw ? '暂无匹配记录' : '未绑定此订阅'));
    return block;
  }
  head.append(el('span', 'go-claw-count', `${claw.requests.toLocaleString('zh-CN')} 次请求`),
    el('strong', 'go-claw-total', `${claw.tokens.total.toLocaleString('zh-CN')} Token`));
  const split = el('div', 'go-claw-split');
  const { input, cached, cacheWrite, output } = claw.tokens;
  for (const [title, value] of [['输入', input], ['缓存', cached + cacheWrite], ['输出', output]]) {
    const part = el('span', 'go-claw-part', title);
    part.append(el('b', '', value.toLocaleString('zh-CN')));
    split.append(part);
  }
  block.append(split);
  block.title = goTokenEquation(current);
  return block;
}

function goByomBreakdown(current) {
  const block = el('div', 'go-claw go-byom');
  const byom = current.byom;
  const head = el('div', 'go-claw-head');
  const label = el('span', 'go-claw-label', '其中反重力 BYOM');
  const mark = typeof providerMark === 'function' ? providerMark('antigravity') : null;
  if (mark) label.prepend(mark);
  head.append(label,
    el('span', 'go-claw-count', `${Number(byom?.requests || 0).toLocaleString('zh-CN')} 次请求`),
    el('strong', 'go-claw-total', `${Number(byom?.tokens?.total || 0).toLocaleString('zh-CN')} Token`));
  block.append(head);
  const split = el('div', 'go-claw-split');
  const tokens = byom?.tokens || {};
  for (const [title, value] of [
    ['输入', Number(tokens.input || 0)],
    ['缓存', Number(tokens.cached || 0) + Number(tokens.cacheWrite || 0)],
    ['输出', Number(tokens.output || 0)]
  ]) {
    const part = el('span', 'go-claw-part', title);
    part.append(el('b', '', value.toLocaleString('zh-CN')));
    split.append(part);
  }
  block.append(split);
  block.title = goTokenEquation(current) +
    ((byom?.models || []).length
      ? ' 模型：' + byom.models.map(m => `${m.model} ${Number(m.total || 0).toLocaleString('zh-CN')}`).join(' · ') + '。'
      : '');
  return block;
}

function goTokenRow(label, count, info, official = false) {
  const row = el('div', 'go-token-row');
  const value = el('strong', 'go-token-value', count == null ? '—' : fmtTokens(count));
  if (count != null) value.title = `精确值：${Number(count).toLocaleString('zh-CN')} tokens`;
  const caption = el('span', 'go-token-label', label);
  caption.prepend(quotaIcon(official ? 'Cloud' : 'Monitor'));
  if (official) caption.append(el('span', 'go-cross-device', '跨设备'));
  row.append(caption, value, el('span', 'go-token-info', info));
  return row;
}

function goOfficialTokensNote(provider) {
  const label = '官网累计 Token';
  const unavailable = (message) => goTokenRow(label, null, message, true);
  if (!state.goModels) return unavailable('正在读取…');
  const official = goModelEntry(provider)?.officialTokens;
  if (official?.status === 'denied') return unavailable('缺少官网用量读取权限');
  if (official?.status === 'empty') return unavailable('官网导出暂无 Go 用量记录');
  if ((official?.status === 'ok' || official?.status === 'stale') &&
      Number.isSafeInteger(official.totalTokens) && official.totalTokens >= 0 &&
      official.from && official.through) {
    const syncStatus = official.status === 'stale' ? ' · 同步暂缓' : '';
    const row = goTokenRow(label, official.totalTokens, `UTC ${official.from} 至 ${official.through}${syncStatus}`, true);
    row.title = '范围为已记录的首尾日期，中间可能有缺口。';
    return row;
  }
  return unavailable('暂时无法读取官网用量');
}

function detailPercent(count, total) {
  const ratio = total > 0 ? count / total * 100 : 0;
  return ratio > 0 && ratio < 0.01 ? '<0.01%' : `${ratio.toFixed(2)}%`;
}

const mixKeys = ['input', 'output', 'cache'];
function tokenMixBar(counts) {
  const bar = el('span', 'go-mix-bar');
  bar.setAttribute('aria-hidden', 'true');
  for (const key of mixKeys) {
    const part = el('span', 'mix-' + key);
    part.style.width = (counts.total > 0 ? counts[key] / counts.total * 100 : 0) + '%';
    bar.append(part);
  }
  return bar;
}

function tokenMixSummary(totals) {
  const mix = el('span', 'go-mix');
  mix.append(tokenMixBar(totals));
  for (const [i, label] of ['输入', '输出', '缓存'].entries()) {
    const key = mixKeys[i];
    mix.append(el('span', 'mix-key mix-' + key, `${label} ${detailPercent(totals[key], totals.total)}`));
  }
  mix.title = '官网明细合计占比 · 未缓存输入、输出、缓存读写';
  return mix;
}

function createGoOfficialModelDetails(provider, open) {
  const panel = el('details', 'panel go-official-model-details');
  panel.dataset.subscription = provider.subscription;
  panel.open = open;
  const title = '官网模型 Token 明细';
  const summary = el('summary');
  const heading = el('span', 'go-detail-title', title);
  heading.prepend(quotaIcon('TableProperties'));
  summary.append(heading);
  const accessibleTitle = `${title} · ${provider.name}`;
  summary.setAttribute('aria-label', accessibleTitle);
  panel.append(summary);

  const official = goModelEntry(provider)?.officialTokens;
  const detail = official?.detail;
  if (!detail?.models?.length || !['ok', 'stale'].includes(official.status)) {
    const messages = {
      denied: '缺少官网用量读取权限。',
      empty: '官网暂无这条订阅的用量记录。',
      ok: '暂无可拆分的官网模型记录。',
      stale: '同步暂缓，暂无可拆分的官网模型记录。'
    };
    const message = state.goModels
      ? messages[official?.status] || '暂时无法读取官网模型明细。'
      : '正在读取官网用量…';
    panel.append(el('p', 'note go-official-model-note', message));
    return panel;
  }

  heading.append(el('span', 'go-detail-count', `${detail.models.length} 个模型`));
  const syncStatus = official.status === 'stale' ? ' · 同步暂缓' : '';
  panel.append(el('p', 'note go-official-model-note', `UTC 记录 ${detail.from} 至 ${detail.through}${syncStatus}`));
  panel.append(el('p', 'note go-official-model-note', '输入、输出和缓存占各模型合计。模型合计占本表总量。'));
  if (detail.missingTokens > 0) {
    panel.append(el('p', 'note go-official-model-note',
      `另有 ${detail.missingTokens.toLocaleString('zh-CN')} Token 缺少模型明细，仍计入官网累计。`));
  }

  const scroll = el('div', 'go-official-model-scroll');
  scroll.tabIndex = 0;
  scroll.setAttribute('role', 'region');
  scroll.setAttribute('aria-label', accessibleTitle);
  const table = el('table', 'go-official-model-table');
  const head = el('thead');
  const headers = el('tr');
  const columns = ['模型', '未缓存输入', '输出', '缓存读写', '合计'];
  for (const label of columns) {
    const key = mixKeys[headers.childElementCount - 1];
    const cell = el('th', key ? 'mix-key mix-' + key : '', label);
    cell.scope = 'col';
    headers.append(cell);
  }
  head.append(headers);

  function createDetailRow(name, { input, output, cache, total }) {
    const row = el('tr');
    const model = el('th', 'go-model-name', name);
    model.scope = 'row';
    model.append(tokenMixBar({ input, output, cache, total }));
    row.append(model);
    const counts = [input, output, cache, total];
    for (const [index, count] of counts.entries()) {
      const denominator = index === counts.length - 1 ? detail.totalTokens : total;
      const percent = detailPercent(count, denominator);
      const cell = el('td');
      const label = el('span', 'go-detail-label', columns[index + 1]);
      if (mixKeys[index]) label.classList.add('mix-key', 'mix-' + mixKeys[index]);
      label.setAttribute('aria-hidden', 'true');
      cell.append(label, el('span', 'go-detail-value', count.toLocaleString('zh-CN')),
        el('span', 'go-official-model-percent', percent));
      row.append(cell);
    }
    return row;
  }

  const body = el('tbody');
  const totals = { input: 0, output: 0, cache: 0, total: detail.totalTokens };
  for (const model of detail.models) {
    body.append(createDetailRow(model.model, model));
    totals.input += model.input;
    totals.output += model.output;
    totals.cache += model.cache;
  }
  if (totals.total > 0) {
    const mix = tokenMixSummary(totals);
    summary.append(mix);
    summary.setAttribute('aria-label', accessibleTitle + ' · ' + mix.title + ' · ' +
      [...mix.querySelectorAll('.mix-key')].map(part => part.textContent).join('，'));
  }
  const foot = el('tfoot');
  foot.append(createDetailRow('明细合计', totals));
  table.append(head, body, foot);
  scroll.append(table);
  panel.append(scroll);
  return panel;
}

function createGoModelCard(provider) {
  const report = state.goModels;
  const entry = goModelEntry(provider);
  let status = '';
  if (!report) status = '正在读取本机模型用量…';
  else if (entry?.status === 'ambiguous') status = '多个订阅共用同一路由，日志无法区分用量。';
  else if (report.status === 'unsupported') status = '当前 Node.js 无法读取压缩的模型日志。';
  else if (report.status === 'unavailable') status = '暂时无法读取本机模型日志。';
  else if (!entry?.totalTokens) status = report.partial ? '当前可读日志中没有此订阅的用量。' : '此订阅暂无本机用量记录。';
  else if (!entry.models.length) status = '本机有用量记录，暂未识别出模型。';

  const card = el('article', 'card go-model-card go-model-share');
  card.dataset.subscription = provider.subscription;
  card.setAttribute('aria-label', `${provider.name}的模型用量排行`);
  const cycleEnd = activeGoCycleEnd(provider);
  const official = entry?.officialEstimate;
  const saved = savedGoEstimate(provider);
  const syncHint = goEstimateSyncHint(official, cycleEnd);
  const monthlyUsed = provider.windows?.find((item) => item.key === 'monthly')?.usedPercent;
  if (cycleEnd && Number.isFinite(monthlyUsed) && monthlyUsed >= 0 && monthlyUsed <= 100) {
    const plan = saved?.plan || 'go';
    const automatic = official?.cycleEnd === cycleEnd && (official.status === 'ok' || official.status === 'stale')
      ? official.estimates?.[plan]
      : null;
    if (automatic && official.status === 'ok') return renderGoQuotaEstimate(card, provider, official, automatic, monthlyUsed, true);
    const estimate = buildGoQuotaEstimate(saved, cycleEnd);
    if (estimate && (!automatic || saved.through > official.through)) {
      const fallbackHint = syncHint || (automatic ? '官网同步暂缓。' : '');
      return renderGoQuotaEstimate(card, provider, saved, estimate, monthlyUsed, false, fallbackHint);
    }
    if (automatic) return renderGoQuotaEstimate(card, provider, official, automatic, monthlyUsed, true);
  }

  const shareHeading = el('div', 'go-model-section-head');
  const headingTitle = el('div', 'go-model-heading-title');
  headingTitle.append(el('h4', 'go-model-heading', '模型用量排行'));
  // 沿用智谱额度小卡的动态模型数，计数覆盖已识别模型，列表保留前三。
  if (!status) headingTitle.append(el('span', 'tag go-model-count', `${entry.models.length} 个模型`));
  shareHeading.append(headingTitle, el('span', 'go-model-scope', '本机日志占比'));
  const allowanceNote = el('p', 'go-model-hint go-model-allowance-note', syncHint || '月额度暂无模型明细');
  card.append(shareHeading, allowanceNote);
  if (!report || provider.status === 'unsubscribed') allowanceNote.hidden = true;
  if (cycleEnd) card.append(goEstimateImportButton(provider, '导入官网用量 CSV'));
  if (status) {
    card.append(el('p', 'go-model-hint', status));
    return card;
  }

  const shares = el('ol', 'go-model-shares');
  shares.setAttribute('aria-label', '按本机可读日志的 Token 排列，最多三个模型');
  for (const { name, tokens, requests } of entry.models.slice(0, 3)) {
    const ratio = tokens / entry.totalTokens * 100;
    const requestCount = Number.isSafeInteger(requests) && requests > 0 ? ` · ${requests.toLocaleString('zh-CN')} 次请求` : '';
    const amount = el('div', 'go-model-tokens', fmtTokens(tokens) + ' Token' + requestCount);
    amount.title = tokens.toLocaleString('zh-CN') + ' tokens';
    shares.append(createGoModelRow(name, ratio, '本订阅可读日志 Token', amount));
  }
  card.insertBefore(shares, allowanceNote);
  const included = [
    entry.clawTokens > 0 ? 'Claw' : '',
    entry.byomTokens > 0 ? '反重力 BYOM' : ''
  ].filter(Boolean);
  const caption = `日志合计 ${fmtTokens(entry.totalTokens)} Token` +
    (included.length ? `（含 ${included.join('、')}）` : '') +
    (report.partial ? ' · 部分日志未能读取' : '');
  const source = el('p', 'go-model-hint go-log-note', caption);
  const detailParts = [
    entry.clawTokens > 0 ? `其中 Claw ${Number(entry.clawTokens).toLocaleString('zh-CN')} Token` : '',
    entry.byomTokens > 0 ? `其中反重力 BYOM ${Number(entry.byomTokens).toLocaleString('zh-CN')} Token` : ''
  ].filter(Boolean);
  source.title = `以本订阅可读日志中的全部 ${entry.totalTokens.toLocaleString('zh-CN')} Token 为分母，含未识别模型。` +
    (detailParts.length ? `${detailParts.join('，')}。` : '') +
    '日志与本机会话的覆盖范围可能不同。';
  card.insertBefore(source, allowanceNote);
  return card;
}

function createGoModelRow(name, ratio, scope, detail) {
  const row = el('li', 'go-model-row');
  const head = el('div', 'go-model-row-head');
  const percent = fmtShare(ratio);
  const share = el('span', 'go-model-percent', percent);
  share.title = `占${scope}的 ${percent}`;
  head.append(el('span', 'go-model-name', name), share);
  const track = el('div', 'go-model-bar');
  track.setAttribute('aria-hidden', 'true');
  const fill = el('span', '');
  fill.style.width = ratio + '%';
  track.append(fill);
  row.append(head);
  if (detail) row.append(detail);
  row.append(track);
  return row;
}

function goEstimateImportButton(provider, label) {
  const button = el('button', 'go-estimate-import', label);
  button.type = 'button';
  button.prepend(quotaIcon('Upload'));
  button.addEventListener('click', () => openGoEstimateDialog(provider));
  return button;
}

function renderGoQuotaEstimate(card, provider, source, estimate, monthlyUsed, automatic, syncHint) {
  card.dataset.estimate = 'true';
  card.dataset.estimateSource = automatic ? 'official' : 'csv';
  const head = el('div', 'go-model-section-head');
  const heading = el('div', 'go-model-heading-title');
  heading.append(el('h4', 'go-model-heading', '模型用量排行'),
    el('span', 'tag go-model-count', `${estimate.modelCount} 个模型`));
  head.append(heading, el('span', 'go-model-scope', '本期月额度占比 · 估算'));
  const shares = el('ol', 'go-model-shares');
  shares.setAttribute('aria-label', '按本期估算扣减降序排列，最多三个模型');
  for (const item of estimate.models) {
    const percentOfMonthlyLimit = monthlyUsed * item.sharePercent / 100;
    shares.append(createGoModelRow(item.model, percentOfMonthlyLimit, '本期月总额度'));
  }
  const weightDay = new Date(source.catalogDate).toLocaleDateString('zh-CN');
  const note = el('p', 'go-model-hint go-model-allowance-note', `按月已用 ${monthlyUsed}% 分摊 · UTC ${source.from} 起`);
  note.title = `用官网用量费用和 ${weightDay} 的模型权重分摊当前月已用额度。按完整 UTC 日起算，权重变化或额外用量会影响估算。`;
  card.append(head, shares, note);
  if (automatic) {
    const syncLabel = source.status === 'stale' ? '同步暂缓 · 上次官网明细' : '官网自动更新';
    const syncNote = el('p', 'go-model-hint', `${syncLabel} · 最新用量日 ${source.through} UTC`);
    syncNote.title = `最近成功同步于 ${new Date(source.fetchedAt).toLocaleString('zh-CN')}`;
    card.append(syncNote);
  } else if (syncHint) {
    card.append(el('p', 'go-model-hint', `${syncHint} 使用已导入的 CSV。`));
  }
  card.append(goEstimateImportButton(provider, automatic ? '手动导入 CSV' : '更新官网用量 CSV'));
  return card;
}

function createCard(provider) {
  const card = el('article', `card kind-${provider.kind} ${provider.status === 'ok' ? '' : 'muted-card'}`.trim());
  if (provider.id) card.dataset.providerId = provider.id;
  card.tabIndex = -1;
  const head = el('div', 'card-head');
  const title = el('div', 'card-title');
  const nameRow = el('div', 'card-name');
  if (['codex', 'deepseek', 'deepseek-platform'].includes(provider.kind)) {
    nameRow.append(providerMark(provider.kind));
  }
  if (provider.kind === 'relay') {
    const relayLabel =
      {
        'newapi-account': 'New API 账户',
        'newapi-token': 'New API 令牌',
        sub2api: 'Sub2API',
        generic: '自定义 HTTP'
      }[provider.relayType] || '中转站';
    nameRow.append(el('span', 'badge relay', relayLabel));
  } else if (provider.kind === 'deepseek') {
    nameRow.append(el('span', 'badge deepseek', 'DeepSeek'));
  } else if (provider.kind === 'deepseek-platform') {
    nameRow.append(el('span', 'badge deepseek', '官方'));
  }
  const cardNameSpan = el('span', '', '');
  setDisplayText(cardNameSpan, provider.kind === 'codex' ? disambiguateProviderName(provider) : provider.name, DISPLAY_NAME_LIMIT);
  nameRow.append(cardNameSpan);
  const planBadgeEl = provider.kind === 'codex' ? planBadge(provider) : null;
  if (planBadgeEl) nameRow.append(planBadgeEl);
  title.append(nameRow);
  if (provider.plan && !planBadgeEl) title.append(el('div', 'card-plan', provider.plan));

  const actions = el('div', 'card-actions');
  actions.append(statusChip(provider.status));
  if (provider.kind === 'codex' && isManagedCodexProvider(provider)) {
    const refreshInfo = provider.refresh || null;
    const refreshFailed = Boolean((refreshInfo && refreshInfo.lastError) || provider.refreshError);
    const refreshTag = refreshFailed ? '续期失败' : provider.autoRefresh === false ? '自动续期已关' : '自动续期';
    const tagNode = el('span', 'tag ' + (refreshFailed ? 'bad' : 'managed'), refreshTag);
    if (refreshFailed) {
      tagNode.title = '自动续期失败：' + ((refreshInfo && refreshInfo.lastError) || provider.refreshError);
    } else if (refreshInfo && refreshInfo.refreshedAt) {
      tagNode.title = '上次自动续期：' + fmtClock(refreshInfo.refreshedAt);
    } else if (refreshInfo && refreshInfo.attempted) {
      tagNode.title = '本轮尝试过续期（未写入新令牌）';
    } else {
      tagNode.title = '到期前会自动续期；本轮未到续期时间';
    }
    actions.append(tagNode);
  }
  if (provider.kind === 'relay') {
    actions.append(
      cardAction('令牌', async () => {
        const token = window.prompt(`粘贴「${provider.name}」的令牌（只保存在本机）`);
        if (!token || !token.trim()) return;
        try {
          await api(`/api/relays/${encodeURIComponent(provider.id)}/token`, {
            method: 'PUT',
            body: { token: token.trim() }
          });
          await load(true);
        } catch (err) {
          showBanner(`保存令牌失败：${err.message}`);
        }
      }),
      cardAction('删除', async () => {
        if (!window.confirm(`删除站点「${provider.name}」？`)) return;
        try {
          await api(`/api/relays/${encodeURIComponent(provider.id)}`, { method: 'DELETE' });
          await load(true);
        } catch (err) {
          showBanner(`删除失败：${err.message}`);
        }
      }, 'icon-btn danger')
    );
  }
  if (provider.historyOnly) {
    actions.append(
      cardAction('删除', async () => {
        if (!window.confirm(`删除「${provider.name}」的历史快照？`)) return;
        try {
          await api(`/api/codex/history/${encodeURIComponent(provider.historyKey)}`, { method: 'DELETE' });
          await load(true);
        } catch (err) {
          showBanner(`删除失败：${err.message}`);
        }
      }, 'icon-btn danger')
    );
  }
  head.append(title, actions);
  card.append(head);

  if (provider.status === 'error' || provider.status === 'unconfigured') {
    const text = el(
      'div',
      provider.status === 'error' ? 'error-text' : 'unconfigured-text',
      provider.error || '未配置'
    );
    card.append(text);
    if (provider.status === 'unconfigured' && provider.kind === 'opencode-go') {
      card.append(
        cardAction('填写 Go Key', () => navigateDashboard('go-panel'), 'btn')
      );
    }
  }

  if (provider.kind === 'deepseek-platform') {
    card.append(platformMetrics(provider));
    if (provider.status !== 'ok') {
      card.append(cardAction('设置登录态', () => {
        navigateDashboard('deepseek-platform-panel');
        const id = provider.accountId === 'secondary' ? 'secondary' : 'primary';
        document.querySelector('form[data-ds-account="' + id + '"] input')?.focus();
      }, 'btn'));
    }
  } else {
    const windowsEl = renderCardWindows(provider);
    if (windowsEl) card.append(windowsEl);
  }
  if (provider.kind === 'opencode-go' && provider.subscription) {
    card.dataset.providerKind = provider.kind;
    card.dataset.subscription = provider.subscription;
    const channels = state.usage?.channels || [];
    const opencodeChannel = channels.find((channel) => channel.id === 'opencode');
    const otherChannel = channels.find((channel) => channel.id === 'opencode-other');
    const current = goLocalUsage(provider);
    const totals = el('div', 'go-token-totals');
    if (current?.tokens?.total != null) {
      const channelTotal = recordedGoTokens(opencodeChannel, otherChannel);
      const share = channelTotal ? (Number(current.tokens.total || 0) / channelTotal) * 100 : 0;
      const extras = [current.claw?.requests ? 'Claw' : '', current.byom?.requests ? 'BYOM' : ''].filter(Boolean);
      const info = `${current.sessions || 0} 个会话${extras.length ? ' + ' + extras.join(' + ') : ''} · 占本机 Go ${fmtShare(share)}`;
      totals.append(goTokenRow('本机累计 Token', current.tokens.total,
        state.usageFailed ? info + ' · 上次数据' : info));
    } else {
      const hint = current?.status === 'ambiguous' ? '多个订阅共用来源，无法区分' :
        state.usageFailed ? '本机用量读取失败' : state.usage ? '暂无本机会话记录' : '正在读取…';
      totals.append(goTokenRow('本机累计 Token', null, hint));
    }
    totals.append(goOfficialTokensNote(provider));
    card.append(totals);
    if (opencodeChannel?.claw && current?.tokens) {
      card.append(goClawBreakdown(current, opencodeChannel.claw));
    }
    if (current?.byom?.requests && current?.tokens) {
      card.append(goByomBreakdown(current));
    }
    if (current?.tokens && current.legacyTokens) {
      card.append(el('p', 'go-token-info',
        `本机累计含 ${current.legacyTokens.toLocaleString('zh-CN')} 个旧会话 Token，仅有汇总，无法逐笔核对。`));
    }
  }

  if (provider.kind !== 'deepseek-platform' && provider.notes && provider.notes.length) {
    for (const note of provider.notes) {
      const placeholder = provider.kind === 'opencode-go' &&
        /^(.+)窗口当前为 0%，上游返回的重置时间是占位值，已忽略$/.exec(note);
      if (placeholder) {
        const empty = [...card.querySelectorAll('.go-reset-empty')];
        const matched = placeholder[1].split(' / ').map(label => empty.find(item => item.dataset.windowLabel === label));
        if (matched.every(Boolean)) {
          for (const item of matched) item.title = note;
          continue;
        }
      }
      const line = el('div', 'note', placeholder ? `${placeholder[1]}暂未提供有效重置时间` : note);
      if (placeholder) line.title = note;
      card.append(line);
    }
  }

  const refreshError = provider.refreshError || (provider.refresh && provider.refresh.lastError) || null;
  if (provider.kind === 'codex' && refreshError) {
    card.append(el('div', 'note', '自动续期失败：' + refreshError + '（可能需要在「Codex 账户」里重新登录这个号）'));
  }
  if (provider.status === 'stale' && provider.error) {
    card.append(el('div', 'note', provider.error));
  }

  if (provider.credits) {
    const label = provider.credits.unlimited
      ? '额度：无限'
      : `额度：${provider.credits.balance === null || provider.credits.balance === undefined ? '—' : provider.credits.balance}`;
    card.append(el('div', 'note', `${label}（credits，不含套餐内用量）`));
  }

  const foot = el('div', 'card-foot');
  const time = el('span', 'muted');
  if (provider.fetchedAt) {
    time.textContent = `更新于 ${fmtAgo(provider.fetchedAt)}`;
    time.dataset.ago = provider.fetchedAt;
  } else if (provider.status === 'unsubscribed') {
    time.textContent = `${provider.confirmedInactiveMonth} · 订阅状态由你确认`;
  } else {
    time.textContent = provider.status === 'unconfigured' ? '尚未配置' : '尚未成功查询';
  }
  foot.append(time);
  if (provider.stale) foot.append(el('span', 'stale-tag', '显示的是上次成功数据'));
  card.append(foot);
  return card;
}

function shortGoName(name) {
  return String(name || '').replace(/^opencode\s+go\s*[（(](.+)[）)]$/i, '$1').trim().replace(/^github$/i, 'GitHub');
}

const goSessionKey = 'qb-go-deck';
const agSessionKey = 'qb-ag-account';
const gwSessionKey = 'qb-gw-account';
try {
  state.goSelection = sessionStorage.getItem(goSessionKey);
  state.agSelection = sessionStorage.getItem(agSessionKey);
  state.gwSelection = sessionStorage.getItem(gwSessionKey);
} catch { /* 禁用存储时保留当前页选择 */ }

function goTabHint(provider) {
  const status = provider.stale && provider.status === 'ok' ? 'stale' : provider.status;
  if (status !== 'ok') return statusChip(status).textContent;
  const raw = provider.windows?.find(win => windowKindOf(win) === 'monthly')?.usedPercent;
  const used = raw === '' ? null : clampQuotaPercent(raw);
  return used === null ? '正常' : `本月剩余 ${fmtQuotaPercent(100 - used)}`;
}

function syncGoGlance() {
  for (const row of document.querySelectorAll('#go-glance .go-glance-row')) {
    if (row.dataset.subscription === state.goSelection) row.setAttribute('aria-current', 'true');
    else row.removeAttribute('aria-current');
  }
}

// 同一时刻只有一张卡可交互。切换只改变可见性，不重复请求官网，也不重建明细。
function selectGoAccount(deck, id, activation = 'restore') {
  if (!deck) return;
  const tabs = [...deck.querySelectorAll('.go-account-tab')];
  const tab = tabs.find(button => button.dataset.subscription === id);
  if (!tab) return;
  const changed = state.goSelection !== id;
  state.goSelection = id;
  if (changed) {
    try { sessionStorage.setItem(goSessionKey, id); } catch { /* 页内切换仍然可用 */ }
  }
  for (const item of tabs) {
    item.setAttribute('aria-selected', String(item === tab));
    item.tabIndex = item === tab ? 0 : -1;
  }
  for (const panel of deck.querySelectorAll('.go-quota-pair')) {
    panel.hidden = panel.dataset.subscription !== id;
    if (!panel.hidden && changed && activation !== 'restore' && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
      panel.animate?.([{ opacity: .75, transform: 'translateY(4px)' }, { opacity: 1, transform: 'none' }],
        { duration: 155, easing: 'ease-out' });
    }
  }
  deck.querySelector('.go-deck-position').textContent =
    `${String(tabs.indexOf(tab) + 1).padStart(2, '0')} / ${String(tabs.length).padStart(2, '0')}`;
  syncGoGlance();
  if (activation === 'tab') tab.focus({ preventScroll: true });
}

function createGoDeck(providers, opened) {
  const deck = el('section', 'go-deck');
  deck.setAttribute('aria-labelledby', 'go-deck-title');
  deck.dataset.depth = Math.min(providers.length, 3);
  const head = el('header', 'go-deck-head');
  const title = el('h2', 'go-deck-title');
  title.id = 'go-deck-title';
  const product = el('span', '', 'OpenCode ');
  product.append(el('span', 'go-tier', 'Go'));
  title.append(openCodeMark(), product);
  const healthy = providers.filter(p => p.status === 'ok' && !p.stale).length;
  const rail = el('div', 'go-deck-tabs');
  rail.setAttribute('role', 'tablist');
  rail.setAttribute('aria-label', '切换 OpenCode Go 账号');
  const pager = el('div', 'go-deck-pager');
  pager.hidden = providers.length < 2;
  const position = el('span', 'go-deck-position');
  position.setAttribute('aria-hidden', 'true');
  function step(delta, activation = 'tab') {
    const i = providers.findIndex(p => p.subscription === state.goSelection);
    selectGoAccount(deck, providers[(i + delta + providers.length) % providers.length].subscription, activation);
  }
  function arrow(direction, label, icon) {
    const button = el('button', 'go-deck-arrow');
    button.type = 'button';
    button.title = label;
    button.setAttribute('aria-label', label);
    button.append(quotaIcon(icon));
    button.addEventListener('click', () => step(direction, 'arrow'));
    return button;
  }
  pager.append(arrow(-1, '上一个订阅', 'ChevronLeft'), position, arrow(1, '下一个订阅', 'ChevronRight'));
  head.append(title, el('span', 'go-deck-pattern'),
    el('span', 'go-deck-count', `${providers.length} 个账号 · ${healthy} 个正常`), pager);
  deck.append(head, rail);

  for (const [index, provider] of providers.entries()) {
    const id = provider.subscription;
    const account = goAccount(provider);
    const tab = el('button', 'go-account-tab');
    tab.type = 'button';
    tab.id = 'go-tab-' + index;
    tab.dataset.subscription = id;
    tab.dataset.account = account.kind;
    tab.setAttribute('role', 'tab');
    tab.setAttribute('aria-controls', 'go-view-' + index);
    const hint = goTabHint(provider);
    tab.title = `${provider.name || id} · ${hint}`;
    tab.append(goAccountMark(account.kind), el('span', 'go-tab-name', account.label),
      el('span', 'go-tab-hint', hint));
    const count = goLocalUsage(provider)?.tokens?.total;
    if (count != null) {
      tab.append(el('span', 'go-tab-tokens', fmtTokens(count) + ' Token'));
      tab.title += ' · 本机累计 ' + count.toLocaleString('zh-CN') + ' Token';
    }
    tab.addEventListener('click', () => selectGoAccount(deck, id, 'tab'));
    rail.append(tab);

    const pair = el('div', 'go-quota-pair');
    pair.id = 'go-view-' + index;
    pair.tabIndex = 0;
    pair.dataset.subscription = id;
    pair.dataset.status = provider.status;
    pair.dataset.account = account.kind;
    pair.setAttribute('role', 'tabpanel');
    pair.setAttribute('aria-labelledby', tab.id);
    const card = createCard(provider);
    pair.append(createGoIdentity(account, card), card, createGoModelCard(provider),
      createGoOfficialModelDetails(provider, opened.has(id)));
    deck.append(pair);
  }
  const go = state.usage?.channels?.find(channel => channel.id === 'opencode');
  const summary = go?.claw;
  for (const pair of deck.querySelectorAll('.go-quota-pair')) {
    const hasSubByom = Boolean(go?.byom?.subscriptionId === pair.dataset.subscription && go.byom?.requests > 0);
    if (!summary && !hasSubByom) continue;
    const notes = [
      summary && hasSubByom ? '本机累计已含 Claw 与反重力 BYOM，官网累计单列'
        : hasSubByom ? '本机累计已含反重力 BYOM，官网累计单列'
          : '本机累计已含 Claw，官网累计单列'
    ];
    if (summary) {
      if (go.attribution !== 'message') notes.push('逐条日志暂不可用，沿用会话汇总');
      else if (go.partial) notes.push('部分本机日志未能完整读取');
      if (summary.unconfirmed) notes.push(`Claw 共 ${summary.unconfirmed} 笔待核对，未计入`);
      if (summary.excluded) notes.push(`${summary.excluded} 笔未能核实，未计入`);
      if (summary.partial) notes.push('部分来源读取失败');
    }
    pair.append(el('p', 'go-claw-note', notes.join(' · ')));
  }
  rail.addEventListener('keydown', event => {
    if (event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return;
    if (event.key === 'ArrowRight') step(1);
    else if (event.key === 'ArrowLeft') step(-1);
    else if (event.key === 'Home') selectGoAccount(deck, providers[0].subscription, 'tab');
    else if (event.key === 'End') selectGoAccount(deck, providers.at(-1).subscription, 'tab');
    else return;
    event.preventDefault();
  });
  return deck;
}

function glanceMeter(remaining, poolClass = '', usedForTone = null) {
  const wrap = el('span', 'glance-meter');
  wrap.setAttribute('aria-hidden', 'true');
  const rem = clampQuotaPercent(remaining);
  const used = usedForTone !== null ? clampQuotaPercent(usedForTone) : (rem === null ? null : 100 - rem);
  const fill = el('i', [poolClass, levelClass(used)].filter(Boolean).join(' '));
  fill.style.width = `${rem === null ? 0 : rem}%`;
  wrap.append(fill);
  return wrap;
}

function renderGoGlance(providers, failed = false) {
  const section = document.querySelector('#go-glance');
  const rows = document.querySelector('#go-glance-rows');
  const subs = providers.filter((item) => item.kind === 'opencode-go' && item.subscription);
  const focused = rows.contains(document.activeElement) ? document.activeElement.dataset.subscription : null;
  const windows = [['session', '5 小时'], ['weekly', '每周'], ['monthly', '每月']];
  section.hidden = !subs.length;
  rows.replaceChildren(...subs.map((provider) => {
    const row = el('button', 'go-glance-grid go-glance-row');
    row.type = 'button';
    row.dataset.subscription = provider.subscription;
    const name = provider.name || provider.subscription;
    const account = goAccount(provider);
    const caption = el('span', 'go-glance-name');
    caption.append(goAccountMark(account.kind), el('span', '', account.label));
    row.append(caption);
    const label = [name];
    let status = provider.status;
    if (status === 'ok' && provider.stale) status = 'stale';
    if (failed && status === 'ok') status = 'error';
    if (status === 'ok') {
      let lowestRem = null;
      let highestUsed = null;
      for (const [kind, title] of windows) {
        const item = provider.windows?.find((win) => windowKindOf(win) === kind);
        const used = item?.usedPercent === '' ? null : clampQuotaPercent(item?.usedPercent);
        const rem = used === null ? null : Math.max(0, 100 - used);
        if (rem !== null && (lowestRem === null || rem < lowestRem)) lowestRem = rem;
        if (used !== null && (highestUsed === null || used > highestUsed)) highestUsed = used;
        const remaining = rem === null ? '—' : fmtQuotaPercent(rem);
        row.append(el('span', levelClass(used), remaining));
        label.push(`${title}${used === null ? '暂无数据' : '剩余 ' + remaining}`);
      }
      row.append(glanceMeter(lowestRem, 'pool-go', highestUsed));
    } else {
      const chip = statusChip(status);
      row.append(chip);
      label.push(chip.textContent);
    }
    row.title = label.join(' · ');
    row.setAttribute('aria-label', `查看 ${row.title}`);
    row.addEventListener('click', () => {
      navigateDashboard('quota');
      const deck = cardsEl.querySelector('.go-deck');
      selectGoAccount(deck, provider.subscription, 'tab');
      deck?.scrollIntoView({ block: 'start' });
    });
    return row;
  }));
  syncGoGlance();
  if (focused) [...rows.children].find((row) => row.dataset.subscription === focused)?.focus({ preventScroll: true });
}

function focusQuotaCardByProviderId(id) {
  if (!id) return;
  const target = [...cardsEl.querySelectorAll('.card[data-provider-id]')]
    .find((node) => node.dataset.providerId === id);
  target?.focus({ preventScroll: true });
  target?.scrollIntoView({ block: 'center' });
}

function renderCodexGlance(providers, failed = false) {
  const section = document.querySelector('#codex-glance');
  const rows = document.querySelector('#codex-glance-rows');
  const labels = document.querySelector('#codex-glance-labels');
  const countBadge = document.querySelector('#codex-glance-count');
  if (!section || !rows || !labels) return;
  const list = providers.filter((item) => item.kind === 'codex');
  section.hidden = !list.length;
  if (!list.length) return rows.replaceChildren();
  if (countBadge) {
    countBadge.hidden = list.length <= 1;
    countBadge.textContent = `${list.length} 个账号`;
  }
  const focused = rows.contains(document.activeElement) ? document.activeElement.dataset.providerId : null;
  const getWin = (p, kind) => p.windows?.find((win) => windowKindOf(win) === kind);
  const okList = list.filter((p) => !failed && !p.stale && p.status === 'ok');
  const any5h = okList.some((p) => getWin(p, 'session'));
  const anyWeekly = okList.some((p) => getWin(p, 'weekly'));
  const anyMonthly = okList.some((p) => getWin(p, 'monthly'));
  const monthlyOnly = !any5h && !anyWeekly && anyMonthly;
  labels.classList.toggle('cols-2', monthlyOnly);
  labels.replaceChildren(
    el('span', '', '账号'),
    ...(monthlyOnly ? [el('span', '', '每月')] : [el('span', '', '5 小时'), el('span', '', '每周')])
  );
  rows.replaceChildren(...list.map((provider) => {
    const row = el('button', `go-glance-grid go-glance-row${monthlyOnly ? ' cols-2' : ''}`);
    row.type = 'button';
    row.dataset.providerId = provider.id || '';
    let status = provider.status;
    if (status === 'ok' && provider.stale) status = 'stale';
    if (failed && status === 'ok') status = 'error';
    const rawName = disambiguateProviderName(provider) || provider.name || 'Codex';
    const shortName = rawName.replace(/^Codex\s*[·\-]\s*/i, '').trim() || rawName;
    const caption = el('span', 'go-glance-name');
    caption.append(el('span', `glance-status-dot ${status}`), el('span', '', shortName));
    row.append(caption);
    const info = [rawName];
    if (status === 'ok') {
      const targetWindows = monthlyOnly
        ? [['monthly', '每月']]
        : [['session', '5 小时'], ['weekly', '每周']];
      let lowestRem = null;
      let highestUsed = null;
      for (const [kind, title] of targetWindows) {
        const win = getWin(provider, kind);
        const used = win?.usedPercent === '' ? null : clampQuotaPercent(win?.usedPercent);
        const rem = used === null ? null : Math.max(0, 100 - used);
        if (rem !== null && (lowestRem === null || rem < lowestRem)) lowestRem = rem;
        if (used !== null && (highestUsed === null || used > highestUsed)) highestUsed = used;
        const text = rem === null ? '—' : fmtQuotaPercent(rem);
        row.append(el('span', levelClass(used), text));
        info.push(`${title}${rem === null ? '暂无数据' : '剩余 ' + text}`);
      }
      row.append(glanceMeter(lowestRem, 'pool-codex', highestUsed));
    } else {
      const chip = statusChip(status);
      row.append(chip);
      info.push(chip.textContent);
    }
    row.title = info.join(' · ');
    row.setAttribute('aria-label', `查看 ${row.title}`);
    row.addEventListener('click', () => {
      navigateDashboard('quota');
      focusQuotaCardByProviderId(provider.id);
    });
    return row;
  }));
  if (focused) [...rows.children].find((row) => row.dataset.providerId === focused)?.focus({ preventScroll: true });
}

function renderOtherGlance(providers, failed = false) {
  const section = document.querySelector('#other-glance');
  const rows = document.querySelector('#other-glance-rows');
  if (!section || !rows) return;
  const list = providers.filter((item) => ['deepseek', 'deepseek-platform', 'relay'].includes(item.kind));
  section.hidden = !list.length;
  if (!list.length) return rows.replaceChildren();
  const focused = rows.contains(document.activeElement) ? document.activeElement.dataset.providerId : null;
  rows.replaceChildren(...list.map((provider) => {
    const row = el('button', 'go-glance-grid go-glance-row');
    row.type = 'button';
    row.dataset.providerId = provider.id || '';
    let status = provider.status;
    if (status === 'ok' && provider.stale) status = 'stale';
    if (failed && status === 'ok') status = 'error';
    const caption = el('span', 'go-glance-name');
    const shortName = provider.kind === 'deepseek-platform' ? (provider.accountName || provider.name || 'DeepSeek 平台')
      : provider.kind === 'deepseek' ? 'DeepSeek API'
        : (provider.name || '中转站');
    caption.append(el('span', `glance-status-dot ${status}`), el('span', '', shortName));
    row.append(caption);
    const info = [provider.name || shortName];
    const win = (provider.windows || [])[0] || null;
    if (status === 'ok' && win && win.remaining !== null && win.remaining !== undefined) {
      const money = fmtMoney(win.remaining, win.unit);
      row.append(el('span', 'glance-balance', money));
      info.push(`余额 ${money}`);
    } else if (status === 'ok' && provider.balance !== null && provider.balance !== undefined) {
      const money = fmtMoney(provider.balance, provider.currency || 'CNY');
      row.append(el('span', 'glance-balance', money));
      info.push(`余额 ${money}`);
    } else {
      const chip = statusChip(status === 'ok' ? 'stale' : status);
      row.append(chip);
      info.push(chip.textContent);
    }
    row.title = info.join(' · ');
    row.setAttribute('aria-label', `查看 ${row.title}`);
    row.addEventListener('click', () => {
      navigateDashboard('quota');
      focusQuotaCardByProviderId(provider.id);
    });
    return row;
  }));
  if (focused) [...rows.children].find((row) => row.dataset.providerId === focused)?.focus({ preventScroll: true });
}

// 模型明细异步到达或订阅重新排序时，保持视口上沿的卡片（或明细表）原位。
function visibleGoAnchor() {
  if (!window.scrollY || !cardsEl.clientWidth) return null;
  const header = document.querySelector('.topbar');
  const top = window.matchMedia('(max-width: 960px)').matches ? header.getBoundingClientRect().bottom : 0;
  for (const pair of cardsEl.querySelectorAll('.go-quota-pair:not([hidden])')) {
    const rect = pair.getBoundingClientRect();
    if (rect.bottom <= top + 12 || rect.top > top + 42) continue;
    const details = pair.querySelector('.go-official-model-details[open]');
    const detailTop = details?.getBoundingClientRect().top;
    const inDetails = details && detailTop <= top + 42;
    return { id: pair.dataset.subscription, inDetails, y: inDetails ? detailTop : rect.top };
  }
  return null;
}

function render() {
  const anchor = visibleGoAnchor();
  const active = document.activeElement;
  const focusedPair = active?.closest('.go-quota-pair');
  const focusedTab = active?.matches('.go-account-tab');
  const focusedArrow = active?.matches('.go-deck-arrow') ? active.getAttribute('aria-label') : null;
  const openGoDetails = new Map(Array.from(cardsEl.querySelectorAll('.go-official-model-details[open]'),
    (panel) => [panel.dataset.subscription, panel.querySelector('.go-official-model-scroll')?.scrollLeft || 0]));
  const nextCards = document.createDocumentFragment();
  const providers = (state.data && state.data.providers) || [];
  const list = [...providers];
  const pendingIndex = list.findIndex(
    (provider) => provider.kind === 'codex' && provider.status === 'unconfigured' && /未登录/.test(provider.name || '')
  );
  const platformIndex = list.findIndex((provider) => provider.kind === 'deepseek-platform');
  if (pendingIndex > -1 && platformIndex > -1 && pendingIndex !== platformIndex) {
    [list[pendingIndex], list[platformIndex]] = [list[platformIndex], list[pendingIndex]];
  }
  if (!providers.length) {
    cardsEl.replaceChildren(el('div', 'skeleton', '还没有任何额度源，先在下方添加中转站，或在 DSH/Codex 里登录。'));
    return;
  }
  const paired = provider => provider.kind === 'opencode-go' && provider.subscription;
  const subscriptions = list.filter(paired);
  const google = list.filter(p => p.kind === 'antigravity' || p.kind === 'gemini-web');
  const others = list.filter(p => !paired(p) && !google.includes(p));
  const deck = subscriptions.length ? createGoDeck(subscriptions, openGoDetails) : null;
  if (deck) {
    nextCards.append(deck);
    if (others.length) nextCards.append(quotaSection('其他账户', `${others.length} 个账户`, 'WalletCards'));
  }
  for (const provider of others) nextCards.append(createCard(provider));
  // 刷新累计或模型用量时，保留展开的算力池、套餐提示及当前键盘焦点。
  let googleFocus;
  if (google.length) {
    const group = googleQuotaGroup(google);
    const previous = new Map([...cardsEl.querySelectorAll('.google-quota [data-google-key]')]
      .map(control => [control.dataset.googleKey, control]));
    for (const control of group.querySelectorAll('[data-google-key]')) {
      const before = previous.get(control.dataset.googleKey);
      if (before?.open) control.open = true;
      if (before === active || (before?.matches('details') && before.contains(active))) {
        googleFocus = control.matches('details') ? control.querySelector('summary') : control;
      }
    }
    nextCards.append(group);
  }
  cardsEl.replaceChildren(nextCards);
  googleFocus?.focus({ preventScroll: true });
  if (deck) {
    const selected = subscriptions.find(p => p.subscription === state.goSelection)
      || subscriptions.find(p => p.status === 'ok' && !p.stale) || subscriptions[0];
    selectGoAccount(deck, selected.subscription);
    if (focusedTab || (focusedPair && focusedPair.dataset.subscription !== selected.subscription)) {
      deck.querySelector('[aria-selected="true"]').focus({ preventScroll: true });
    } else if (focusedArrow) {
      [...deck.querySelectorAll('.go-deck-arrow')].find(button => button.getAttribute('aria-label') === focusedArrow)
        ?.focus({ preventScroll: true });
    }
  }
  renderGoTrends();
  renderAccountsSummary();
  updateTimers();
  for (const pair of cardsEl.querySelectorAll('.go-quota-pair:not([hidden])')) {
    const id = pair.dataset.subscription;
    const offset = openGoDetails.get(id);
    if (offset) {
      const scroll = pair.querySelector('.go-official-model-scroll');
      if (scroll) scroll.scrollLeft = offset;
    }
    if (focusedPair?.dataset.subscription === id) {
      const selector = ['summary', '.go-official-model-scroll', '.go-estimate-import'].find((s) => active.matches(s));
      const target = selector && pair.querySelector(selector);
      (target || pair).focus({ preventScroll: true });
    }
    if (anchor?.id === id) {
      const target = anchor.inDetails ? pair.querySelector('.go-official-model-details') : pair;
      const delta = target.getBoundingClientRect().top - anchor.y;
      if (Math.abs(delta) > 1) window.scrollBy({ top: delta, behavior: 'instant' });
    }
  }
}

const WINDOW_VISIBLE_LIMIT = 6;

/** 窗口分组键：标准 kind 相同即合并；custom 按 key/秒数区分；balance 独立。 */
function windowGroupKey(window) {
  if (!window) return 'window';
  if (window.key === 'balance') return 'balance:' + (window.unit || '');
  const kind = windowKindOf(window);
  if (kind && kind !== 'custom') return 'kind:' + kind;
  return 'key:' + (window.key || (window.windowSeconds ? 'w' + window.windowSeconds : 'window'));
}

/** 同 kind 只保留第一项并计数，避免 100 个窗口/重复 weekly 把卡片撑爆。 */
function groupWindowsForDisplay(windows) {
  const groups = [];
  const index = new Map();
  for (const window of windows) {
    const key = windowGroupKey(window);
    if (index.has(key)) {
      groups[index.get(key)].count += 1;
      continue;
    }
    index.set(key, groups.length);
    groups.push({ key, window, kind: windowKindOf(window), count: 1 });
  }
  return groups;
}

function renderWindowGroup(group) {
  const row = renderWindow(group.window);
  if (group.count > 1) {
    const head = row.querySelector('.window-head');
    if (head) {
      const count = el('span', 'window-count', '×' + group.count);
      count.title = '接口返回 ' + group.count + ' 个同类型窗口，这里只显示第 1 个';
      head.append(count);
    }
  }
  return row;
}

function renderGoWindow(group) {
  const row = renderWindowGroup(group);
  if (!['session', 'weekly', 'monthly'].includes(row.dataset.kind) || group.window.unlimited) return row;
  const raw = group.window.usedPercent;
  const used = raw === '' ? null : clampQuotaPercent(raw);
  row.classList.add('go-meter');
  row.querySelector('.wlabel').append('已用');
  const meta = row.querySelector('.wmeta');
  const usage = meta.querySelector('.window-usage') || el('span', 'window-usage');
  usage.replaceChildren(el('strong', 'go-used', fmtQuotaPercent(used)),
    el('span', 'go-left', used === null ? '剩余 —' : '剩余 ' + fmtQuotaPercent(100 - used)));
  const timer = meta.querySelector('[data-reset]');
  if (timer) meta.replaceChildren(usage, timer);
  else {
    meta.replaceChildren(usage);
    const empty = el('span', 'go-reset-empty', '暂无重置时间');
    empty.dataset.windowLabel = windowDisplayLabel(group.window);
    row.append(empty);
  }
  return row;
}

const AG_FALLBACK_POOL_META = {
  gemini: {
    label: 'Gemini 共享池',
    models: ['Gemini Neon', 'Gemini Carbon', 'Gemini Helium', 'Gemini Hydrogen', 'Orchestrator']
  },
  'claude / gpt': {
    label: 'Claude / 第三方池',
    models: ['Claude Opus 5.5', 'Claude Sonnet 5.5']
  }
};

function deriveAntigravityPools(provider) {
  if (!provider || provider.status === 'unsubscribed') return [];
  if (Array.isArray(provider.pools) && provider.pools.length) {
    return provider.pools.filter((pool) => pool && typeof pool === 'object');
  }
  const windows = Array.isArray(provider.windows) ? provider.windows.filter(Boolean) : [];
  if (!windows.length) return [];

  const byPool = new Map();
  for (let i = 0; i < windows.length; i += 1) {
    const win = windows[i];
    const { used, remaining } = agPercentages(win);
    if (used === null) continue;
    const rawLabel = String(win.label || win.key || `模型池 ${i + 1}`).trim();
    const parts = rawLabel.split(/\s*·\s*/);
    const groupRaw = parts[0].trim() || `模型池 ${i + 1}`;
    const periodRaw = parts.slice(1).join(' · ').trim();
    const groupKey = groupRaw.toLowerCase();
    const fallbackMeta = AG_FALLBACK_POOL_META[groupKey] || null;
    const poolId = groupKey.replace(/[\s/_]+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '') || `pool-${i}`;

    let entry = byPool.get(poolId);
    if (!entry) {
      entry = {
        id: poolId,
        label: fallbackMeta ? fallbackMeta.label : groupRaw,
        models: fallbackMeta ? [...fallbackMeta.models] : [],
        modelsInferred: Boolean(fallbackMeta),
        fiveHour: null,
        weekly: null,
        extraWindows: [],
        lowestRemainingPercent: null,
        updatedAt: provider.fetchedAt || null
      };
      byPool.set(poolId, entry);
    }

    const bucket = {
      key: win.key || `${poolId}-${i}`,
      label: periodRaw || rawLabel,
      usedPercent: used,
      remainingPercent: remaining,
      resetAt: win.resetAt || null,
      windowSeconds: Number.isFinite(Number(win.windowSeconds)) ? Number(win.windowSeconds) : null
    };
    const isFiveHour = bucket.windowSeconds === 18000 || /5\s*小时|5h|session/i.test(periodRaw || String(win.key || ''));
    const isWeekly = bucket.windowSeconds === 604800 || /7\s*天|7d|week/i.test(periodRaw || String(win.key || ''));
    if (isFiveHour && !entry.fiveHour) entry.fiveHour = bucket;
    else if (isWeekly && !entry.weekly) entry.weekly = bucket;
    else entry.extraWindows.push(bucket);

    if (entry.lowestRemainingPercent === null || remaining < entry.lowestRemainingPercent) {
      entry.lowestRemainingPercent = remaining;
    }
  }
  return [...byPool.values()];
}

function agPoolHealth(lowestRemaining) {
  if (lowestRemaining === null || lowestRemaining === undefined) return { text: '未知', cls: '' };
  if (lowestRemaining <= 0) return { text: '已耗尽', cls: 'empty' };
  if (lowestRemaining < 20) return { text: '告急', cls: 'danger' };
  if (lowestRemaining < 50) return { text: '偏紧', cls: 'warn' };
  return { text: '充足', cls: 'ok' };
}

function agAccountList(provider) {
  if (!provider) return [];
  const raw = Array.isArray(provider.accounts) && provider.accounts.length ? provider.accounts : null;
  if (!raw) return [provider];
  return raw.map((acc, i) => ({
    ...provider,
    ...acc,
    id: acc.id || acc.email || `ag-${i}`,
    name: acc.name || (acc.email ? acc.email.split('@')[0] : `账号 ${i + 1}`),
    email: acc.email || provider.account || '',
    planName: agCanonicalPlan(acc, provider),
    pools: Array.isArray(acc.pools) && acc.pools.length ? acc.pools : (i === 0 || acc.active ? provider.pools : []),
    windows: Array.isArray(acc.windows) && acc.windows.length ? acc.windows : (i === 0 || acc.active ? provider.windows : []),
    status: acc.status || provider.status,
    source: acc.source || provider.source,
    fetchedAt: acc.fetchedAt || acc.updatedAt || provider.fetchedAt
  }));
}

function agCanonicalPlan(acc, provider) {
  const candidates = [acc?.planName, provider?.planName, acc?.plan, provider?.plan];
  for (const val of candidates) {
    const s = String(val || '').trim();
    if (!s || s === 'Antigravity' || s.includes('@')) continue;
    return s;
  }
  return 'Google AI Pro';
}

function selectedAgAccount(provider) {
  const list = agAccountList(provider);
  if (!list.length) return provider;
  return list.find((a) => a.id === state.agSelection || (a.email && a.email === state.agSelection))
    || list.find((a) => a.active)
    || list[0];
}

function selectAgAccount(id) {
  if (!id || state.agSelection === id) return;
  state.agSelection = id;
  try { sessionStorage.setItem(agSessionKey, id); } catch { /* 页内仍可切换 */ }
  renderAntigravityGlance(state.data?.providers || [], geminiLoadFailed);
  render();
}

function gwAccountList(provider) {
  if (!provider) return [];
  const raw = Array.isArray(provider.accounts) && provider.accounts.length ? provider.accounts : null;
  if (!raw) {
    return [{
      id: 'default',
      name: '主账号',
      authIndex: 0,
      isDefault: true,
      plan: provider.plan || 'pro',
      planMeta: provider.planMeta || null,
      official: provider.official ?? null,
      today: provider.today || null,
      limits: provider.limits || null,
      windows: provider.windows || [],
      source: provider.source || 'local',
      fetchedAt: provider.fetchedAt || null,
      status: provider.status,
      stale: provider.stale
    }];
  }
  return raw.map((acc, i) => ({
    ...provider,
    ...acc,
    id: acc.id || (i === 0 ? 'default' : `gw-${i}`),
    name: acc.name || (acc.isDefault || i === 0 ? '主账号' : `账号 ${i + 1}`),
    authIndex: Number.isFinite(Number(acc.authIndex)) ? Number(acc.authIndex) : i,
    official: Object.hasOwn(acc, 'official') ? acc.official : (i === 0 ? provider.official : null),
    windows: Array.isArray(acc.windows) ? acc.windows : (i === 0 ? provider.windows : []),
    today: acc.today || (i === 0 ? provider.today : null),
    status: acc.status || provider.status,
    stale: Boolean(acc.stale ?? provider.stale)
  }));
}

function selectedGwAccount(provider) {
  const list = gwAccountList(provider);
  if (!list.length) return provider;
  return list.find((a) => a.id === state.gwSelection)
    || list.find((a) => a.isDefault)
    || list[0];
}

function selectGwAccount(id) {
  if (!id) return;
  const changed = state.gwSelection !== id;
  state.gwSelection = id;
  if (changed) {
    try { sessionStorage.setItem(gwSessionKey, id); } catch { /* 页内仍可切换 */ }
  }
  geminiViewKey = '';
  render();
  updateGeminiOfficial();
}

function gwUsageUrl(authIndex) {
  const idx = Number(authIndex);
  return `https://gemini.google.com${Number.isFinite(idx) && idx > 0 ? '/u/' + idx : ''}/usage#quotamind`;
}

function renderAntigravityGlance(providers, failed = false) {
  const section = document.querySelector('#ag-glance');
  if (!section) return;
  const rows = section.querySelector('#ag-glance-rows');
  const countBadge = section.querySelector('#ag-glance-count');
  const provider = providers.find(p => p.kind === 'antigravity');
  section.hidden = !provider;
  if (!provider) return rows.replaceChildren();
  const accounts = agAccountList(provider);
  if (countBadge) {
    countBadge.hidden = accounts.length <= 1;
    countBadge.textContent = `${accounts.length} 个账号`;
  }
  const activeAcc = selectedAgAccount(provider);
  const focused = rows.contains(document.activeElement) && document.activeElement.dataset.pool;
  const pools = deriveAntigravityPools(activeAcc);
  const status = failed ? 'error' : activeAcc.stale ? 'stale' : activeAcc.status;
  const ready = status === 'ok' && pools.length > 0;
  section.querySelector('.go-glance-labels').hidden = !ready;
  rows.replaceChildren(...(ready ? pools : [null]).map(pool => {
    const row = el('button', 'go-glance-grid go-glance-row');
    row.type = 'button';
    row.dataset.pool = pool?.id || pool?.label || '';
    const full = pool?.label || pool?.id || '客户端';
    const caption = el('span', 'go-glance-name');
    const short = /^Claude and GPT models$/i.test(full) ? 'Claude / GPT' :
      full === 'Claude / 第三方池' ? 'Claude / 第三方' : full;
    caption.append(el('span', '', short));
    row.append(caption);
    const info = ['Antigravity', activeAcc.name || '', full].filter(Boolean);
    if (pool) {
      let lowestRem = clampQuotaPercent(pool.lowestRemainingPercent);
      let highestUsed = null;
      for (const [bucket, label] of [[pool.fiveHour, '5 小时'], [pool.weekly, '7 天']]) {
        const { used, remaining } = agPercentages(bucket);
        if (remaining !== null && (lowestRem === null || remaining < lowestRem)) lowestRem = remaining;
        if (used !== null && (highestUsed === null || used > highestUsed)) highestUsed = used;
        const value = googlePercent(remaining);
        row.append(el('span', levelClass(used), value));
        info.push(`${label}剩余 ${value}`);
      }
      row.append(glanceMeter(lowestRem, 'pool-ag', highestUsed));
    } else {
      const chip = status === 'ok' ? el('span', 'status', '暂无窗口') : statusChip(status);
      row.append(chip);
      info.push(chip.textContent);
    }
    row.title = info.join(' · ');
    row.setAttribute('aria-label', `查看 ${row.title}`);
    row.addEventListener('click', () => {
      navigateDashboard('quota');
      if (activeAcc?.id) selectAgAccount(activeAcc.id);
      const target = [...cardsEl.querySelectorAll('.ag-pool-card')].find(node => node.dataset.pool === row.dataset.pool)
        || cardsEl.querySelector('.google-card.kind-antigravity');
      target?.focus({ preventScroll: true });
      target?.scrollIntoView({ block: 'center' });
    });
    return row;
  }));
  if (focused !== false) [...rows.children].find(row => row.dataset.pool === focused)?.focus({ preventScroll: true });
}

function agPercentages(bucket) {
  const parse = value => value === '' ? null : clampQuotaPercent(value);
  const used = parse(bucket?.usedPercent);
  const remaining = parse(bucket?.remainingPercent) ?? (used === null ? null : 100 - used);
  return { used: used ?? (remaining === null ? null : 100 - remaining), remaining };
}

// Token 取总览中的渠道累计值。归档是同一份用量的兜底，窗口百分比和请求数不参与求和。
function googleUsage(channel, web) {
  const total = recordedTokens(channel);
  const archived = channel?.source === 'archive';
  const archive = channel?.archive;
  const period = archive?.firstDate && archive.lastDate && archive.tokens === total && total > 0
    ? (archive.firstDate === archive.lastDate ? archive.firstDate : `${archive.firstDate} 至 ${archive.lastDate}`) : '';
  const tokens = channel?.tokens;
  const number = n => Number.isFinite(n) && n >= 0 ? n : null;
  const cache = number(tokens?.cached);
  const write = number(tokens?.cacheWrite ?? 0);
  const stats = web ? [
    ['累计对话', number(channel?.prompts)], ['累计研报', number(channel?.deepResearch)], ['累计图像', number(channel?.images)]
  ] : [
    ['输入', number(tokens?.input)], ['缓存', cache === null || write === null ? null : cache + write], ['输出', number(tokens?.output)]
  ];
  if (!web && (!total || archived || stats.some(([, n]) => n === null) ||
      stats.reduce((sum, [, n]) => sum + n, 0) !== total)) {
    for (const stat of stats) stat[1] = null;
  }
  const meta = [];
  if (archived) meta.push(web ? '本地归档估算' : '本机归档累计');
  else if (web) meta.push(total ? '本地累计估算' : '暂无 Token 记录');
  else meta.push(channel?.source === 'local-cache' ? '本机缓存累计' : '本机累计');
  if (channel?.sessions > 0 && !archived) meta.push(web ? `${channel.sessions} 天有记录` : `${channel.sessions} 个会话`);
  if (channel?.requests > 0 && !archived) meta.push(`${channel.requests.toLocaleString('en-US')} 次${web ? '记账' : '请求'}`);
  if (period && archived) meta.push(period);
  return { total, stats, period, meta: meta.join(' · ') };
}

function googleAccountTabs(provider, accounts, activeAcc, onSelect, panelId) {
  const web = provider.kind === 'gemini-web';
  const strip = el('div', 'google-account-tabs');
  const rail = el('div', 'google-account-tabs-rail');
  rail.setAttribute('role', 'tablist');
  rail.setAttribute('aria-label', web ? '切换 Gemini 网页端账号' : '切换 Antigravity 账号');

  const activeIdx = Math.max(0, accounts.findIndex((a) => a.id === activeAcc.id));
  accounts.forEach((acc, i) => {
    const tab = el('button', 'google-account-tab');
    tab.type = 'button';
    tab.setAttribute('role', 'tab');
    const selected = acc.id === activeAcc.id;
    tab.setAttribute('aria-selected', String(selected));
    tab.tabIndex = selected ? 0 : -1;
    const dotCls = acc.stale ? 'stale' : (acc.status || 'ok');
    tab.append(el('span', `ga-dot ${dotCls}`));
    if (web) {
      tab.append(el('span', 'ga-idx', `u/${Number(acc.authIndex || 0)}`));
    }
    tab.append(el('span', 'ga-name', acc.name || acc.id));
    let hintText = '';
    if (web) {
      const view = geminiQuotaView(acc, geminiLoadFailed, Date.now());
      const vals = view.windows.map((w) => (w ? agPercentages(w).remaining : null)).filter((v) => v !== null);
      if (vals.length) hintText = `剩 ${googlePercent(Math.min(...vals))}`;
      else if (acc.planMeta?.name) hintText = acc.planMeta.name.replace(/^Google AI\s*/i, '');
    } else {
      const pools = deriveAntigravityPools(acc);
      const mins = pools.map((p) => clampQuotaPercent(p.lowestRemainingPercent)).filter((v) => v !== null);
      if (mins.length) hintText = `剩 ${googlePercent(Math.min(...mins))}`;
    }
    if (hintText) tab.append(el('span', 'ga-hint', hintText));
    if (acc.email) tab.title = acc.email;
    tab.addEventListener('click', () => onSelect(acc.id));
    rail.append(tab);
  });

  strip.append(rail);
  const pager = el('div', 'google-account-pager');
  pager.hidden = accounts.length < 2;
  const prev = el('button', 'google-account-arrow');
  prev.type = 'button';
  prev.setAttribute('aria-label', '上一个账号');
  prev.append(quotaIcon('ChevronLeft'));
  prev.addEventListener('click', () => onSelect(accounts[(activeIdx - 1 + accounts.length) % accounts.length].id));
  const pos = el('span', 'google-account-pos', `${String(activeIdx + 1).padStart(2, '0')} / ${String(accounts.length).padStart(2, '0')}`);
  const next = el('button', 'google-account-arrow');
  next.type = 'button';
  next.setAttribute('aria-label', '下一个账号');
  next.append(quotaIcon('ChevronRight'));
  next.addEventListener('click', () => onSelect(accounts[(activeIdx + 1) % accounts.length].id));
  pager.append(prev, pos, next);
  strip.append(pager);

  const manage = el('button', 'google-account-manage', '管理');
  manage.type = 'button';
  manage.setAttribute('aria-label', web ? '管理 Gemini 网页端账号' : '管理 Antigravity 账号');
  manage.addEventListener('click', () => navigateDashboard(panelId));
  strip.append(manage);
  return strip;
}

function googleHero(provider, usage, channel, activeAcc = null) {
  const web = provider.kind === 'gemini-web';
  const cur = activeAcc || provider;
  const hero = el('header', 'google-hero');
  const art = el('div', 'google-art');
  art.setAttribute('aria-hidden', 'true');
  art.append(el('i', 'google-emblem'));
  const title = el('div', 'google-product');
  title.append(el('h3', '', web ? 'Gemini' : 'Antigravity'), el('span', '', web ? '网页端' : '客户端'));
  const plan = web ? planBadge(cur) : null;
  if (plan) {
    plan.dataset.googleKey = 'plan';
    const list = plan.querySelector('.plan-badge-windows');
    if (list && cur.windows?.length) {
      list.replaceChildren(...cur.windows.filter(Boolean).map(win =>
        el('li', '', `${win.label} · ${win.limitCount ?? '—'} 次`)));
    }
    title.append(plan);
  } else {
    const planLabel = agCanonicalPlan(cur, provider);
    if (planLabel) title.append(el('span', 'google-tier', planLabel));
  }
  const { total, meta, period } = usage;
  const metric = el('div', 'google-value');
  let hint = meta;
  if (total) {
    const exact = total.toLocaleString('en-US');
    metric.append(el('strong', '', exact), el('span', '', 'Token'));
    if (exact.length > 12) metric.classList.add('long');
    if (period) metric.title = `Token 记录日期（UTC+8） ${period}`;
  } else {
    const loading = !state.usage && !state.usageFailed;
    const missing = !channel;
    const hasCounts = web && usage.stats.some(([, n]) => n > 0);
    metric.classList.add('empty');
    metric.textContent = loading ? '读取中…' : missing ? '累计暂不可用' : hasCounts ? '未记录 Token' : '暂无记录';
    if (!hasCounts) hint = missing ? '累计 Token' : web ? '可手动记账或使用脚本同步' : '暂无本机会话 Token';
  }
  if (!web && cur.email) hint = [cur.email, hint].filter(Boolean).join(' · ');
  if (web && Number(cur.authIndex || 0) > 0) hint = [`u/${cur.authIndex}`, hint].filter(Boolean).join(' · ');
  if (state.usageFailed) hint = state.usage ? '累计更新失败 · 上次数据' : '请稍后刷新';
  hero.append(art, title, metric, el('div', 'google-caption', hint));
  return hero;
}

function googleStats(usage, web) {
  const list = el('dl', 'google-stats');
  for (const [label, value] of usage.stats) {
    const cell = el('div');
    const exact = value === null ? '—' : value.toLocaleString('en-US');
    const dd = el('dd', '', exact);
    if (!web && value >= 10000) {
      dd.replaceChildren(el('span', 'google-exact', exact), el('span', 'google-compact', fmtTokens(value)));
      dd.setAttribute('aria-label', exact);
      if (exact.length > 11) cell.className = 'large';
    }
    cell.append(el('dt', '', label), dd);
    if (!web && value !== null) {
      cell.title = `${label === '缓存' ? '缓存读写' : label} ${value.toLocaleString('en-US')} Token · ${fmtShare(value / usage.total * 100)}`;
    }
    list.append(cell);
  }
  return list;
}

function scopedChannelForAccount(channel, web, activeAcc) {
  if (!channel || !activeAcc) return channel;
  if (web && Array.isArray(channel.accounts) && channel.accounts.length) {
    const match = channel.accounts.find((a) => a.id === activeAcc.id);
    if (match) {
      return {
        ...channel,
        source: match.source || channel.source,
        sessions: match.activeDays ?? channel.sessions,
        requests: match.requests ?? 0,
        prompts: match.prompts ?? 0,
        deepResearch: match.deepResearch ?? 0,
        images: match.images ?? 0,
        tokens: { ...(channel.tokens || {}), total: Number(match.tokens || 0) }
      };
    }
  }
  return channel;
}

function googleQuotaCard(provider, channel) {
  const web = provider.kind === 'gemini-web';
  const accounts = web ? gwAccountList(provider) : agAccountList(provider);
  const activeAcc = web ? selectedGwAccount(provider) : selectedAgAccount(provider);
  const scopedChannel = scopedChannelForAccount(channel, web, activeAcc);
  const usage = googleUsage(scopedChannel, web);
  const card = el('article', `google-card kind-${provider.kind}`);
  card.tabIndex = -1;
  card.dataset.providerId = provider.id || provider.kind;
  card.setAttribute('aria-label', web ? 'Gemini 网页端' : 'Google Antigravity 客户端');
  card.append(googleHero(provider, usage, scopedChannel, activeAcc));
  if (accounts.length) {
    card.append(googleAccountTabs(
      provider,
      accounts,
      activeAcc,
      (id) => (web ? selectGwAccount(id) : selectAgAccount(id)),
      web ? 'gemini-web-panel' : 'antigravity-panel'
    ));
  }
  card.append(googleStats(usage, web));
  const body = el('div', 'google-body');
  if (activeAcc.error || activeAcc.status === 'unconfigured') {
    body.append(el('div', activeAcc.stale ? 'note' : 'error-text', activeAcc.error || '未配置'));
  }
  const content = web
    ? renderGeminiWindows(activeAcc)
    : renderAntigravityPools(activeAcc, channel) || renderCardWindows(activeAcc);
  if (content) body.append(content);
  if (!web) {
    const modelDetails = renderAntigravityModelDetails(channel);
    if (modelDetails) body.append(modelDetails);
  }
  for (const note of activeAcc.notes || provider.notes || []) {
    if (!/^数据来自(官方 agy usage CLI|本机 Antigravity 额度采样)|^已接入油猴脚本本地估算同步|^网页端无官方额度 API|^本地记账上限仅供参考/.test(note)) {
      body.append(el('div', 'note', note));
    }
  }
  const foot = el('footer', 'card-foot');
  const status = activeAcc.stale ? 'stale' : activeAcc.status;
  foot.append(statusChip(status));
  const source = web ? (activeAcc.source === 'userscript' ? '脚本估算' : '本地记账')
    : activeAcc.source === 'agy-cli' ? '官方 CLI' : activeAcc.source === 'local-samples' ? '本机采样' : '';
  if (source) {
    const count = !web && content?.querySelectorAll('.ag-pool-card').length;
    foot.append(el('span', 'google-source', count ? `${source} · ${count} 个池` : source));
  }
  if (!web && activeAcc.email) foot.append(el('span', 'google-source muted', activeAcc.email));
  if (provider.notes?.length) foot.title = provider.notes.join('\n');
  if (activeAcc.fetchedAt) {
    const time = el('span', 'muted');
    time.dataset.ago = activeAcc.fetchedAt;
    foot.append(time);
  }
  const settings = cardAction('设置', () => navigateDashboard(provider.kind + '-panel'), 'google-settings');
  settings.dataset.googleKey = provider.kind + '-settings';
  settings.setAttribute('aria-label', (web ? 'Gemini 网页端' : 'Antigravity') + '设置');
  settings.append(quotaIcon('ChevronRight'));
  foot.append(settings);
  card.append(body, foot);
  return card;
}

function googleQuotaGroup(providers) {
  const section = el('section', 'google-quota');
  section.setAttribute('aria-label', 'Google AI');
  const channels = providers.map(p => state.usage?.channels?.find(c => c.id === p.kind));
  const total = [...new Set(channels)].reduce((sum, channel) => sum + recordedTokens(channel), 0);
  const hasWeb = channels.some(c => c?.id === 'gemini-web' && recordedTokens(c));
  let caption = total ? `累计 ${total.toLocaleString('en-US')} Token` : '暂无 Token 记录';
  if (hasWeb) caption += channels.some(c => c?.id === 'antigravity' && recordedTokens(c)) ? ' · 含网页端估算' : ' · 仅网页端估算';
  else if (total && providers.length > 1) caption += ' · 仅客户端有记录';
  if (state.usageFailed) caption = state.usage ? caption + ' · 上次数据' : '累计读取失败';
  else if (!state.usage) caption = '正在读取累计用量…';
  const head = quotaSection('Google AI', caption, goAccountMark('google'));
  section.append(head);
  for (const [index, provider] of providers.entries()) section.append(googleQuotaCard(provider, channels[index]));
  return section;
}

function googleReset(iso) {
  const text = iso && fmtReset(iso);
  const timer = el('span', 'google-reset', text || '暂无重置时间');
  if (text) {
    timer.dataset.reset = iso;
    timer.title = new Date(iso).toLocaleString('zh-CN', { hour12: false });
  }
  return timer;
}

function googleBar(used) {
  const bar = el('div', 'bar');
  const fill = el('div', `fill ${levelClass(used)}`.trim());
  fill.style.width = `${clampPercent(used)}%`;
  bar.append(fill);
  return bar;
}

function googlePercent(value) {
  return value === null ? '—' : `${Math.round(value * 10) / 10}%`;
}

function renderAgPoolMeter(bucket, title) {
  const { used, remaining } = agPercentages(bucket);
  const meter = el('div', 'ag-pool-meter');
  const head = el('div', 'ag-meter-head');
  head.append(el('span', '', title), el('strong', levelClass(used), `剩余 ${googlePercent(remaining)}`));
  const foot = el('div', 'ag-meter-foot');
  foot.append(el('span', '', `已用 ${googlePercent(used)}`), googleReset(bucket.resetAt));
  meter.append(head, googleBar(used), foot);
  return meter;
}

function agModelPoolKey(poolId) {
  const s = String(poolId || '').toLowerCase();
  if (s.includes('gemini') || s.includes('orchestrator')) return 'gemini';
  if (s.includes('claude') || s.includes('gpt') || s.includes('third')) return 'claude-gpt';
  return s || 'other';
}

function agModelPoolLabel(poolId) {
  const key = agModelPoolKey(poolId);
  if (key === 'gemini') return 'Gemini 池';
  if (key === 'claude-gpt') return 'Claude / 第三方';
  return '其他';
}

function agModelFamilyMark(name) {
  const s = String(name || '');
  if (/gemini|orchestrator/i.test(s)) return el('em', 'ag-family-gemini', '✦');
  if (/claude/i.test(s)) return el('em', 'ag-family-claude', '✳');
  return null;
}

function renderAntigravityPools(provider, channel = null) {
  const pools = deriveAntigravityPools(provider);
  if (!pools.length) return null;
  const allModels = Array.isArray(channel?.models) ? channel.models : [];
  const grid = el('div', 'ag-pools-grid');
  grid.setAttribute('aria-label', `${pools.length} 个算力池`);
  for (const pool of pools) {
    const card = el('section', 'ag-pool-card');
    const head = el('div', 'ag-pool-head');
    const label = pool.label || pool.id || '模型池';
    card.tabIndex = -1;
    card.dataset.pool = pool.id || label;
    card.dataset.googleKey = 'target-' + card.dataset.pool;
    head.append(el('h4', '', label));
    const models = Array.isArray(pool.models) ? pool.models.filter(Boolean) : [];
    if (models.length) {
      const details = el('details', 'ag-models');
      details.dataset.googleKey = `pool-${pool.id || label}`;
      const summary = el('summary', '', `${models.length} 个模型`);
      summary.setAttribute('aria-label', `${label} · ${models.length} 个模型`);
      summary.append(quotaIcon('ChevronDown'));
      const tags = el('div', 'ag-pool-models');
      if (pool.modelsInferred) tags.append(el('span', 'muted', '参考映射'));
      for (const name of models) {
        const tag = el('span', 'ag-model-tag');
        const mark = agModelFamilyMark(name);
        if (mark) tag.append(mark);
        tag.append(document.createTextNode(name));
        tags.append(tag);
      }
      details.append(summary, tags);
      head.append(details);
    }
    const health = agPoolHealth(clampQuotaPercent(pool.lowestRemainingPercent));
    const exhausted = [pool.fiveHour, pool.weekly].map(win => agPercentages(win).remaining === 0);
    const reason = exhausted[0] && !exhausted[1] ? '5 小时' : exhausted[1] && !exhausted[0] ? '7 天' : '';
    head.append(el('span', `ag-pool-health ${health.cls}`, health.cls === 'empty' && reason ? reason + '已耗尽' : health.text));
    const meters = el('div', 'ag-pool-meters');
    if (pool.fiveHour) meters.append(renderAgPoolMeter(pool.fiveHour, '5 小时'));
    if (pool.weekly) meters.append(renderAgPoolMeter(pool.weekly, '7 天'));
    for (const extra of pool.extraWindows || []) {
      if (extra) meters.append(renderAgPoolMeter(extra, extra.label || '附加窗口'));
    }
    card.append(head, meters);

    const poolKey = agModelPoolKey(pool.id || label);
    const poolModels = allModels.filter((m) => agModelPoolKey(m.pool || m.model) === poolKey);
    const usageLine = el('div', 'ag-pool-usage');
    if (poolModels.length) {
      const sumTokens = poolModels.reduce((sum, m) => sum + Number(m.total || 0), 0);
      const sumReqs = poolModels.reduce((sum, m) => sum + Number(m.requests || 0), 0);
      usageLine.append(
        el('span', '', '本机记录'),
        el('strong', '', `${fmtTokens(sumTokens)} Token`),
        el('span', '', `${sumReqs.toLocaleString('en-US')} 次请求`)
      );
      const top = el('div', 'ag-pool-usage-models');
      for (const m of poolModels.slice(0, 4)) {
        top.append(el('span', '', `${m.model} · ${fmtTokens(m.total || 0)}`));
      }
      usageLine.append(top);
    } else {
      usageLine.append(el('span', 'muted', '本机暂无该池用量记录'));
    }
    card.append(usageLine);
    grid.append(card);
  }
  return grid;
}

function renderAntigravityModelDetails(channel) {
  const models = Array.isArray(channel?.models) ? channel.models.filter((m) => Number(m.total || 0) > 0) : [];
  if (!models.length) return null;
  const panel = el('details', 'panel go-official-model-details ag-model-details');
  panel.dataset.googleKey = 'ag-model-details';
  const summary = el('summary');
  const heading = el('span', 'go-detail-title', '本机模型 Token 明细');
  heading.prepend(quotaIcon('TableProperties'));
  heading.append(el('span', 'go-detail-count', `${models.length} 个模型`));
  const totals = models.reduce((acc, m) => {
    const cache = Number(m.cached || 0) + Number(m.cacheWrite || 0);
    acc.input += Number(m.input || 0);
    acc.output += Number(m.output || 0);
    acc.cache += cache;
    acc.requests += Number(m.requests || 0);
    acc.total += Number(m.total || 0);
    return acc;
  }, { input: 0, output: 0, cache: 0, requests: 0, total: 0 });
  summary.append(heading, tokenMixSummary(totals));
  panel.append(summary);

  const scroll = el('div', 'go-official-model-scroll');
  scroll.tabIndex = 0;
  scroll.setAttribute('role', 'region');
  scroll.setAttribute('aria-label', '本机模型 Token 明细');
  const table = el('table', 'go-official-model-table');
  const thead = el('thead');
  const hrow = el('tr');
  for (const col of ['模型', '算力池', '请求', '输入', '输出', '缓存', '合计']) {
    const th = el('th', '', col);
    th.scope = 'col';
    hrow.append(th);
  }
  thead.append(hrow);
  const tbody = el('tbody');
  for (const m of models) {
    const tr = el('tr');
    const nameCell = el('th');
    nameCell.scope = 'row';
    const mark = agModelFamilyMark(m.model);
    if (mark) nameCell.append(mark);
    nameCell.append(document.createTextNode(m.model || '—'));
    const cache = Number(m.cached || 0) + Number(m.cacheWrite || 0);
    nameCell.append(tokenMixBar({ input: Number(m.input || 0), output: Number(m.output || 0), cache, total: Number(m.total || 0) }));
    const poolKey = agModelPoolKey(m.pool || m.model);
    const poolCell = el('td');
    poolCell.append(el('span', `ag-pool-pill pool-${poolKey}`, agModelPoolLabel(m.pool || m.model)));
    tr.append(
      nameCell,
      poolCell,
      el('td', '', Number(m.requests || 0).toLocaleString('en-US')),
      el('td', '', fmtTokens(m.input || 0)),
      el('td', '', fmtTokens(m.output || 0)),
      el('td', '', fmtTokens(cache)),
      el('td', '', fmtTokens(m.total || 0))
    );
    tbody.append(tr);
  }
  const tfoot = el('tfoot');
  const frow = el('tr');
  const fTitle = el('th', '', '合计');
  fTitle.scope = 'row';
  frow.append(
    fTitle,
    el('td', '', '—'),
    el('td', '', totals.requests.toLocaleString('en-US')),
    el('td', '', fmtTokens(totals.input)),
    el('td', '', fmtTokens(totals.output)),
    el('td', '', fmtTokens(totals.cache)),
    el('td', '', fmtTokens(totals.total))
  );
  tfoot.append(frow);
  table.append(thead, tbody, tfoot);
  scroll.append(table);
  panel.append(scroll);
  return panel;
}

let geminiSaving = false;
async function syncGeminiQuick(payload) {
  if (geminiSaving) return;
  geminiSaving = true;
  const setBusy = busy => {
    for (const button of cardsEl.querySelectorAll('.gw-ledger button')) button.disabled = busy;
  };
  setBusy(true);
  try {
    await api('/api/gemini-web/sync', { method: 'POST', body: payload });
    await load(true);
  } catch (err) {
    showBanner(`记录失败：${err.message}`);
  } finally {
    geminiSaving = false;
    setBusy(false);
  }
}

// 弹窗挂在 body 下，后台刷新重建卡片时保留正在输入的数值。
function openGeminiEntry(reset, accountId = 'default', accountName = '') {
  const dialog = el('dialog', 'go-estimate-dialog gw-dialog');
  dialog.setAttribute('aria-labelledby', 'gw-dialog-title');
  const form = el('form');
  const scopeLabel = accountName ? `（${accountName}）` : '';
  const title = el('h3', '', reset ? `重置今日记账${scopeLabel}？` : `记录 Gemini Token${scopeLabel}`);
  title.id = 'gw-dialog-title';
  title.prepend(el('i', 'google-emblem gemini-icon'));
  form.append(title);
  const cancel = cardAction('取消', () => dialog.close(), 'btn ghost');
  const save = el('button', 'btn primary', reset ? '确认重置' : '记入今日');
  save.type = 'submit';
  if (reset) {
    form.append(el('p', 'note', `将清空今天在本机记录的该账号 Gemini 网页端次数和 Token。此前归档的累计 Token 仍可能保留。`));
    cancel.autofocus = true;
    save.classList.add('gw-reset');
  } else {
    const label = el('label', '', '本次估算 Token 数');
    const input = el('input');
    input.type = 'number';
    input.name = 'tokens';
    input.inputMode = 'numeric';
    input.min = '1';
    input.max = '1000000000000';
    input.placeholder = '例如 5000';
    input.required = true;
    input.autofocus = true;
    label.append(input);
    form.append(label, el('p', 'note', '仅增加该账号网页端 Token，不增加对话、研报或图像次数。'));
  }
  const actions = el('div', 'go-estimate-actions');
  actions.append(cancel, save);
  form.append(actions);
  dialog.append(form);
  form.addEventListener('submit', event => {
    event.preventDefault();
    const payload = reset
      ? { mode: 'reset', accountId }
      : { tokens: form.elements.tokens.valueAsNumber, accountId };
    dialog.close();
    syncGeminiQuick(payload);
  });
  dialog.addEventListener('close', () => dialog.remove(), { once: true });
  document.body.append(dialog);
  dialog.showModal();
}

function openGeminiPasteDialog(account) {
  const dialog = el('dialog', 'go-estimate-dialog gw-dialog');
  dialog.setAttribute('aria-labelledby', 'gw-paste-dialog-title');
  const form = el('form');
  const title = el('h3', '', `粘贴官网用量快照 · ${account?.name || '主账号'}`);
  title.id = 'gw-paste-dialog-title';
  title.prepend(el('i', 'google-emblem gemini-icon'));
  form.append(title);
  form.append(el('p', 'note', `目标账号：${account?.name || '主账号'}（u/${Number(account?.authIndex || 0)}）。复制官网用量页的“当前用量”和“每周限额”两行即可解析。`));
  const area = el('textarea');
  area.rows = 4;
  area.placeholder = '当前用量 已使用 25%\n每周限额 已使用 10%';
  area.spellcheck = false;
  area.autofocus = true;
  const status = el('p', 'form-result');
  status.setAttribute('role', 'status');
  const cancel = cardAction('取消', () => dialog.close(), 'btn ghost');
  const save = el('button', 'btn primary', '保存快照');
  save.type = 'submit';
  save.disabled = true;
  let parsed = null;
  area.addEventListener('input', async () => {
    save.disabled = true;
    parsed = null;
    status.className = 'form-result';
    status.textContent = '';
    if (!area.value.trim()) return;
    try {
      const { parseGeminiUsage } = await import('./gemini-quota.js');
      parsed = parseGeminiUsage(area.value);
      if (!parsed) throw new Error('未识别到用量，请复制窗口标题和对应的百分比');
      const left = (win) => (win ? googlePercent(100 - win.usedPercent) : '—');
      status.className = 'form-result ok';
      status.textContent = `剩余 · 5 小时 ${left(parsed.fiveHour)} · 每周 ${left(parsed.weekly)}`;
      save.disabled = false;
    } catch (err) {
      status.className = 'form-result err';
      status.textContent = err.message;
    }
  });
  form.append(area, status);
  const actions = el('div', 'go-estimate-actions');
  actions.append(cancel, save);
  form.append(actions);
  dialog.append(form);
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!parsed) return;
    save.disabled = true;
    try {
      const res = await api('/api/gemini-web/sync', {
        method: 'POST',
        body: { official: parsed, accountId: account?.id || 'default' }
      });
      dialog.close();
      showBanner(res.updated ? '官网快照已保存，本地记账未变' : '已保留较新的官网数据');
      geminiViewKey = '';
      await load(true);
    } catch (err) {
      status.className = 'form-result err';
      status.textContent = err.message;
      save.disabled = false;
    }
  });
  dialog.addEventListener('close', () => dialog.remove(), { once: true });
  document.body.append(dialog);
  dialog.showModal();
}

// 官网算力与本地次数使用不同的单位、刷新时间和来源。任何情况下都不以次数推算官网值。
function geminiQuotaView(provider, failed, now) {
  const data = provider?.official;
  const error = failed || provider?.stale || provider?.status !== 'ok';
  const expired = data && !(Date.parse(data.validUntil) > now);
  const windows = ['fiveHour', 'weekly'].map(key => {
    const win = data?.[key];
    if (error || expired || !win || !Number.isFinite(win.usedPercent)) return null;
    if (win.resetAt && !(Date.parse(win.resetAt) > now)) return null;
    return win;
  });
  const count = windows.filter(Boolean).length;
  const source = data?.source === 'paste' ? '手动快照' : data?.source === 'cdp' ? '本机自动同步' : '自动同步';
  const status = error ? '读取失败' : !data ? '待同步' : !count ? '待更新' : count === 1 ? '部分更新' : source;
  return { windows, status, data, source, count };
}

function geminiOfficialSection(account) {
  const section = el('section', 'gw-official');
  section.tabIndex = -1;
  section.dataset.googleKey = 'gw-official';
  section.dataset.accountId = account?.id || 'default';
  section.setAttribute('aria-label', 'Gemini 官网额度');
  const heading = el('div', 'gw-heading');
  const statusEl = el('span', 'gw-official-status');
  const actions = el('div', 'gw-official-actions');
  const cdpBtn = el('button', 'gw-cdp-trigger');
  cdpBtn.type = 'button';
  cdpBtn.append(quotaIcon('RefreshCw'), document.createTextNode('自动同步'));
  cdpBtn.addEventListener('click', async () => {
    if (cdpBtn.disabled) return;
    cdpBtn.disabled = true;
    cdpBtn.classList.add('is-syncing');
    statusEl.textContent = '同步中...';
    statusEl.title = '正在通过本机 Edge 调试端口读取 Gemini 官网用量页';
    try {
      const res = await api('/api/gemini-web/sync-cdp', {
        method: 'POST',
        body: { accountId: account?.id || 'default', authIndex: account?.authIndex ?? 0 }
      });
      if (res?.ok) {
        geminiViewKey = '';
        await load(true);
      } else {
        const reasonLabels = {
          cdp_unavailable: '未检测到 Edge 调试端口',
          login_required: '请先登录 Google',
          parse_empty: '未识别到官网额度',
          timeout: '同步超时',
          invalid_params: '参数无效'
        };
        const fullMsg = res?.error || reasonLabels[res?.reason] || '同步失败';
        statusEl.textContent = reasonLabels[res?.reason] || fullMsg;
        statusEl.title = fullMsg;
      }
    } catch (err) {
      const fullMsg = err?.message || '同步失败';
      statusEl.textContent = '同步失败';
      statusEl.title = fullMsg;
    } finally {
      cdpBtn.classList.remove('is-syncing');
      cdpBtn.disabled = false;
    }
  });
  const pasteBtn = el('button', 'gw-paste-trigger');
  pasteBtn.type = 'button';
  pasteBtn.append(quotaIcon('ClipboardPaste'), document.createTextNode('粘贴快照'));
  pasteBtn.addEventListener('click', () => openGeminiPasteDialog(account));
  const open = el('a', 'gw-usage-link', '官网用量 ↗');
  open.href = gwUsageUrl(account?.authIndex || 0);
  open.target = '_blank';
  open.rel = 'noopener noreferrer';
  open.dataset.googleKey = 'gw-usage';
  actions.append(cdpBtn, pasteBtn, open);
  heading.append(el('h4', '', '官网额度'), statusEl, actions);
  section.append(heading, el('div', 'ag-pool-meters'));
  return section;
}

const gwGlance = document.querySelector('#gw-glance');
const gwRows = document.querySelector('#gw-glance-rows');
const gwCountBadge = document.querySelector('#gw-glance-count');

let geminiLoadFailed = false;
let geminiViewKey = '';
function updateGeminiOfficial() {
  if (!gwGlance || !gwRows) return;
  const provider = state.data?.providers?.find(p => p.kind === 'gemini-web');
  gwGlance.hidden = !provider;
  const detail = cardsEl.querySelector('.gw-official');
  const sync = document.querySelector('#gw-sync-state');
  if (!provider) {
    geminiViewKey = '';
    gwRows.replaceChildren();
    if (sync) sync.textContent = geminiLoadFailed ? '读取失败' : '未启用';
    return;
  }
  const now = Date.now();
  const accounts = gwAccountList(provider);
  const activeAcc = selectedGwAccount(provider);
  if (gwCountBadge) {
    gwCountBadge.hidden = accounts.length <= 1;
    gwCountBadge.textContent = `${accounts.length} 个账号`;
  }
  const activeView = geminiQuotaView(activeAcc, geminiLoadFailed, now);
  const labels = ['5 小时', '每周'];
  const stamp = activeView.data?.observedAt;
  const ago = stamp ? fmtAgo(stamp) : '';
  if (sync) sync.textContent = stamp ? `${activeView.status} · ${ago}` : activeView.status;
  if (detail) {
    const summary = detail.querySelector('.gw-official-status');
    summary.textContent = stamp ? `${activeView.status} · ${ago}` : activeView.status;
    summary.title = stamp ? `${activeView.source} · ${new Date(stamp).toLocaleString('zh-CN')}` : '在设置中安装双重同步脚本后打开官网用量页';
  }
  const views = accounts.map((acc) => ({ acc, view: geminiQuotaView(acc, geminiLoadFailed, now) }));
  const key = JSON.stringify([
    activeAcc.id,
    views.map(({ acc, view }) => [acc.id, acc.name, view.status, view.data?.observedAt, view.windows])
  ]);
  if (geminiViewKey === key && (!detail || detail.dataset.view === key)) return;
  geminiViewKey = key;

  const focusedId = gwRows.contains(document.activeElement) ? document.activeElement.dataset.accountId : null;
  gwRows.replaceChildren(...views.map(({ acc, view }) => {
    const row = el('button', 'go-glance-grid go-glance-row');
    row.type = 'button';
    row.dataset.accountId = acc.id;
    if (accounts.length >= 2 && acc.id === activeAcc.id) row.setAttribute('aria-current', 'true');
    const line = el('span', 'go-glance-name');
    line.append(el('span', '', acc.name || (acc.isDefault ? '主账号' : acc.id)));
    row.append(line);
    const title = ['Gemini 官网', acc.name || '主账号', view.status];
    if (view.data?.observedAt) title.push(new Date(view.data.observedAt).toLocaleString('zh-CN'));
    let lowestRem = null;
    let highestUsed = null;
    let hasSyncedWin = false;
    view.windows.forEach((win, i) => {
      const { used, remaining } = agPercentages(win);
      if (win) hasSyncedWin = true;
      if (remaining !== null && (lowestRem === null || remaining < lowestRem)) lowestRem = remaining;
      if (used !== null && (highestUsed === null || used > highestUsed)) highestUsed = used;
      const value = googlePercent(remaining);
      row.append(el('span', levelClass(used), value));
      title.push(`${labels[i]}剩余 ${value}`);
    });
    if (hasSyncedWin) row.append(glanceMeter(lowestRem, 'pool-gw', highestUsed));
    row.title = title.join(' · ');
    row.setAttribute('aria-label', `查看 ${row.title}`);
    row.addEventListener('click', () => {
      navigateDashboard('quota');
      selectGwAccount(acc.id);
      const target = cardsEl.querySelector('.gw-official');
      target?.focus({ preventScroll: true });
      target?.scrollIntoView({ block: 'center' });
    });
    return row;
  }));
  if (focusedId) [...gwRows.children].find((r) => r.dataset.accountId === focusedId)?.focus({ preventScroll: true });

  if (detail) {
    const meters = activeView.windows.map((win, i) => {
      const meter = renderAgPoolMeter(win || {}, labels[i]);
      if (!win) {
        const hint = activeView.data?.[i ? 'weekly' : 'fiveHour'] ? '等待刷新' : '等待用量页';
        meter.querySelector('.ag-meter-foot').replaceChildren(el('span', '', hint));
        meter.classList.add('gw-pending');
      }
      return meter;
    });
    detail.querySelector('.ag-pool-meters').replaceChildren(...meters);
    detail.dataset.view = key;
  }
}

function renderGeminiWindows(account) {
  const accountId = account?.id || 'default';
  const accountName = account?.name || '';
  const windows = (account?.windows || []).filter(Boolean);
  const section = geminiOfficialSection(account);
  if (!windows.length) return section;
  const writable = account.status === 'ok' && !account.stale;
  const ledger = el('div', 'gw-ledger');
  const action = (id, label, onClick) => {
    const button = cardAction(label, onClick, 'gw-action');
    button.dataset.googleKey = id;
    button.disabled = geminiSaving;
    return button;
  };
  const commonDay = windows.every(w => w.windowSeconds === 86400 && w.resetAt === windows[0].resetAt);
  const head = el('div', 'gw-heading');
  head.append(el('h4', '', commonDay ? '今日记账 · 本地参考' : '本地记账 · 参考额度'));
  if (commonDay) head.append(googleReset(windows[0].resetAt));
  ledger.append(head);
  const actions = { prompts: '+1 对话', deepResearch: '+1 研报', images: '+1 图像' };
  for (const win of windows) {
    const row = el('div', 'gw-window');
    const info = el('div', 'gw-info');
    const label = String(win.label || win.bucket || '网页额度');
    const used = clampQuotaPercent(win.usedPercent);
    const counts = Number.isFinite(win.usedCount) && Number.isFinite(win.limitCount);
    const summary = counts ? `${win.usedCount} / ${win.limitCount} 次` : `已用 ${googlePercent(used)}`;
    const line = el('div', 'gw-line');
    line.append(el('span', '', commonDay ? label.replace(/\s*·\s*今日$/, '') : label), el('strong', '', summary));
    if (counts) {
      if (used !== null) line.append(el('span', 'gw-percent', googlePercent(used)));
      line.append(el('span', 'gw-remaining', `剩余 ${Math.max(0, win.limitCount - win.usedCount)} 次`));
    }
    const bar = googleBar(used);
    bar.title = `已用 ${googlePercent(used)}`;
    info.append(line, bar);
    if (!commonDay) info.append(googleReset(win.resetAt));
    row.append(info);
    if (writable && Object.hasOwn(actions, win.bucket)) {
      row.append(action(win.bucket, actions[win.bucket], () => syncGeminiQuick({ [win.bucket]: 1, accountId })));
    }
    ledger.append(row);
  }
  if (writable) {
    const quick = el('div', 'gw-quick-bar');
    const today = account.today?.tokens;
    quick.append(el('span', '', today > 0 ? `今日已记 ${fmtTokens(today)} Token` : '今日未记 Token'));
    quick.append(action('tokens', '记 Token', () => openGeminiEntry(false, accountId, accountName)));
    quick.append(action('reset', '重置今日', () => openGeminiEntry(true, accountId, accountName)));
    ledger.append(quick);
  }
  const wrap = el('div', 'gw-windows');
  wrap.append(section, ledger);
  return wrap;
}


function renderCardWindows(provider) {
  if (provider.status === 'unsubscribed') return null;
  const windows = Array.isArray(provider.windows) ? provider.windows.filter(Boolean) : [];
  const groups = groupWindowsForDisplay(windows);
  const renderedKinds = [];
  for (const group of groups) if (group.kind) renderedKinds.push(group.kind);
  const expandKey = provider.id || provider.name || 'card';
  const expanded = Boolean(state.windowExpand && state.windowExpand.has(expandKey));
  const visible = expanded ? groups : groups.slice(0, WINDOW_VISIBLE_LIMIT);
  const hiddenCount = groups.length - visible.length;
  const body = el('div', 'card-body');
  if (provider.kind === 'opencode-go' && provider.subscription) body.classList.add('go-windows');
  else body.style.gap = '12px';
  for (const group of visible) {
    if (group.window.key === 'balance') body.append(renderBalance(group.window, provider));
    else if (provider.kind === 'opencode-go' && provider.subscription) body.append(renderGoWindow(group));
    else body.append(renderWindowGroup(group));
  }
  if (hiddenCount > 0 || expanded) {
    const toggle = el('button', 'btn ghost small window-toggle');
    toggle.type = 'button';
    toggle.textContent = expanded ? '收起多余窗口' : '展开全部 ' + groups.length + ' 个窗口';
    toggle.setAttribute('aria-expanded', expanded ? 'true' : 'false');
    toggle.addEventListener('click', () => {
      if (!state.windowExpand) state.windowExpand = new Set();
      if (state.windowExpand.has(expandKey)) state.windowExpand.delete(expandKey);
      else state.windowExpand.add(expandKey);
      render();
    });
    body.append(toggle);
  }
  if (provider.kind === 'codex') {
    const meta = planMetaOf(provider);
    const expected = expectedWindowKinds(meta, provider.plan);
    const missing = expected.filter((kind) => renderedKinds.indexOf(kind) === -1);
    if (missing.length && (provider.status === 'ok' || provider.status === 'stale')) {
      for (const kind of missing) {
        const node = cloneTemplate('tpl-window-missing');
        if (node) {
          node.dataset.kind = kind;
          const label = node.querySelector('.window-missing-label');
          if (label) label.textContent = windowKindLabelShort(kind);
          body.append(node);
        } else {
          body.append(el('div', 'note plan-window-hint', windowKindLabelShort(kind) + '：该计划未提供此窗口'));
        }
      }
    }
  }
  if (!windows.length && provider.status !== 'unconfigured') {
    body.append(el('div', 'note plan-window-hint', '额度接口未返回窗口数据（接口结构可能变化）'));
  }
  if (!body.childNodes.length) return null;
  return body;
}

/* ── 多号同登汇总（C3 codexSummary 优先，缺失时本地推导）───────────────── */
function codexProviders() {
  return ((state.data && state.data.providers) || []).filter((provider) => provider && provider.kind === 'codex');
}

function configCodexAccountByName(name) {
  const accounts = (state.config && state.config.providers && state.config.providers.codex && state.config.providers.codex.accounts) || [];
  const label = String(name || '').replace(/^Codex · /, '');
  return (
    accounts.find((account) => account && (account.name === label || account.displayName === label)) || null
  );
}

function summaryWindowList(provider) {
  return (Array.isArray(provider.windows) ? provider.windows : []).map((window) => ({
    key: window.key || windowKindOf(window) || 'window',
    kind: windowKindOf(window),
    label: windowDisplayLabel(window),
    usedPercent: window.usedPercent,
    resetAt: window.resetAt || null
  }));
}

/** C3 未落盘时：从 /api/quota providers 本地推导同登汇总（字段对齐 C3 契约）。 */
function deriveCodexSummary() {
  const accounts = codexProviders().map((provider) => {
    const meta = planMetaOf(provider);
    const name = String(provider.name || '').replace(/^Codex · /, '');
    const configAccount = configCodexAccountByName(name);
    return {
      id: provider.accountId || (configAccount && configAccount.accountId) || 'name:' + name,
      name,
      plan: provider.plan || (meta && meta.id) || '',
      planName: planDisplayName(meta, provider.plan),
      planMeta: meta,
      status: provider.status,
      updatedAt: provider.fetchedAt || provider.checkedAt || null,
      windows: summaryWindowList(provider)
    };
  });
  const active = accounts.filter((account) => account.status === 'ok' || account.status === 'stale').length;
  return { total: accounts.length, active, multi: active >= 2, accounts };
}

function statusLabel(status) {
  return { ok: '正常', error: '查询失败', unconfigured: '未配置', stale: '历史数据' }[status] || '未知状态';
}

function configCodexAccountById(id) {
  if (!id) return null;
  const accounts = (state.config && state.config.providers && state.config.providers.codex && state.config.providers.codex.accounts) || [];
  return accounts.find((account) => account && String(account.accountId || '') === String(id)) || null;
}

function accountRoleOf(account) {
  const configAccount = configCodexAccountById(account && account.id) || configCodexAccountByName(account && account.name);
  if (configAccount && configAccount.live === true) return { role: 'live', text: '当前登录' };
  const managed =
    configAccount &&
    (configAccount.managed === true || configAccount.kind === 'managed' || /codex-profiles/i.test(String(configAccount.authPath || '')));
  if (managed) return { role: 'managed', text: '设备码' };
  return { role: 'archived', text: '归档' };
}

/** 优先复用 U1 的 #accounts section；旧页面没有时动态建一个同结构容器。 */
function accountsSectionEl() {
  const existing = document.querySelector('#accounts');
  if (existing) return existing;
  const main = document.querySelector('main');
  if (!main) return null;
  const section = el('section', 'accounts');
  section.id = 'accounts';
  section.hidden = true;
  const head = el('div', 'usage-head');
  head.append(el('h2', '', '多号同登'));
  const meta = el('span', 'usage-updated');
  meta.id = 'accounts-meta';
  head.append(meta);
  const summary = el('div', 'accounts-summary');
  summary.id = 'accounts-summary';
  const list = el('div', 'accounts-list');
  list.id = 'accounts-list';
  section.append(head, summary, list);
  const cards = document.querySelector('#cards');
  if (cards && cards.parentNode === main) main.insertBefore(section, cards);
  else main.append(section);
  return section;
}

function summaryMainWindow(account) {
  const windows = Array.isArray(account.windows) ? account.windows : [];
  return windows.find((window) => window.kind === 'session') || windows[0] || null;
}

function summaryUsedPercent(account) {
  const main = summaryMainWindow(account);
  if (!main || main.usedPercent === null || main.usedPercent === undefined) return -1;
  const used = Number(main.usedPercent);
  return Number.isFinite(used) ? used : -1;
}

function summaryAccountSort(a, b) {
  const rank = (account) => (account.status === 'ok' ? 0 : account.status === 'stale' ? 1 : account.status === 'unconfigured' ? 3 : 2);
  const diff = rank(a) - rank(b);
  if (diff !== 0) return diff;
  return summaryUsedPercent(b) - summaryUsedPercent(a);
}

function summaryTotalsText(accounts) {
  const values = accounts
    .map((account) => ({ name: account.name || '', used: summaryUsedPercent(account) }))
    .filter((item) => item.used >= 0);
  if (!values.length) return '';
  const avg = values.reduce((sum, item) => sum + item.used, 0) / values.length;
  const top = values.slice().sort((a, b) => b.used - a.used)[0];
  return '平均已用 ' + fmtPercent(avg) + ' · 最高 ' + fmtPercent(top.used) + (top.name ? '（' + top.name + '）' : '');
}

function renderAccountSummaryRow(account) {
  let row = cloneTemplate('tpl-account-row');
  if (!row) {
    row = el('div', 'account-card');
    const main = el('div', 'account-card-main');
    const head = el('div', 'account-card-head');
    head.append(el('span', 'account-role'), el('span', 'account-card-name'), el('span', 'plan-chip'));
    const sub = el('div', 'account-card-sub');
    main.append(head, sub);
    const windows = el('div', 'account-windows');
    const foot = el('div', 'account-card-foot');
    foot.append(el('span', 'account-tokens'), el('span', 'account-share'));
    row.append(main, windows, foot);
  }
  if (account.status) row.dataset.status = account.status;

  const roleEl = row.querySelector('.account-role');
  if (roleEl) {
    const role = accountRoleOf(account);
    roleEl.dataset.role = role.role;
    roleEl.textContent = role.text;
  }
  const nameEl = row.querySelector('.account-card-name');
  if (nameEl) setDisplayText(nameEl, disambiguateAccountName(account.name, account.id), DISPLAY_NAME_LIMIT);

  const chip = row.querySelector('.plan-chip');
  if (chip) {
    const meta = planMetaOf(account);
    const plan = account.plan || (meta && meta.id) || '';
    const planName = account.planName || planDisplayName(meta, plan);
    setDisplayText(chip, planName || '', PLAN_NAME_LIMIT);
    chip.dataset.plan = String((meta && meta.id) || plan || '').toLowerCase() || 'unknown';
    chip.dataset.tier = String((meta && meta.tier) || 'unknown');
    chip.title = (meta && meta.note) || (planName ? '计划：' + planName : '按接口实际窗口显示');
  }

  const sub = row.querySelector('.account-card-sub');
  if (sub) {
    const bits = [statusLabel(account.status)];
    const mainWindow = summaryMainWindow(account);
    if (mainWindow && mainWindow.usedPercent !== null && mainWindow.usedPercent !== undefined) {
      const used = clampQuotaPercent(mainWindow.usedPercent);
      if (used !== null) bits.push('主窗口已用 ' + fmtQuotaPercent(used));
    }
    sub.textContent = bits.join(' · ');
  }

  const windowsEl = row.querySelector('.account-windows');
  if (windowsEl) {
    windowsEl.replaceChildren();
    const windows = Array.isArray(account.windows) ? account.windows : [];
    const groups = groupWindowsForDisplay(windows);
    const visible = groups.slice(0, WINDOW_VISIBLE_LIMIT);
    for (const group of visible) windowsEl.append(renderWindowGroup(group));
    if (groups.length > visible.length) {
      windowsEl.append(el('div', 'account-window-more', '另有 ' + (groups.length - visible.length) + ' 个窗口未展开'));
    }
    if (!windows.length) windowsEl.append(el('div', 'window-missing-text', '未返回窗口数据'));
  }

  const tokensEl = row.querySelector('.account-tokens');
  if (tokensEl) setDisplayText(tokensEl, account.planName ? '计划 ' + account.planName : '', DISPLAY_NAME_LIMIT);
  const shareEl = row.querySelector('.account-share');
  if (shareEl && account.updatedAt) {
    shareEl.textContent = '更新于 ' + fmtAgo(account.updatedAt);
    shareEl.dataset.ago = account.updatedAt;
  }
  return row;
}

function renderAccountsSummary() {
  const section = accountsSectionEl();
  if (!section) return;
  const summary = (state.data && (state.data.codexSummary || state.data.accountsSummary)) || deriveCodexSummary();
  const accounts = summary && Array.isArray(summary.accounts) ? summary.accounts.filter(Boolean) : [];
  const list = document.querySelector('#accounts-list');
  const meta = document.querySelector('#accounts-meta');
  const summaryEl = document.querySelector('#accounts-summary');
  if (accounts.length < 2) {
    section.hidden = true;
    if (list) list.replaceChildren();
    if (summaryEl) summaryEl.textContent = '';
    if (meta) meta.textContent = '';
    return;
  }
  section.hidden = false;
  const active = Number.isFinite(Number(summary.active))
    ? Number(summary.active)
    : accounts.filter((account) => account.status === 'ok' || account.status === 'stale').length;
  if (meta) meta.textContent = '共 ' + accounts.length + ' 个账号 · ' + active + ' 个可查询' + (summary.multi ? ' · 同登中' : '');
  if (summaryEl) summaryEl.textContent = summaryTotalsText(accounts);
  if (list) {
    list.replaceChildren();
    accounts.slice().sort(summaryAccountSort).forEach((account) => list.append(renderAccountSummaryRow(account)));
  }
}

function updateTimers() {
  updateDeviceLoginCountdown();
  updateGeminiOfficial();
  for (const node of document.querySelectorAll('[data-reset]')) {
    node.textContent = fmtReset(node.dataset.reset);
  }
  for (const node of document.querySelectorAll('[data-ago]')) {
    node.textContent = `更新于 ${fmtAgo(node.dataset.ago)}`;
  }
  if (state.data && state.auto !== false) {
    const remaining = Math.max(0, Math.ceil((state.nextAt - Date.now()) / 1000));
    countdownEl.textContent = remaining ? `${remaining}s 后刷新` : '即将刷新';
  } else {
    countdownEl.textContent = '';
  }
}

function showBanner(message) {
  bannerEl.textContent = message;
  bannerEl.hidden = false;
}

function hideBanner() {
  bannerEl.hidden = true;
}

function setLoading(loading) {
  state.loading = loading;
  refreshBtn.disabled = loading;
  const label = refreshBtn.querySelector('span');
  if (label) label.textContent = loading ? '刷新中…' : '刷新';
  else refreshBtn.textContent = loading ? '刷新中…' : '刷新';
}

/** Lucide 图标：把 <i data-lucide="x"> 替换成内联 SVG（本地 vendor，无外部请求）。 */
function renderIcons() {
  const lucide = typeof window !== 'undefined' ? window.lucide : undefined;
  if (lucide && typeof lucide.createIcons === 'function') {
    try {
      lucide.createIcons({ attrs: { 'stroke-width': 1.8 } });
    } catch {
      /* 图标失败不影响功能 */
    }
  }
}

export async function load(force = false) {
  const initial = !state.data;
  setLoading(true);
  try {
    const data = await api(`/api/quota${force ? '?refresh=1' : ''}`);
    state.data = data;
    geminiLoadFailed = false;
    renderGoGlance(data.providers || []);
    renderAntigravityGlance(data.providers || []);
    renderCodexGlance(data.providers || []);
    renderOtherGlance(data.providers || []);
    state.nextAt = Date.now() + refreshDelayMs(data);
    updatedEl.textContent = `更新于 ${fmtClock(data.generatedAt)}`;
    hideBanner();
    render();
    updateGeminiOfficial();
    // 后台标签页不触发 usage / daily / model-usage 重接口；手动刷新与首屏加载保持原行为。
    if (force || initial || !pageHidden()) {
      loadUsage(force);
      loadDaily(force);
      loadGoModelUsage(force);
    }
  } catch (err) {
    // 失败后也按 refreshSeconds 退避，避免每秒重试形成请求风暴。
    state.nextAt = Date.now() + refreshDelayMs(state.data);
    renderGoGlance(state.data?.providers || [], true);
    renderAntigravityGlance(state.data?.providers || [], true);
    renderCodexGlance(state.data?.providers || [], true);
    renderOtherGlance(state.data?.providers || [], true);
    geminiLoadFailed = true;
    updateGeminiOfficial();
    showBanner(`刷新失败：${err.message}`);
  } finally {
    setLoading(false);
  }
}


// ── 首次使用引导 ───────────────────────────────────────────────
const onboardingEl = document.querySelector('#onboarding');
const obSlides = onboardingEl ? [...onboardingEl.querySelectorAll('.ob-slide')] : [];
const obStepLabel = document.querySelector('#ob-step-label');
const obDots = document.querySelector('#ob-dots');
const obPrev = document.querySelector('#ob-prev');
const obNext = document.querySelector('#ob-next');
const obSkip = document.querySelector('#ob-skip');
let obIndex = 0;
let obSelectedPanel = null;
let obReturnFocus = null;
const obProgressBar = document.querySelector('#ob-progress-bar');
const reduceMotion = typeof window !== 'undefined' && window.matchMedia
  ? window.matchMedia('(prefers-reduced-motion: reduce)')
  : null;

const obNameInput = document.querySelector('#ob-name');
const obTypedName = document.querySelector('#ob-typed-name');

async function saveObName() {
  if (!obNameInput) return;
  const value = obNameInput.value.trim().slice(0, 40);
  if (!value) return;
  if (titleEl && titleEl.textContent === value) return;
  try {
    await saveSettings({ title: value });
  } catch {
    /* 保存失败不阻断引导 */
  }
}

if (obNameInput) {
  obNameInput.addEventListener('input', () => {
    if (obTypedName) obTypedName.textContent = obNameInput.value.trim() || '我的额度面板';
  });
}

function animateObCounter() {
  const el = document.querySelector('#obv-count');
  if (!el) return;
  const target = 38.64;
  if (reduceMotion && reduceMotion.matches) {
    el.textContent = target.toFixed(2);
    return;
  }
  const started = performance.now();
  const duration = 900;
  el.textContent = '0.00';
  const tick = (now) => {
    const t = Math.min(1, (now - started) / duration);
    const eased = 1 - Math.pow(1 - t, 3);
    el.textContent = (target * eased).toFixed(2);
    if (t < 1) requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}

function renderOnboarding() {
  if (!onboardingEl) return;
  obSlides.forEach((slide, index) => {
    slide.hidden = index !== obIndex;
    slide.classList.remove('is-active');
  });
  const active = obSlides[obIndex];
  if (active) {
    const heading = active.querySelector('h2');
    if (heading?.id) onboardingEl.querySelector('[role=dialog]')?.setAttribute('aria-labelledby', heading.id);
    active.querySelectorAll('.ob-list li').forEach((item, index) => {
      item.style.setProperty('--i', String(index));
    });
    void active.offsetWidth; // 强制回流，让入场动画每次都播
    active.classList.add('is-active');

  }
  if (obProgressBar) {
    obProgressBar.style.width = `${((obIndex + 1) / Math.max(1, obSlides.length)) * 100}%`;
  }
  if (obStepLabel) {
    obStepLabel.textContent = `${String(obIndex + 1).padStart(2, '0')} / ${String(obSlides.length).padStart(2, '0')}`;
  }
  if (obDots) {
    obDots.replaceChildren();
    obSlides.forEach((_, index) => {
      const dot = document.createElement('span');
      dot.className = 'ob-dot' + (index === obIndex ? ' active' : '');
      obDots.append(dot);
    });
  }
  if (obPrev) obPrev.hidden = obIndex === 0;
  if (obNext) obNext.textContent = obIndex === obSlides.length - 1 ? '开始使用' : '下一步';
}

function openOnboarding() {
  if (!onboardingEl) return;
  obIndex = 0;
  obSelectedPanel = null;
  obReturnFocus = document.activeElement;
  onboardingEl.querySelectorAll('[data-ob-panel]').forEach((button) => button.setAttribute('aria-pressed', 'false'));
  if (obNameInput) {
    const current = (state.config && state.config.settings && state.config.settings.title) || (titleEl ? titleEl.textContent : '');
    obNameInput.value = current && current !== 'Token 使用情况' ? current : '';
    if (obTypedName) obTypedName.textContent = obNameInput.value || '我的额度面板';
  }
  renderOnboarding();
  onboardingEl.hidden = false;
  document.body.style.overflow = 'hidden';
  obNext?.focus({ preventScroll: true });
}

async function closeOnboarding(completed) {
  if (!onboardingEl) return;
  await saveObName();
  onboardingEl.hidden = true;
  document.body.style.overflow = '';
  if (obReturnFocus && typeof obReturnFocus.focus === 'function') obReturnFocus.focus({ preventScroll: true });
  try {
    localStorage.setItem('qb-onboarding-done', '1');
  } catch {
    /* 隐私模式忽略 */
  }
  if (completed) {
    try {
      await saveSettings({ onboardingDone: true });
    } catch {
      /* 服务端记录失败也不影响使用 */
    }
  }
}

if (onboardingEl) {
  renderOnboarding();
  onboardingEl.querySelectorAll('[data-ob-panel]').forEach((button) => {
    button.addEventListener('click', () => {
      obSelectedPanel = button.dataset.obPanel;
      onboardingEl.querySelectorAll('[data-ob-panel]').forEach((item) => item.setAttribute('aria-pressed', String(item === button)));
    });
  });
  obNext?.addEventListener('click', async () => {
    if (obIndex === 0) await saveObName();
    if (obIndex >= obSlides.length - 1) {
      await closeOnboarding(true);
      if (obSelectedPanel) navigateDashboard(obSelectedPanel);
    }
    else { obIndex += 1; renderOnboarding(); }
  });
  obPrev?.addEventListener('click', () => {
    if (obIndex > 0) { obIndex -= 1; renderOnboarding(); }
  });
  obSkip?.addEventListener('click', async () => { await saveObName(); closeOnboarding(true); });
  onboardingEl.addEventListener('click', (event) => {
    if (event.target === onboardingEl) closeOnboarding(true);
  });
  document.addEventListener('keydown', (event) => {
    if (onboardingEl.hidden) return;
    if (event.key === 'Escape') { closeOnboarding(true); return; }
    if (event.key === 'Tab') {
      const items = [...onboardingEl.querySelectorAll('button, input, select, textarea, a[href]')].filter((el) => !el.disabled && el.offsetParent !== null);
      if (items.length && event.shiftKey && document.activeElement === items[0]) { event.preventDefault(); items[items.length - 1].focus(); }
      else if (items.length && !event.shiftKey && document.activeElement === items[items.length - 1]) { event.preventDefault(); items[0].focus(); }
      return;
    }
    if (/^(INPUT|TEXTAREA|SELECT)$/.test(event.target.tagName)) return;
    if (event.key === 'ArrowRight') obNext?.click();
    if (event.key === 'ArrowLeft' && !obPrev?.hidden) obPrev?.click();
  });
  document.querySelector('#reopen-onboarding')?.addEventListener('click', openOnboarding);
}

let onboardingShown = false;
function maybeShowOnboarding(settings) {
  if (onboardingShown || !onboardingEl) return;
  let localDone = false;
  try {
    localDone = localStorage.getItem('qb-onboarding-done') === '1';
  } catch {
    /* 隐私模式忽略 */
  }
  const serverDone = Boolean(settings && settings.onboardingDone);
  onboardingShown = true;
  if (!serverDone && !localDone) setTimeout(openOnboarding, reduceMotion?.matches ? 50 : 1250);
}

// ── 标题 / 副标题：可重命名并持久化到 config.json ──────────────
const titleEl = document.querySelector('#app-title');
const subEl = document.querySelector('#app-sub');
const titleEditEl = document.querySelector('#title-edit');

function applySettings(settings) {
  if (!settings) return;
  if (typeof settings.title === 'string' && settings.title) {
    if (titleEl) titleEl.textContent = settings.title;
    document.title = settings.title;
  }
  if (typeof settings.subtitle === 'string' && subEl) subEl.textContent = settings.subtitle;
}

async function saveSettings(patch) {
  const result = await api('/api/settings', { method: 'POST', body: patch });
  if (result && result.settings) {
    applySettings(result.settings);
    if (state.config) state.config.settings = result.settings;
  }
  return result;
}

function startTitleEdit() {
  if (!titleEl || !titleEl.isConnected) return;
  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'title-input';
  input.maxLength = 40;
  input.value = titleEl.textContent || '';
  titleEl.replaceWith(input);
  input.focus();
  input.select();
  let done = false;
  const finish = async (commit) => {
    if (done) return;
    done = true;
    const next = input.value.trim().slice(0, 40) || 'Token 使用情况';
    const h1 = document.createElement('h1');
    h1.id = 'app-title';
    if (commit && next !== (titleEl ? titleEl.textContent : '')) h1.textContent = next;
    else h1.textContent = titleEl ? titleEl.textContent : 'Token 使用情况';
    input.replaceWith(h1);
    if (commit) {
      try {
        await saveSettings({ title: next });
      } catch (err) {
        showBanner(`改名失败：${err.message}`);
      }
    }
  };
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') finish(true);
    if (event.key === 'Escape') finish(false);
  });
  input.addEventListener('blur', () => finish(true));
}

if (titleEditEl) titleEditEl.addEventListener('click', startTitleEdit);

async function loadConfig() {
  try {
    const config = await api('/api/config');
    state.config = config;
    applySettings(config.settings);
    maybeShowOnboarding(config.settings);
    if (config.paths && config.paths.dataDir) dataDirEl.textContent = shortenDisplayPath(config.paths.dataDir);
    renderCodexAccounts((config.providers && config.providers.codex && config.providers.codex.accounts) || []);
    renderGoSubscriptions(
      (config.providers && config.providers.opencodeGo && config.providers.opencodeGo.subscriptions) || []
    );
    renderDeepseekSettings(config.providers?.deepseekPlatform);
    renderAntigravitySettings(config.providers && config.providers.antigravity);
    renderGeminiWebSettings(config.providers && config.providers.geminiWeb);
    if (state.data) {
      renderAccountsSummary();
      renderGoTrends();
    }
  } catch {
    /* 配置读取失败不影响主面板 */
  }
}

function renderCodexAccounts(accounts) {
  codexList.replaceChildren();
  if (!accounts.length) {
    codexList.append(el('div', 'account-row', '还没有配置 Codex 账户'));
    return;
  }
  for (const account of accounts) {
    const row = el('div', 'account-row');
    const main = el('div', 'account-main');
    const accountNameEl = el('div', 'account-name');
    setDisplayText(accountNameEl, account.displayName || account.name || 'Codex 账户', DISPLAY_NAME_LIMIT);
    main.append(accountNameEl);
    main.append(el('div', 'account-path', shortenDisplayPath(account.authPath || '')));
    if (account.codexHome) main.append(el('div', 'account-path', 'CODEX_HOME：' + shortenDisplayPath(account.codexHome)));
    const managed = account.managed === true || /codex-profiles/i.test(account.authPath || '');
    const actions = el('div', 'account-actions');
    if (managed) actions.append(el('span', 'tag managed', account.autoRefresh === false ? '设备码 · 续期已关' : '设备码 · 自动续期'));
    actions.append(el('span', `tag ${account.valid ? 'ok' : 'bad'}`, account.valid ? '登录态正常' : '文件不可用'));
    actions.append(
      cardAction('改名', async () => {
        const name = window.prompt(`给「${account.name}」起个新名字`, account.name);
        if (!name || !name.trim()) return;
        try {
          if (account.live) {
            await api('/api/codex/live', { method: 'PUT', body: { name: name.trim() } });
          } else {
            await api(`/api/codex/accounts/${encodeURIComponent(account.id)}`, {
              method: 'PUT',
              body: { name: name.trim() }
            });
          }
          await loadConfig();
          await load(true);
        } catch (err) {
          showBanner(`改名失败：${err.message}`);
        }
      }, 'btn small')
    );
    if (account.live) {
      actions.append(el('span', 'tag', '自动归档'));
    } else {
      actions.append(
        cardAction('删除', async () => {
          if (!window.confirm(`删除 Codex 归档账户「${account.name}」？`)) return;
          try {
            await api(`/api/codex/accounts/${encodeURIComponent(account.id)}`, { method: 'DELETE' });
            await loadConfig();
            await load(true);
          } catch (err) {
            showBanner(`删除失败：${err.message}`);
          }
        }, 'btn small')
      );
    }
    row.append(main, actions);
    codexList.append(row);
  }
}

// ── 设备码登录（第二个账号）：状态机 UI ──────────────────────────────
function setDeviceLoginState(text, tone) {
  deviceLoginState.textContent = text || '';
  deviceLoginState.className = 'device-login-state' + (tone ? ' ' + tone : '');
}

function updateDeviceLoginCountdown() {
  if (!deviceLoginCountdown) return;
  const iso = deviceLoginCountdown.dataset.deviceExpires;
  if (!iso) {
    deviceLoginCountdown.textContent = '';
    return;
  }
  const remain = new Date(iso).getTime() - Date.now();
  if (!Number.isFinite(remain)) {
    deviceLoginCountdown.textContent = '';
    return;
  }
  if (remain <= 0) {
    deviceLoginCountdown.textContent = '设备码已过期，等待服务端确认…';
    return;
  }
  const total = Math.ceil(remain / 1000);
  const minutes = Math.floor(total / 60);
  const seconds = String(total % 60).padStart(2, '0');
  deviceLoginCountdown.textContent = '剩 ' + minutes + ':' + seconds;
}

function renderDeviceLogin(session) {
  deviceLoginSession = session || null;
  const active = Boolean(session && (session.status === 'starting' || session.status === 'waiting'));
  deviceLoginBody.hidden = !session;
  deviceLoginDevice.hidden = !(session && session.url && session.code);
  deviceLoginCancel.hidden = !active;
  deviceLoginStart.disabled = active;
  if (!session) {
    delete deviceLoginCountdown.dataset.deviceExpires;
    updateDeviceLoginCountdown();
    setDeviceLoginState('', '');
    return;
  }
  if (session.status === 'waiting') {
    setDeviceLoginState('在浏览器打开下面的链接登录，输入一次性码；成功后本页会自动刷新。', '');
  } else if (session.status === 'success') {
    const name = session.account && session.account.name ? '「' + session.account.name + '」' : '';
    const fallback = session.duplicate ? '该账号已经在面板里，未重复添加' : '已添加' + name + '，正在刷新额度…';
    setDeviceLoginState(session.hint || fallback, 'ok');
  } else if (session.status === 'failed') {
    setDeviceLoginState(session.error || session.hint || '登录失败，请重试', 'err');
  } else if (session.status === 'expired') {
    setDeviceLoginState(session.error || '设备码已过期，请重新获取', 'err');
  } else if (session.status === 'cancelled') {
    setDeviceLoginState(session.hint || '已取消', '');
  } else {
    setDeviceLoginState('正在启动 codex.exe 并获取设备码…（约 2 秒）', '');
  }
  if (session.url) {
    deviceLoginLink.href = session.url;
    deviceLoginLink.textContent = session.url;
  }
  if (session.code) deviceLoginCode.textContent = session.code;
  if (session.expiresAt) deviceLoginCountdown.dataset.deviceExpires = session.expiresAt;
  else delete deviceLoginCountdown.dataset.deviceExpires;
  updateDeviceLoginCountdown();
}

function stopDeviceLoginPolling() {
  if (deviceLoginTimer) clearTimeout(deviceLoginTimer);
  deviceLoginTimer = null;
}

function scheduleDeviceLoginPoll(delay) {
  stopDeviceLoginPolling();
  deviceLoginTimer = setTimeout(pollDeviceLogin, delay || 1000);
}

async function pollDeviceLogin() {
  try {
    const data = await api(DEVICE_LOGIN_PATH);
    const session = data && data.session ? data.session : null;
    renderDeviceLogin(session);
    if (!session) return;
    if (DEVICE_LOGIN_TERMINAL.indexOf(session.status) > -1) {
      if (session.status === 'success') {
        await loadConfig();
        await load(true);
        setTimeout(() => {
          if (!deviceLoginSession || DEVICE_LOGIN_TERMINAL.indexOf(deviceLoginSession.status) > -1) renderDeviceLogin(null);
        }, 6000);
      }
      return;
    }
    scheduleDeviceLoginPoll(1000);
  } catch (err) {
    setDeviceLoginState('查询登录状态失败：' + err.message, 'err');
    scheduleDeviceLoginPoll(3000);
  }
}

async function startDeviceLogin() {
  stopDeviceLoginPolling();
  renderDeviceLogin({ status: 'starting', url: null, code: null, expiresAt: null });
  deviceLoginStart.disabled = true;
  try {
    const body = deviceLoginName && deviceLoginName.value.trim() ? { name: deviceLoginName.value.trim() } : {};
    const data = await api(DEVICE_LOGIN_PATH, { method: 'POST', body });
    renderDeviceLogin(data.session || null);
    scheduleDeviceLoginPoll(1000);
  } catch (err) {
    deviceLoginStart.disabled = false;
    setDeviceLoginState('启动失败：' + err.message, 'err');
  }
}

async function cancelDeviceLogin() {
  stopDeviceLoginPolling();
  try {
    const data = await api(DEVICE_LOGIN_PATH, { method: 'DELETE' });
    renderDeviceLogin(data.session || null);
  } catch (err) {
    if (String(err.message || '').indexOf('没有进行中') > -1) renderDeviceLogin(null);
    else setDeviceLoginState('取消失败：' + err.message, 'err');
  }
}

async function copyDeviceLoginCode() {
  const code = deviceLoginCode.textContent || '';
  if (!code) return;
  try {
    await navigator.clipboard.writeText(code);
    deviceLoginCopy.textContent = '已复制';
  } catch {
    window.prompt('复制设备码', code);
  }
  setTimeout(() => {
    deviceLoginCopy.textContent = '复制';
  }, 1500);
}

async function resumeDeviceLogin() {
  try {
    const data = await api(DEVICE_LOGIN_PATH);
    const session = data && data.session ? data.session : null;
    if (!session) return;
    renderDeviceLogin(session);
    if (DEVICE_LOGIN_TERMINAL.indexOf(session.status) === -1) scheduleDeviceLoginPoll(1000);
  } catch {
    /* 页面刚打开，失败不影响主面板 */
  }
}

function renderGoSubscriptions(subscriptions) {
  goList.replaceChildren();
  if (!subscriptions.length) {
    goList.append(el('div', 'account-row', '还没有配置 OpenCode Go 订阅，用下面表单添加'));
    return;
  }
  for (const sub of subscriptions) {
    const row = el('div', 'account-row');
    const main = el('div', 'account-main');
    main.append(el('div', 'account-name', sub.name || sub.id));
    main.append(el('div', 'account-path', `路由 ${sub.provider} · ${sub.keyRef || '无凭据引用'}`));
    const actions = el('div', 'account-actions');
    actions.append(el('span', `tag ${sub.hasKey ? 'ok' : 'bad'}`, sub.hasKey ? 'Key 已配置' : '缺少 Key'));
    actions.append(
      cardAction('改名', async () => {
        const name = window.prompt(`给「${sub.name}」起个新名字`, sub.name);
        if (!name || !name.trim()) return;
        try {
          await api(`/api/opencode-go/subscriptions/${encodeURIComponent(sub.id)}`, {
            method: 'PUT',
            body: { name: name.trim() }
          });
          await loadConfig();
          await load(true);
        } catch (err) {
          showBanner(`改名失败：${err.message}`);
        }
      }, 'btn small')
    );
    actions.append(
      cardAction('换 Key', async () => {
        const key = window.prompt(`粘贴「${sub.name}」的新 Go Key（oc_sk_…）`);
        if (!key || !key.trim()) return;
        if (!GO_KEY_PATTERN.test(key.trim())) {
          showBanner(GO_KEY_HINT);
          return;
        }
        try {
          await api(`/api/opencode-go/subscriptions/${encodeURIComponent(sub.id)}`, {
            method: 'PUT',
            body: { key: key.trim() }
          });
          clearGoEstimate(sub);
          await loadConfig();
          await load(true);
        } catch (err) {
          showBanner(`换 Key 失败：${err.message}`);
        }
      }, 'btn small')
    );
    actions.append(
      cardAction('删除', async () => {
        if (!window.confirm(`删除订阅「${sub.name}」？会同时清掉它保存的 Key。`)) return;
        try {
          await api(`/api/opencode-go/subscriptions/${encodeURIComponent(sub.id)}`, { method: 'DELETE' });
          clearGoEstimate(sub);
          await loadConfig();
          await load(true);
        } catch (err) {
          showBanner(`删除失败：${err.message}`);
        }
      }, 'btn small')
    );
    row.append(main, actions);
    goList.append(row);
  }
}

function renderCodexCandidates(candidates) {
  codexCandidates.replaceChildren();
  if (!candidates.length) {
    codexCandidates.append(el('div', 'note', '没有发现新的 Codex 登录态文件；已知路径可以直接填到上面添加。'));
    return;
  }
  for (const candidate of candidates) {
    const row = el('div', 'account-row');
    const main = el('div', 'account-main');
    main.append(el('div', 'account-name', candidate.nameGuess || 'Codex 账户'));
    main.append(el('div', 'account-path', shortenDisplayPath(candidate.path)));
    const actions = el('div', 'account-actions');
    actions.append(el('span', 'tag ok', '登录态正常'));
    actions.append(
      cardAction('添加', async () => {
        try {
          await api('/api/codex/accounts', {
            method: 'POST',
            body: { name: candidate.nameGuess, authPath: candidate.path }
          });
          codexResult.className = 'form-result ok';
          codexResult.textContent = '已添加，正在刷新…';
          codexCandidates.replaceChildren();
          await loadConfig();
          await load(true);
        } catch (err) {
          codexResult.className = 'form-result err';
          codexResult.textContent = `添加失败：${err.message}`;
        }
      }, 'btn small primary')
    );
    row.append(main, actions);
    codexCandidates.append(row);
  }
}

codexForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  const form = new FormData(codexForm);
  const payload = {
    name: String(form.get('name') || '').trim(),
    authPath: String(form.get('authPath') || '').trim(),
    authJson: String(form.get('authJson') || '').trim()
  };
  if (!payload.authPath && !payload.authJson) {
    codexResult.className = 'form-result err';
    codexResult.textContent = '请填写 auth.json 路径，或粘贴其内容';
    return;
  }
  codexResult.className = 'form-result';
  codexResult.textContent = '添加中…';
  try {
    await api('/api/codex/accounts', { method: 'POST', body: payload });
    codexResult.className = 'form-result ok';
    codexResult.textContent = '已添加，正在查询…';
    codexForm.reset();
    codexCandidates.replaceChildren();
    await loadConfig();
    await load(true);
    codexResult.textContent = '已添加并完成查询';
  } catch (err) {
    codexResult.className = 'form-result err';
    codexResult.textContent = `添加失败：${err.message}`;
  }
});

codexScan.addEventListener('click', async () => {
  codexResult.className = 'form-result';
  codexResult.textContent = '扫描中…';
  try {
    const data = await api('/api/codex/scan');
    renderCodexCandidates(data.candidates || []);
    codexResult.textContent = `发现 ${(data.candidates || []).length} 个候选账户`;
  } catch (err) {
    codexResult.className = 'form-result err';
    codexResult.textContent = `扫描失败：${err.message}`;
  }
});

deviceLoginStart.addEventListener('click', startDeviceLogin);
deviceLoginCancel.addEventListener('click', cancelDeviceLogin);
deviceLoginCopy.addEventListener('click', copyDeviceLoginCode);

function toggleNewapiFields() {
  const type = relayType.value;
  rowNewapi.style.display = type === 'newapi-account' || type === 'newapi-token' ? '' : 'none';
  if (type !== 'newapi-account') {
    addForm.elements.userId.value = '';
  }
}

addForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  const form = new FormData(addForm);
  const payload = {
    name: String(form.get('name') || '').trim(),
    type: String(form.get('type') || ''),
    baseUrl: String(form.get('baseUrl') || '').trim(),
    userId: String(form.get('userId') || '').trim(),
    token: String(form.get('token') || '').trim(),
    quotaPerUsd: Number(form.get('quotaPerUsd')) || undefined
  };
  const submit = addForm.querySelector('button[type="submit"]');
  submit.disabled = true;
  addResult.className = 'form-result';
  addResult.textContent = '保存中…';
  try {
    await api('/api/relays', { method: 'POST', body: payload });
    addResult.className = 'form-result ok';
    addResult.textContent = '已保存，正在查询…';
    addForm.reset();
    relayType.value = 'newapi-account';
    toggleNewapiFields();
    await load(true);
    addResult.textContent = '已添加并完成查询';
  } catch (err) {
    addResult.className = 'form-result err';
    addResult.textContent = `添加失败：${err.message}`;
  } finally {
    submit.disabled = false;
  }
});

relayType.addEventListener('change', toggleNewapiFields);

goForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  const form = new FormData(goForm);
  const key = String(form.get('key') || '').trim();
  const name = String(form.get('name') || '').trim() || 'OpenCode Go';
  const provider = String(form.get('provider') || '').trim() || 'opencode-go2';
  if (!key) {
    goResult.className = 'form-result err';
    goResult.textContent = '请填写 Go API Key（oc_sk_…）';
    return;
  }
  if (!GO_KEY_PATTERN.test(key)) {
    goResult.className = 'form-result err';
    goResult.textContent = GO_KEY_HINT;
    return;
  }
  goResult.className = 'form-result';
  goResult.textContent = '添加中…';
  try {
    await api('/api/opencode-go/subscriptions', { method: 'POST', body: { name, provider, key } });
    goResult.className = 'form-result ok';
    goResult.textContent = '已添加，正在查询额度…';
    goForm.reset();
    await loadConfig();
    await load(true);
    goResult.textContent = '订阅已添加并完成查询';
  } catch (err) {
    goResult.className = 'form-result err';
    goResult.textContent = `添加失败：${err.message}`;
  }
});

function renderDeepseekSettings(config) {
  const status = document.querySelector('#deepseek-login-status');
  const ready = Array.isArray(config?.accounts);
  status.textContent = !ready ? '请停止并重新启动额度一念，以启用双账户。'
    : !config.enabled ? 'DeepSeek 平台同步已关闭' : '';
  status.hidden = !status.textContent;
  document.querySelector('#import-form option[value="deepseekSecond"]').disabled = !ready;
  for (const form of deepseekForms) {
    const account = config?.accounts?.find(a => a.id === form.dataset.dsAccount);
    const disabled = !account || !config.enabled || account.fromEnv || form.dataset.busy === '1';
    if (account) {
      form.querySelector('.ds-account-name').textContent = account.name;
      form.elements.token.placeholder = account.name + '的 userToken';
      const channel = account.id === 'primary' ? 'deepseek' : 'deepseekSecond';
      document.querySelector('#import-form option[value="' + channel + '"]').textContent = 'DeepSeek · ' + account.name;
    }
    form.querySelector('.ds-login-state').textContent = !account ? '等待服务更新' : account.fromEnv ? '由环境变量配置'
      : account.hasToken ? '已保存登录态' : '未设置登录态';
    form.elements.token.disabled = disabled;
    const submit = form.querySelector('[type="submit"]');
    submit.disabled = disabled;
    submit.textContent = account?.hasToken ? '更新并同步' : '保存并同步';
    if (account) submit.setAttribute('aria-label', submit.textContent + ' · ' + account.name);
    form.querySelector('[type="button"]').disabled = disabled || !account.hasToken;
  }
}

async function updateDeepseekLogin(form, clear) {
  const id = form.dataset.dsAccount;
  const account = state.config?.providers?.deepseekPlatform?.accounts?.find(a => a.id === id);
  if (!account || form.dataset.busy === '1') return;
  if (clear && !window.confirm('清除「' + account.name + '」的登录态？已登记的用量将保留。')) return;
  const result = form.querySelector('.form-result');
  const token = form.elements.token.value.trim();
  result.className = 'form-result';
  result.textContent = clear ? '正在清除…' : '正在验证平台用量…';
  form.dataset.busy = '1';
  renderDeepseekSettings(state.config.providers.deepseekPlatform);
  try {
    const response = await api('/api/deepseek-platform-token/' + id, clear
      ? { method: 'DELETE' } : { method: 'PUT', body: { token } });
    form.reset();
    account.hasToken = !clear;
    result.className = 'form-result ' + (response.warning ? 'err' : 'ok');
    result.textContent = response.warning || (clear ? '已清除登录态，历史保留' : '已验证登录态并同步用量');
    await Promise.all([loadConfig(), load(true)]);
  } catch (err) {
    result.className = 'form-result err';
    result.textContent = err.message;
  } finally {
    delete form.dataset.busy;
    renderDeepseekSettings(state.config.providers.deepseekPlatform);
  }
}

for (const form of deepseekForms) {
  form.addEventListener('submit', event => {
    event.preventDefault();
    updateDeepseekLogin(form, false);
  });
  form.querySelector('[type="button"]').addEventListener('click', () => updateDeepseekLogin(form, true));
}

const antigravityStatusEl = document.querySelector('#antigravity-status');
const antigravityToggleBtn = document.querySelector('#antigravity-toggle');
const antigravityResultEl = document.querySelector('#antigravity-result');
const antigravityAccountsEl = document.querySelector('#antigravity-accounts');
const antigravityAccountForm = document.querySelector('#antigravity-account-form');
const antigravityAccountResultEl = document.querySelector('#antigravity-account-result');

function renderAntigravitySettings(ag) {
  if (!antigravityStatusEl || !antigravityToggleBtn) return;
  const info = ag || {};
  const enabled = info.enabled === true;
  antigravityStatusEl.replaceChildren();
  const row = el('div', 'account-row');
  const main = el('div', 'account-main');
  main.append(el('div', 'account-name', enabled ? '已启用 · 显示在总览与账户额度' : '未启用'));
  const sources = [];
  if (info.hasAgyCli) sources.push('官方 agy CLI 已就绪');
  if (info.hasSamples) {
    const acct = info.sampleAccount ? `（${info.sampleAccount}）` : '';
    sources.push(`本机额度采样已就绪${acct}`);
  }
  if (!info.hasAgyCli && !info.hasSamples) sources.push('暂未检测到 agy CLI 或本机额度采样');
  sources.push(`本机会话库 ${Number(info.conversationCount || 0)} 个`);
  main.append(el('div', 'account-path', sources.join(' · ')));
  row.append(main);
  antigravityStatusEl.append(row);
  antigravityToggleBtn.textContent = enabled ? '停用 Google Antigravity' : '启用 Google Antigravity';
  antigravityToggleBtn.dataset.enabled = enabled ? '1' : '0';

  if (antigravityAccountsEl) {
    antigravityAccountsEl.replaceChildren();
    const configured = Array.isArray(info.accounts) ? info.accounts : [];
    const discovered = Array.isArray(info.discoveredAccounts) ? info.discoveredAccounts : [];
    const seenEmails = new Set();
    for (const acc of configured) {
      if (acc.email) seenEmails.add(String(acc.email).toLowerCase());
      const item = el('div', 'account-row');
      const m = el('div', 'account-main');
      const title = el('div', 'account-name', acc.name || acc.email || acc.id);
      if (acc.plan) title.append(el('span', 'tag', acc.plan));
      title.append(el('span', 'tag managed', '已配置'));
      m.append(title);
      m.append(el('div', 'account-path', acc.email || '未绑定邮箱'));
      const act = el('div', 'account-actions');
      const del = el('button', 'btn small', '移除');
      del.type = 'button';
      del.addEventListener('click', async () => {
        del.disabled = true;
        try {
          await api(`/api/antigravity/accounts/${encodeURIComponent(acc.id)}`, { method: 'DELETE' });
          await loadConfig();
          await load(true);
        } catch (err) {
          if (antigravityAccountResultEl) {
            antigravityAccountResultEl.className = 'form-result err';
            antigravityAccountResultEl.textContent = `移除失败：${err.message}`;
          }
          del.disabled = false;
        }
      });
      act.append(del);
      item.append(m, act);
      antigravityAccountsEl.append(item);
    }
    for (const acc of discovered) {
      if (acc.email && seenEmails.has(String(acc.email).toLowerCase())) continue;
      const item = el('div', 'account-row');
      const m = el('div', 'account-main');
      const title = el('div', 'account-name', acc.name || acc.email || '本机发现账号');
      if (acc.planName) title.append(el('span', 'tag', acc.planName));
      title.append(el('span', 'tag', acc.active ? '当前活跃 · 自动发现' : '自动发现'));
      m.append(title);
      const subParts = [];
      if (acc.email) subParts.push(acc.email);
      if (acc.source) subParts.push(acc.source);
      m.append(el('div', 'account-path', subParts.join(' · ') || '来自本机采样'));
      item.append(m);
      antigravityAccountsEl.append(item);
    }
    if (!configured.length && !discovered.length) {
      antigravityAccountsEl.append(el('div', 'account-path muted', '暂无额外账号，可在下方手动添加。'));
    }
  }
}

if (antigravityAccountForm) {
  antigravityAccountForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    const form = new FormData(antigravityAccountForm);
    const name = String(form.get('name') || '').trim();
    const email = String(form.get('email') || '').trim();
    const plan = String(form.get('plan') || '').trim();
    if (!name) return;
    if (antigravityAccountResultEl) {
      antigravityAccountResultEl.className = 'form-result';
      antigravityAccountResultEl.textContent = '添加中…';
    }
    try {
      await api('/api/antigravity/accounts', {
        method: 'POST',
        body: { name, ...(email ? { email } : {}), ...(plan ? { plan } : {}) }
      });
      antigravityAccountForm.reset();
      await loadConfig();
      await load(true);
      if (antigravityAccountResultEl) {
        antigravityAccountResultEl.className = 'form-result ok';
        antigravityAccountResultEl.textContent = '已添加到 Antigravity 用户池';
      }
    } catch (err) {
      if (antigravityAccountResultEl) {
        antigravityAccountResultEl.className = 'form-result err';
        antigravityAccountResultEl.textContent = `添加失败：${err.message}`;
      }
    }
  });
}

if (antigravityToggleBtn) {
  antigravityToggleBtn.addEventListener('click', async () => {
    const nextEnabled = antigravityToggleBtn.dataset.enabled !== '1';
    antigravityToggleBtn.disabled = true;
    antigravityResultEl.className = 'form-result';
    antigravityResultEl.textContent = nextEnabled ? '正在启用…' : '正在停用…';
    try {
      await api('/api/antigravity', { method: 'PUT', body: { enabled: nextEnabled } });
      await loadConfig();
      await load(true);
      antigravityResultEl.className = 'form-result ok';
      antigravityResultEl.textContent = nextEnabled ? '已启用并刷新额度' : '已停用';
    } catch (err) {
      antigravityResultEl.className = 'form-result err';
      antigravityResultEl.textContent = `操作失败：${err.message}`;
    } finally {
      antigravityToggleBtn.disabled = false;
    }
  });
}

const geminiWebStatusEl = document.querySelector('#gemini-web-status');
const geminiWebAccountsEl = document.querySelector('#gemini-web-accounts');
const geminiWebAccountForm = document.querySelector('#gemini-web-account-form');
const geminiWebAccountResultEl = document.querySelector('#gemini-web-account-result');
const geminiWebConfigForm = document.querySelector('#gemini-web-config-form');
const geminiWebToggleBtn = document.querySelector('#gemini-web-toggle');
const geminiWebResultEl = document.querySelector('#gemini-web-result');
const geminiWebLogForm = document.querySelector('#gemini-web-log-form');
const geminiWebLogAccountEl = document.querySelector('#gemini-web-log-account');
const geminiWebLogResultEl = document.querySelector('#gemini-web-log-result');
const geminiWebDownloadBtn = document.querySelector('#gemini-web-download-script');
const geminiWebCopyBtn = document.querySelector('#gemini-web-copy-script');
const geminiScriptResult = document.querySelector('#gw-script-result');
const gwPasteAccountEl = document.querySelector('#gw-paste-account');
const gwPaste = document.querySelector('#gw-paste-input');
const gwSave = document.querySelector('#gw-paste-save');
const gwResult = document.querySelector('#gw-paste-result');
let gwPreview = null;
if (gwPaste && gwSave) {
  gwPaste.addEventListener('input', async () => {
    gwSave.disabled = true;
    gwPreview = null;
    gwResult.className = 'form-result';
    gwResult.textContent = '';
    if (!gwPaste.value.trim()) return;
    try {
      const { parseGeminiUsage } = await import('./gemini-quota.js');
      gwPreview = parseGeminiUsage(gwPaste.value);
      if (!gwPreview) throw new Error('未识别到用量，请复制窗口标题和对应的百分比');
      const left = win => win ? googlePercent(100 - win.usedPercent) : '—';
      gwResult.textContent = '剩余 · 5 小时 ' + left(gwPreview.fiveHour) + ' · 每周 ' + left(gwPreview.weekly);
      gwSave.disabled = false;
    } catch (err) {
      gwResult.textContent = err.message;
      gwResult.className = 'form-result err';
    }
  });
  gwSave.addEventListener('click', async () => {
    if (!gwPreview || gwSave.disabled) return;
    gwSave.disabled = gwPaste.disabled = true;
    try {
      const provider = state.data?.providers?.find(p => p.kind === 'gemini-web');
      if (!provider || !Object.hasOwn(provider, 'official')) throw new Error('请启用 Gemini 网页端并确认已加载新版服务');
      const accountId = gwPasteAccountEl?.value || 'default';
      const result = await api('/api/gemini-web/sync', { method: 'POST', body: { official: gwPreview, accountId } });
      gwPreview = null;
      gwPaste.value = '';
      gwResult.className = 'form-result ok';
      gwResult.textContent = result.updated ? '快照已保存，本地记账未变' : '已保留较新的官网数据';
      geminiViewKey = '';
      await load(true);
    } catch (err) {
      gwResult.textContent = err.message;
      gwResult.className = 'form-result err';
      gwSave.disabled = false;
    } finally {
      gwPaste.disabled = false;
    }
  });
}

function populateGeminiAccountSelects(accounts) {
  const list = Array.isArray(accounts) && accounts.length
    ? accounts
    : [{ id: 'default', name: '主账号', authIndex: 0 }];
  for (const select of [gwPasteAccountEl, geminiWebLogAccountEl]) {
    if (!select) continue;
    const prev = select.value;
    select.replaceChildren(...list.map((acc) => {
      const opt = el('option', '', `${acc.name || acc.id}（u/${Number(acc.authIndex || 0)}）`);
      opt.value = acc.id;
      return opt;
    }));
    if (prev && list.some((acc) => acc.id === prev)) select.value = prev;
  }
}

function renderGeminiWebSettings(gw) {
  if (!geminiWebStatusEl || !geminiWebToggleBtn) return;
  const info = gw || {};
  const enabled = info.enabled === true;
  geminiWebStatusEl.replaceChildren();
  const row = el('div', 'account-row');
  const main = el('div', 'account-main');
  main.append(el('div', 'account-name', enabled ? `已启用 · ${info.planName || 'Google AI Pro'}` : '未启用'));
  const parts = [];
  if (info.limits) {
    parts.push(`参考上限：对话 ${info.limits.prompts}/日 · 研报 ${info.limits.deepResearch} · 图像 ${info.limits.images}/日`);
  }
  if (info.lastSyncAt) {
    parts.push(`最近记录：${fmtAgo(info.lastSyncAt)}（${info.lastSyncSource === 'userscript' ? '油猴脚本' : '手动'}）`);
  } else {
    parts.push('暂无本地记账记录');
  }
  main.append(el('div', 'account-path', parts.join(' · ')));
  row.append(main);
  geminiWebStatusEl.append(row);
  geminiWebToggleBtn.textContent = enabled ? '停用 Gemini 网页端' : '启用 Gemini 网页端';
  geminiWebToggleBtn.dataset.enabled = enabled ? '1' : '0';

  const accounts = Array.isArray(info.accounts) && info.accounts.length
    ? info.accounts
    : [{ id: 'default', name: '主账号', authIndex: 0, plan: info.plan || 'pro', isDefault: true }];
  populateGeminiAccountSelects(accounts);
  if (geminiWebAccountsEl) {
    geminiWebAccountsEl.replaceChildren();
    for (const acc of accounts) {
      const item = el('div', 'account-row');
      const m = el('div', 'account-main');
      const title = el('div', 'account-name', acc.name || acc.id);
      title.append(el('span', 'tag', `u/${Number(acc.authIndex || 0)}`));
      title.append(el('span', 'tag', acc.plan === 'ultra' ? 'AI Ultra' : acc.plan === 'free' ? 'Free' : 'AI Pro'));
      if (acc.isDefault || acc.id === 'default') title.append(el('span', 'tag managed', '默认'));
      m.append(title);
      m.append(el('div', 'account-path', gwUsageUrl(acc.authIndex || 0).replace(/^https:\/\//, '')));
      item.append(m);
      if (!acc.isDefault && acc.id !== 'default') {
        const act = el('div', 'account-actions');
        const del = el('button', 'btn small', '移除');
        del.type = 'button';
        del.addEventListener('click', async () => {
          del.disabled = true;
          try {
            await api(`/api/gemini-web/accounts/${encodeURIComponent(acc.id)}`, { method: 'DELETE' });
            if (state.gwSelection === acc.id) state.gwSelection = 'default';
            geminiViewKey = '';
            await loadConfig();
            await load(true);
          } catch (err) {
            if (geminiWebAccountResultEl) {
              geminiWebAccountResultEl.className = 'form-result err';
              geminiWebAccountResultEl.textContent = `移除失败：${err.message}`;
            }
            del.disabled = false;
          }
        });
        act.append(del);
        item.append(act);
      }
      geminiWebAccountsEl.append(item);
    }
  }

  if (geminiWebConfigForm) {
    const planSelect = geminiWebConfigForm.elements.plan;
    if (planSelect && info.plan) planSelect.value = info.plan;
    if (info.limits) {
      geminiWebConfigForm.elements.promptsLimit.placeholder = String(info.limits.prompts);
      geminiWebConfigForm.elements.deepResearchLimit.placeholder = String(info.limits.deepResearch);
      geminiWebConfigForm.elements.imagesLimit.placeholder = String(info.limits.images);
    }
  }
}

if (geminiWebAccountForm) {
  geminiWebAccountForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    const form = new FormData(geminiWebAccountForm);
    const name = String(form.get('name') || '').trim();
    const authIndex = Number(form.get('authIndex') || 0);
    const plan = String(form.get('plan') || 'pro');
    if (!name) return;
    if (geminiWebAccountResultEl) {
      geminiWebAccountResultEl.className = 'form-result';
      geminiWebAccountResultEl.textContent = '添加中…';
    }
    try {
      await api('/api/gemini-web/accounts', {
        method: 'POST',
        body: { name, authIndex, plan }
      });
      geminiWebAccountForm.reset();
      geminiWebAccountForm.elements.authIndex.value = String(Math.min(10, authIndex + 1));
      geminiViewKey = '';
      await loadConfig();
      await load(true);
      if (geminiWebAccountResultEl) {
        geminiWebAccountResultEl.className = 'form-result ok';
        geminiWebAccountResultEl.textContent = '已添加到 Gemini 网页端用户池';
      }
    } catch (err) {
      if (geminiWebAccountResultEl) {
        geminiWebAccountResultEl.className = 'form-result err';
        geminiWebAccountResultEl.textContent = `添加失败：${err.message}`;
      }
    }
  });
}

if (geminiWebToggleBtn) {
  geminiWebToggleBtn.addEventListener('click', async () => {
    const nextEnabled = geminiWebToggleBtn.dataset.enabled !== '1';
    geminiWebToggleBtn.disabled = true;
    geminiWebResultEl.className = 'form-result';
    geminiWebResultEl.textContent = nextEnabled ? '正在启用…' : '正在停用…';
    try {
      await api('/api/gemini-web', { method: 'PUT', body: { enabled: nextEnabled } });
      await loadConfig();
      await load(true);
      geminiWebResultEl.className = 'form-result ok';
      geminiWebResultEl.textContent = nextEnabled ? '已启用并刷新' : '已停用';
    } catch (err) {
      geminiWebResultEl.className = 'form-result err';
      geminiWebResultEl.textContent = `操作失败：${err.message}`;
    } finally {
      geminiWebToggleBtn.disabled = false;
    }
  });
}

if (geminiWebConfigForm) {
  geminiWebConfigForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    const form = new FormData(geminiWebConfigForm);
    const plan = String(form.get('plan') || 'pro');
    const pLim = String(form.get('promptsLimit') || '').trim();
    const drLim = String(form.get('deepResearchLimit') || '').trim();
    const imgLim = String(form.get('imagesLimit') || '').trim();
    const limits = {};
    if (pLim) limits.prompts = Number(pLim);
    if (drLim) limits.deepResearch = Number(drLim);
    if (imgLim) limits.images = Number(imgLim);
    geminiWebResultEl.className = 'form-result';
    geminiWebResultEl.textContent = '保存中…';
    try {
      await api('/api/gemini-web', {
        method: 'PUT',
        body: { enabled: true, plan, limits: Object.keys(limits).length ? limits : null }
      });
      await loadConfig();
      await load(true);
      geminiWebResultEl.className = 'form-result ok';
      geminiWebResultEl.textContent = '已保存套餐与参考限额';
    } catch (err) {
      geminiWebResultEl.className = 'form-result err';
      geminiWebResultEl.textContent = `保存失败：${err.message}`;
    }
  });
}

if (geminiWebLogForm) {
  geminiWebLogForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    const form = new FormData(geminiWebLogForm);
    const payload = {
      accountId: String(form.get('accountId') || 'default'),
      prompts: Number(form.get('prompts') || 0),
      deepResearch: Number(form.get('deepResearch') || 0),
      images: Number(form.get('images') || 0),
      tokens: Number(form.get('tokens') || 0)
    };
    if (!payload.prompts && !payload.deepResearch && !payload.images && !payload.tokens) {
      geminiWebLogResultEl.className = 'form-result err';
      geminiWebLogResultEl.textContent = '请至少填写一项大于 0 的数量';
      return;
    }
    geminiWebLogResultEl.className = 'form-result';
    geminiWebLogResultEl.textContent = '记录中…';
    try {
      await api('/api/gemini-web/sync', { method: 'POST', body: payload });
      geminiWebLogForm.reset();
      await loadConfig();
      await load(true);
      geminiWebLogResultEl.className = 'form-result ok';
      geminiWebLogResultEl.textContent = '已记入今日并同步归档';
    } catch (err) {
      geminiWebLogResultEl.className = 'form-result err';
      geminiWebLogResultEl.textContent = `记录失败：${err.message}`;
    }
  });
}

if (geminiWebDownloadBtn) {
  geminiWebDownloadBtn.addEventListener('click', () => {
    window.location.href = '/api/gemini-web/userscript.user.js';
  });
}

if (geminiWebCopyBtn) {
  geminiWebCopyBtn.addEventListener('click', async () => {
    geminiScriptResult.className = 'form-result';
    geminiScriptResult.textContent = '正在获取脚本…';
    try {
      const resp = await fetch('/api/gemini-web/userscript.user.js');
      if (!resp.ok) throw new Error('HTTP ' + resp.status);
      const text = await resp.text();
      await navigator.clipboard.writeText(text);
      geminiScriptResult.className = 'form-result ok';
      geminiScriptResult.textContent = '脚本已复制，请在脚本管理器中粘贴保存。请勿分享此脚本。';
    } catch (err) {
      geminiScriptResult.className = 'form-result err';
      geminiScriptResult.textContent = `复制失败：${err.message}`;
    }
  });
}

const dailyRangeEl = document.querySelector('#daily-range');
if (dailyRangeEl) {
  dailyRangeEl.addEventListener('change', () => {
    const range = dailyRangeEl.value;
    if (!DAILY_RANGES.includes(range)) return;
    dailyRange = range;
    loadDaily(true);
  });
}

const dailyModeEl = document.querySelector('#daily-mode');
if (dailyModeEl) {
  dailyModeEl.addEventListener('click', (event) => {
    const btn = event.target.closest('button[data-mode]');
    if (!btn) return;
    const mode = btn.dataset.mode;
    if (!DAILY_MODES.includes(mode)) return;
    dailyMode = mode;
    dailyModeEl.querySelectorAll('button').forEach((item) => {
      const active = item === btn;
      item.classList.toggle('active', active);
      item.setAttribute('aria-selected', active ? 'true' : 'false');
    });
    if (state.dailyData) renderDaily(state.dailyData);
  });
}

if (DARK_QUERY && DARK_QUERY.addEventListener) {
  DARK_QUERY.addEventListener('change', () => {
    if (state.dailyData) renderActiveHistoryView(state.dailyData);
  });
}



// ── 每日总用量（所有来源合并的柱状图）────────────────────────────
const totalValueEl = document.querySelector('#total-value');
const totalChartEl = document.querySelector('#total-chart');
const totalRangeLabelEl = document.querySelector('#total-range-label');
const totalModeEl = document.querySelector('#total-mode');
let totalMode = 'bar';
// 趋势与总览热力图独立筛选，共用一份每日归档。
let totalRange = '30';
const totalRangeEl = document.querySelector('#total-range');
let totalChartInstance = null;

// 跟随容器宽度立即缩放，拖动窗口时不重复销毁和播放图表动画。
new ResizeObserver(() => {
  if (totalChartInstance && totalChartEl.clientWidth && totalChartEl.clientHeight) {
    totalChartInstance.resize({ animation: { duration: 0 } });
  }
}).observe(totalChartEl);

const TREND_KEYS = [
  ['codexTokens', 'Codex', 'codex', '#c15f3c'],
  ['deepseekTokens', 'DeepSeek', 'deepseek', '#bb8a52'],
  ['opencodeTokens', 'OpenCode Go', 'opencode', '#7e8f6b'],
  ['opencodeOtherTokens', '其它路由', 'other', '#9c958c'],
  ['antigravityTokens', 'Google Antigravity（客户端）', 'antigravity', '#2563eb'],
  ['geminiWebTokens', 'Gemini 网页端', 'gemini-web', '#7c3aed']
];

function totalOf(entry) {
  return TREND_KEYS.reduce((sum, [key]) => sum + Number(entry[key] || 0), 0);
}

function dateSpan(series) {
  const from = series[0].date;
  const to = series.at(-1).date;
  return from === to ? from : `${from} 至 ${to}`;
}

// 周首尾可能被统计范围截断。悬停时只列出实际包含的自然日。
function bucketSeries(series, sources, weekly) {
  const buckets = [];
  for (const entry of series) {
    const key = weekly ? mondayOf(entry.date) : entry.date;
    if (buckets.at(-1)?.key !== key) {
      buckets.push({ key, label: entry.date.slice(5), entries: [], values: sources.map(() => 0), total: 0 });
    }
    const bucket = buckets.at(-1);
    bucket.entries.push(entry);
    sources.forEach((source, index) => {
      bucket.values[index] += Number(entry[source.key] || 0);
    });
    bucket.total += totalOf(entry);
  }
  return buckets;
}

function disposeTotalChart() {
  if (!totalChartInstance) return;
  totalChartInstance.dispose();
  totalChartInstance = null;
}

function renderTotalChart(data) {
  if (!totalChartEl || totalChartEl.closest('#total').hidden) return;
  disposeTotalChart();
  const stats = document.querySelector('#period-stats');
  const legendEl = document.querySelector('#total-legend');
  const barButton = totalModeEl.querySelector('[data-tmode="bar"]');
  const waiting = !data || (totalRange === 'all' && data.days !== 3650 && data.history?.firstDate < data.series?.[0]?.date);
  const series = waiting ? [] : historySeries(data, totalRange);
  const weekly = series.length > 120;
  barButton.textContent = weekly ? '每周' : '每天';
  stats.replaceChildren();
  legendEl.replaceChildren();
  const dailyTotals = series.map(totalOf);
  const grandTotal = dailyTotals.reduce((sum, value) => sum + value, 0);
  totalChartEl.hidden = !grandTotal;
  if (!grandTotal) {
    const message = state.dailyFailed ? '每日归档读取失败' : waiting ? '正在读取每日归档…' : '此时段暂无用量记录';
    totalValueEl.textContent = '—';
    totalValueEl.removeAttribute('title');
    totalRangeLabelEl.textContent = message;
    if (shareScope === 'period') showEmptyShare(message);
    return;
  }

  const theme = echartsTheme();
  const sources = TREND_KEYS.map(([key, name, channel, fallback]) => ({
    key, name, color: moduleColor(channel, fallback),
    value: series.reduce((sum, entry) => sum + Number(entry[key] || 0), 0)
  }));
  const peak = Math.max(...dailyTotals);
  const peakDate = series[dailyTotals.indexOf(peak)].date;
  const span = dateSpan(series);
  const stale = data.codexStale?.length ? ' · 含 Codex 历史快照' : '';
  const freshness = state.dailyFailed ? ' · 更新失败，沿用上次数据' : '';
  totalValueEl.textContent = fmtTokens(grandTotal);
  totalValueEl.title = `${grandTotal.toLocaleString('zh-CN')} tokens`;
  totalRangeLabelEl.textContent = `${span} · ${series.length} 天${stale}${freshness}`;
  stats.append(
    recordedStat('日均', grandTotal / series.length, `按 ${series.length} 个自然日计算，含未记录日`),
    recordedStat(`单日峰值 · ${peakDate.slice(5)}`, peak, peakDate)
  );
  if (shareScope === 'period') {
    const scope = totalRange === 'all' ? '全部归档，含本机估算' : '每日归档，含本机估算';
    renderUsageShare(sources, grandTotal, `${span}（UTC+8）· ${scope}${freshness}`);
  }

  const buckets = bucketSeries(series, sources, weekly);
  const avgName = weekly ? '7 周均线' : '7 日均线';

  let running = 0;
  const cumulative = buckets.map((bucket) => {
    running += bucket.total;
    return running;
  });
  // 使用当前图表的时间单位计算移动平均。
  const totals = buckets.map((bucket) => bucket.total);
  const average = totals.map((_, index) => {
    const from = Math.max(0, index - 6);
    const slice = totals.slice(from, index + 1);
    return Math.round(slice.reduce((sum, value) => sum + value, 0) / slice.length);
  });

  const items = totalMode === 'cum'
    ? [{ name: '累计', color: theme.accent }]
    : [...sources.filter((item) => item.value > 0), { name: avgName, color: theme.label, dashed: true }];
  for (const item of items) {
    const chip = el('span', 'tl-item');
    const dot = el('i', 'tl-chip' + (item.dashed ? ' tl-chip-line' : ''));
    dot.style.background = item.color;
    chip.append(dot, document.createTextNode(item.name));
    legendEl.append(chip);
  }

  const echarts = echartsLib();
  if (!echarts) return;
  totalChartInstance = echarts.init(totalChartEl, null, { renderer: 'canvas' });
  const baseOption = {
    animation: theme.animate,
    animationDuration: 320,
    animationEasing: 'cubicOut',
    backgroundColor: 'transparent',
    grid: { left: 58, right: 14, top: 16, bottom: 26 },
    tooltip: {
      trigger: 'axis',
      confine: true,
      axisPointer: { type: 'shadow', shadowStyle: { color: theme.empty } },
      backgroundColor: theme.tipBg,
      borderColor: theme.tipBorder,
      borderWidth: 1,
      padding: [9, 12],
      textStyle: { color: theme.tipText, fontSize: 12 },
      extraCssText: 'border-radius:12px;box-shadow:0 14px 34px rgba(31,30,29,.14)',
      formatter: (params) => {
        if (!params || !params.length) return '';
        const index = params[0].dataIndex;
        const bucket = buckets[index];
        if (!bucket) return '';
        const dates = escapeHtml(dateSpan(bucket.entries));
        if (totalMode === 'cum') {
          return `<b>${dates}</b><br/>累计 <b>${fmtTokens(cumulative[index])}</b> tokens`;
        }
        const lines = sources
          .map((source, i) => (bucket.values[i] > 0 ? `<span style="display:flex;justify-content:space-between;gap:16px"><span style="opacity:.72">${source.name}</span><b>${fmtTokens(bucket.values[i])}</b></span>` : null))
          .filter(Boolean)
          .join('');
        return `<div style="min-width:150px"><b>${dates}</b>${lines ? '<div style="margin-top:4px">' + lines + '</div>' : ''}<div style="margin-top:5px;padding-top:5px;border-top:1px solid rgba(128,128,128,.22);display:flex;justify-content:space-between;gap:16px"><span style="opacity:.72">合计</span><b>${fmtTokens(bucket.total)}</b></div></div>`;
      }
    },
    xAxis: {
      type: 'category',
      data: buckets.map((bucket) => bucket.label),
      axisLine: { show: false },
      axisTick: { show: false },
      axisLabel: { color: theme.label, fontSize: 10.5, margin: 12, hideOverlap: true }
    },
    yAxis: {
      type: 'value',
      splitNumber: 4,
      axisLine: { show: false },
      axisTick: { show: false },
      splitLine: { lineStyle: { color: theme.tipBorder, type: 'dashed', width: 1 } },
      axisLabel: {
        color: theme.label,
        fontSize: 10.5,
        margin: 10,
        formatter: (value) => value >= 1e8 ? +(value / 1e8).toFixed(2) + ' 亿' : value >= 1e4 ? +(value / 1e4).toFixed(1) + ' 万' : value
      }
    }
  };

  if (totalMode === 'cum') {
    totalChartInstance.setOption({
      ...baseOption,
      series: [{
        name: '累计',
        type: 'line',
        smooth: 0.35,
        showSymbol: false,
        data: cumulative,
        lineStyle: { width: 2, color: theme.accent },
        areaStyle: {
          opacity: 0.2,
          color: new echarts.graphic.LinearGradient(0, 0, 0, 1, [
            { offset: 0, color: theme.accent },
            { offset: 1, color: 'transparent' }
          ])
        }
      }]
    }, true);
  } else {
    totalChartInstance.setOption({
      ...baseOption,
      series: [
        ...sources.map((source, index) => ({
          name: source.name,
          type: 'bar',
          stack: 'total',
          barMaxWidth: series.length <= 31 ? 24 : 11,
          barCategoryGap: '42%',
          data: buckets.map((bucket) => bucket.values[index]),
          itemStyle: { color: source.color, borderRadius: [3, 3, 0, 0] },
          emphasis: { focus: 'series' }
        })),
        {
          name: avgName,
          type: 'line',
          smooth: 0.4,
          symbol: 'none',
          data: average,
          lineStyle: { width: 1.5, color: theme.label, type: [4, 4], opacity: 0.9 },
          z: 6
        }
      ]
    }, true);
  }
}

totalRangeEl?.addEventListener('change', () => {
  totalRange = totalRangeEl.value;
  renderTotalChart(state.dailyData);
  if ((totalRange === 'all' && state.dailyData?.days !== 3650) || !state.dailyData) loadDaily();
});

function setTotalMode(mode) {
  totalMode = mode;
  totalModeEl.querySelectorAll('button').forEach((item) => {
    const active = item.dataset.tmode === mode;
    item.classList.toggle('active', active);
    item.setAttribute('aria-selected', String(active));
  });
}

if (totalModeEl) {
  totalModeEl.addEventListener('click', (event) => {
    const btn = event.target.closest('button[data-tmode]');
    if (!btn) return;
    setTotalMode(btn.dataset.tmode);
    if (state.dailyData) renderTotalChart(state.dailyData);
  });
}

// ── 导入历史用量 ────────────────────────────────────────────────
const importForm = document.querySelector('#import-form');
const importFile = document.querySelector('#import-file');
const importResult = document.querySelector('#import-result');

if (importFile) {
  importFile.addEventListener('change', async () => {
    const file = importFile.files && importFile.files[0];
    if (!file) return;
    try {
      const text = await file.text();
      const textarea = importForm && importForm.querySelector('textarea[name="data"]');
      if (textarea) textarea.value = text;
      if (importResult) {
        importResult.className = 'form-result ok';
        importResult.textContent = `已读取 ${file.name}（${(file.size / 1024).toFixed(1)} KB）`;
      }
    } catch (err) {
      if (importResult) {
        importResult.className = 'form-result err';
        importResult.textContent = '读取文件失败：' + err.message;
      }
    }
  });
}

if (importForm) {
  importForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    const form = new FormData(importForm);
    const channel = String(form.get('channel') || '');
    const data = String(form.get('data') || '').trim();
    if (!data) {
      importResult.className = 'form-result err';
      importResult.textContent = '请粘贴数据或选择文件';
      return;
    }
    const submit = importForm.querySelector('button[type="submit"]');
    if (submit) submit.disabled = true;
    importResult.className = 'form-result';
    importResult.textContent = '导入中…';
    try {
      const result = await api('/api/daily/import', { method: 'POST', body: { channel, data } });
      importResult.className = 'form-result ok';
      const bits = [
        `导入 ${result.importedRows} 行`,
        `新增 ${result.addedDays} 天`,
        `更新 ${result.updatedDays} 天`
      ];
      if (result.history) bits.push(`存档共 ${result.history.days} 天`);
      if (result.errors && result.errors.length) bits.push(`${result.errors.length} 行有问题（已跳过）`);
      importResult.textContent = bits.join(' · ');
      if (result.errors && result.errors.length) {
        importResult.textContent += '：' + result.errors[0];
      }
      if (channel === 'deepseek' || channel === 'deepseekSecond') await load(true);
      else await Promise.all([loadDaily(true), loadUsage()]);
    } catch (err) {
      importResult.className = 'form-result err';
      importResult.textContent = '导入失败：' + err.message;
    } finally {
      if (submit) submit.disabled = false;
    }
  });
}

// ── 自动重载：样式/脚本被改过就刷新页面，避免一直看着旧界面 ──────────────
let buildStamp = null;
async function checkBuild() {
  try {
    const next = await api('/api/version');
    const fingerprint = [next.html, next.js, next.css].join(':');
    if (buildStamp === null) {
      buildStamp = fingerprint;
      return;
    }
    if (fingerprint !== buildStamp) {
      buildStamp = fingerprint;
      window.location.reload();
    }
  } catch {
    /* 忽略：拿不到版本不影响使用 */
  }
}
setInterval(() => {
  if (pageHidden()) return;
  checkBuild();
}, 60 * 1000);
checkBuild();

let resizeTimer = null;
window.addEventListener('resize', () => {
  if (resizeTimer) clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => {
    if (state.dailyData) renderDaily(state.dailyData);
  }, 200);
});

let dashboardNavigate;

function navigateDashboard(id) {
  dashboardNavigate?.('#' + id);
}

function initDashboardSidebar() {
  const sidebar = document.querySelector('#dashboard-sidebar');
  const drawer = document.querySelector('#sidebar-drawer');
  const toggle = document.querySelector('#sidebar-toggle');
  const main = document.querySelector('#dashboard-main');
  const overviewHeading = document.querySelector('#dashboard-overview-heading');
  const viewHeading = document.querySelector('#dashboard-view-title');
  const managementNav = document.querySelector('#management-nav');
  const daily = document.querySelector('#daily');
  if (!sidebar || !drawer || !toggle || !main || !overviewHeading || !viewHeading || !managementNav || !daily) return;

  const close = sidebar.querySelector('.sidebar-close');
  const header = toggle.closest('.topbar');
  const narrow = window.matchMedia('(max-width: 960px)');
  const routes = (links) => [...links].map((link) => {
    const hash = link.getAttribute('href');
    return { link, hash, target: document.getElementById(hash.slice(1)) };
  }).filter((entry) => entry.target);
  const entries = routes(sidebar.querySelectorAll('nav a'));
  const managementEntries = routes(managementNav.querySelectorAll('a'));
  const overview = entries.find((entry) => entry.hash === '#usage');
  const trend = entries.find((entry) => entry.hash === '#total');
  const manage = entries.find((entry) => entry.hash === '#manage');
  const sources = managementEntries.find((entry) => entry.hash === '#sources');
  let active;

  function show(hash, moveFocus) {
    const showDaily = hash === '#daily';
    let entry = !hash || showDaily ? overview : entries.find((item) => item.hash === hash);
    let managementPage = managementEntries.find((item) => item.hash === hash);
    let sourcePanel;
    if (!entry && !managementPage) {
      const id = hash === '#codex' ? 'codex-panel' : hash.slice(1);
      const candidate = document.getElementById(id);
      if (candidate instanceof HTMLDetailsElement && candidate.parentElement === sources?.target) {
        sourcePanel = candidate;
        managementPage = sources;
      }
    }
    if (managementPage) entry = manage;
    if (!entry) return false;
    if (drawer.open) drawer.close();
    if (entry === manage) {
      const selected = managementPage || managementEntries[0];
      for (const item of managementEntries) {
        item.target.hidden = item !== selected;
        if (item === selected) item.link.setAttribute('aria-current', 'page');
        else item.link.removeAttribute('aria-current');
      }
    }
    if (active !== entry) {
      if (active === overview) disposeDailyCharts();
      if (active === trend) {
        disposeTotalChart();
        disposeUsageShare();
      }
      for (const item of entries) {
        item.target.hidden = item !== entry;
        if (item === entry) item.link.setAttribute('aria-current', 'page');
        else item.link.removeAttribute('aria-current');
      }
      active = entry;
      overviewHeading.hidden = entry !== overview;
      viewHeading.hidden = entry === overview;
      viewHeading.textContent = entry.link.textContent.trim();
      syncHeaderOffset();
      if ((entry === overview || entry === trend) && state.usage) renderUsage(state.usage);
      if (state.dailyData) renderActiveHistoryView(state.dailyData);
      else if (entry === trend) renderTotalChart(null);
    }
    if (sourcePanel) {
      sourcePanel.open = true;
      sourcePanel.scrollIntoView({ block: 'start' });
    } else if (showDaily) {
      daily.scrollIntoView({ block: 'start' });
    } else {
      window.scrollTo(0, 0);
    }
    if (moveFocus) {
      const heading = sourcePanel?.querySelector('summary') ||
        (showDaily ? document.querySelector('#daily-heading') : null) ||
        (entry === overview ? overviewHeading.querySelector('h1, input') : viewHeading);
      heading?.focus({ preventScroll: true });
    }
    if (entry === manage) loadGoModelUsage();
    return true;
  }

  function syncHeaderOffset() {
    document.body.style.setProperty('--sidebar-header-offset', `${header.offsetHeight}px`);
  }

  function syncLayout() {
    if (narrow.matches) {
      drawer.append(sidebar);
      toggle.hidden = false;
    } else {
      const restoreFocus = drawer.open;
      if (restoreFocus) drawer.close();
      header.before(sidebar);
      toggle.hidden = true;
      if (restoreFocus) sidebar.querySelector('[aria-current]')?.focus({ preventScroll: true });
    }
    syncHeaderOffset();
  }

  toggle.addEventListener('click', () => {
    if (drawer.open) return;
    drawer.showModal();
    toggle.setAttribute('aria-expanded', 'true');
    close?.focus();
  });
  close?.addEventListener('click', () => drawer.close());
  drawer.addEventListener('click', (event) => {
    if (event.target === drawer) drawer.close();
  });
  drawer.addEventListener('close', () => toggle.setAttribute('aria-expanded', 'false'));
  dashboardNavigate = (hash) => {
    if (!show(hash, true)) return false;
    if (location.hash !== hash) history.pushState(null, '', hash);
    return true;
  };
  function followRoute(event) {
    const link = event.target.closest('a[href^="#"]');
    if (!link || event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey ||
        event.shiftKey || event.altKey) return;
    if (dashboardNavigate(link.getAttribute('href'))) event.preventDefault();
  }
  sidebar.addEventListener('click', followRoute);
  managementNav.addEventListener('click', followRoute);
  document.querySelector('.dashboard-skip')?.addEventListener('click', (event) => {
    event.preventDefault();
    main.focus();
  });
  narrow.addEventListener('change', syncLayout);
  new ResizeObserver(syncHeaderOffset).observe(header);
  window.addEventListener('hashchange', () => show(location.hash, false));
  syncLayout();
  if (!show(location.hash, false)) show('', false);
}

initDashboardSidebar();
const sidebarThemeToggle = document.querySelector('#sidebar-theme-toggle');
if (sidebarThemeToggle) {
  sidebarThemeToggle.addEventListener('click', () => {
    const nextMode = document.documentElement.dataset.mode === 'dark' ? 'light' : 'dark';
    setThemeMode(nextMode);
  });
}
refreshBtn.addEventListener('click', () => load(true));
autoEl.addEventListener('change', () => {
  state.auto = autoEl.checked;
  updateTimers();
});

function pollTick() {
  if (pageHidden()) return;
  updateTimers();
  if (state.auto && !state.loading && state.data && Date.now() >= state.nextAt) {
    load(false);
  }
}
setInterval(pollTick, 1000);
// 回到前台：恢复轮询并立即刷新一次；隐藏期间不排任何定时请求。
document.addEventListener('visibilitychange', () => {
  if (pageHidden()) return;
  updateTimers();
  if (state.auto && !state.loading) load(false);
  checkBuild();
});

toggleNewapiFields();
renderIcons();
loadTheme();
loadConfig();
load(false);
resumeDeviceLogin();
