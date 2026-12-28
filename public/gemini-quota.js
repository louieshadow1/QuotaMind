// 官网和面板粘贴入口共用。此函数也会嵌入用户脚本，所有依赖必须位于函数内。
// 仅返回数值与 ISO 时间，页面原文、账号及其它字段不会进入上报对象。
export function parseGeminiUsage(raw, now = Date.now()) {
  const text = String(raw || '').normalize('NFKC').replace(/[\u200b-\u200f\u202a-\u202e]/g, '')
    .replace(/[ \t]+/g, ' ').trim();
  const headings = /(?:current (?:usage|session|limit)|(?:当前|當前|目前)(?:的)?(?:使用量|用量|使用情[況况]|用量限制|工作階段|会话)|(?:过去|過去|每)?\s*5\s*(?:小[时時]|hours?)\s*(?:使用量|用量|限[额額]|usage|limit)|weekly (?:usage|limit|cap)|(?:每[周週]|本[周週]|一[周週]|[周週]间)(?:的)?(?:使用量上限|使用上限|用量限[额額]|限[额額]|上限|用量|使用量|[额額]度|限制))/gi;
  const labels = [...text.matchAll(headings)];
  if (!labels.length) return null;

  // 时间在浏览器所在时区解读。只解析明确的重置提示，避免把午夜或页面刷新当成重置。
  function resetTime(block, weekly) {
    if (!/(?:重[设設置]|重啟|恢复|恢復|刷新|更新|reset|refresh|renew)/i.test(block)) return null;
    const base = new Date(now);
    const max = (weekly ? 168 : 5) * 3600000 + 120000;
    const valid = t => t > now && t - now <= max ? new Date(t).toISOString() : null;
    const relative = block.match(/(?:resets?|refreshes?)\s+in\s+([^\n%]{1,45})|((?:\d+\s*(?:天|小[时時]|分[钟鐘]?|秒)\s*)+)(?:之)?[后後]/i);
    if (relative) {
      let seconds = 0;
      for (const [, n, unit] of (relative[1] || relative[2]).matchAll(/(\d+)\s*(天|小[时時]|分[钟鐘]?|秒|d(?:ay)?s?|h(?:ou)?rs?|h|min(?:ute)?s?|m|s(?:ec(?:ond)?)?s?)/gi)) {
        seconds += Number(n) * (/^天|^d/i.test(unit) ? 86400 : /^小|^h/i.test(unit) ? 3600 : /^分|^m/i.test(unit) ? 60 : 1);
      }
      if (seconds) return valid(now + seconds * 1000);
    }
    const time = block.match(/(上午|下午|中午|晚上|凌晨|早上)?\s*(\d{1,2}):(\d{2})(?:\s*([ap])\.?m\.?)?/i);
    if (!time) return null;
    let hour = Number(time[2]);
    const minute = Number(time[3]);
    const part = time[1] || time[4];
    if (hour > 23 || minute > 59 || (part && hour > 12)) return null;
    if (part) hour = hour % 12 + (/下午|晚上|中午|p/i.test(part) ? 12 : 0);
    const at = new Date(base);
    at.setHours(hour, minute, 0, 0);
    const zh = block.match(/(\d{1,2})\s*月\s*(\d{1,2})\s*[日号號]?/);
    const en = block.match(/\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z.]*\s+(\d{1,2})\b/i);
    const weekday = block.match(/(?:周|星期|週)([日天一二三四五六])|\b(Sun|Mon|Tue|Wed|Thu|Fri|Sat)[a-z]*\b/i);
    if (zh || en) {
      const month = zh ? Number(zh[1]) - 1 : 'janfebmaraprmayjunjulaugsepoctnovdec'.indexOf(en[1].toLowerCase()) / 3;
      const day = Number((zh || en)[2]);
      at.setFullYear(base.getFullYear() + (month < base.getMonth() ? 1 : 0), month, day);
      if (at.getMonth() !== month || at.getDate() !== day) return null;
    } else if (weekday) {
      const day = weekday[1] ? '天一二三四五六'.indexOf(weekday[1].replace('日', '天')) : 'sunmontuewedthufrisat'.indexOf(weekday[2].toLowerCase()) / 3;
      const ahead = (day - base.getDay() + 7) % 7;
      at.setDate(at.getDate() + (ahead || (at <= base ? 7 : 0)));
    } else if (/明天|明日|tomorrow/i.test(block) || (at <= base && !/今天|今日|today/i.test(block))) {
      at.setDate(at.getDate() + 1);
    }
    return valid(at.getTime());
  }

  const result = {};
  for (const [i, match] of labels.entries()) {
    const weekly = /week|周|週/i.test(match[0]);
    const key = weekly ? 'weekly' : 'fiveHour';
    const block = text.slice(match.index + match[0].length, labels[i + 1]?.index).slice(0, 180)
      .split(/(?:升级|升級|额外用量|額外用量|AI 点数|upgrade|extra usage|AI credits)/i)[0];
    const values = [...block.matchAll(/(?:^|[^\d.,+\-])(\d{1,3}(?:[.,]\d+)?)\s*%/g)];
    if (values.length !== 1) continue;
    const value = Number(values[0][1].replace(',', '.'));
    if (value > 100 || !Number.isFinite(value)) continue;
    const remaining = /剩[余餘]|[还還]剩|可用|remaining|\bleft\b/i.test(block);
    const usedPercent = Math.round((remaining ? 100 - value : value) * 100) / 100;
    if (result[key] && result[key].usedPercent !== usedPercent) return null;
    result[key] = { usedPercent, resetAt: resetTime(block, weekly) };
  }
  return result.fiveHour || result.weekly ? { observedAt: new Date(now).toISOString(), ...result } : null;
}
