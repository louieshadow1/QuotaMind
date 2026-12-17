/**
 * OpenCode Go API Key 的形状校验。
 *
 * 面板里每个 Go 订阅都对应一把 `oc_sk_` 开头的 Key。历史问题：订阅表单只校验"非空"，
 * 把模型名（如 deepseek-v4.1-flash）或路由名贴进 Key 字段时照样会保存，之后上游稳定返回
 * HTTP 401，界面却显示成"额度接口未返回窗口数据（接口结构可能变化）"，很难定位。
 *
 * 这里给出唯一的判定入口：写入配置前、展示 `hasKey` 前、请求上游前都用它，
 * 让"Key 填错"在最外层就变成可读提示，而不是伪装成接口故障。
 */

/** 格式校验只约束前缀与字符集，凭据是否有效由服务端判定。 */
export const OPENCODE_GO_KEY_PATTERN = /^oc_sk_[A-Za-z0-9_]{12,}$/;

export function isOpencodeGoKey(value) {
  return typeof value === 'string' && OPENCODE_GO_KEY_PATTERN.test(value.trim());
}

/**
 * 判断一个已保存的 Key 能否用于上游请求。
 * 返回 null 表示可用；否则返回给用户看的原因（不回显完整 Key）。
 */
export function describeOpencodeGoKeyProblem(value) {
  if (typeof value !== 'string' || !value.trim()) return '还没填 Key';
  const key = value.trim();
  if (isOpencodeGoKey(key)) return null;
  if (key.startsWith('oc_sk_')) return 'Key 不完整（oc_sk_ 后面应还有字母、数字或下划线）';
  return '保存的值不是 OpenCode Go API Key（应以 oc_sk_ 开头），可能是把模型名或路由名贴进了 Key 字段';
}

/** 脱敏显示：保留前缀 8 位与末 4 位。 */
export function maskOpencodeGoKey(value) {
  const key = typeof value === 'string' ? value.trim() : '';
  if (!key) return '';
  if (key.length <= 16) return '*'.repeat(key.length);
  return `${key.slice(0, 8)}…${key.slice(-4)}`;
}
