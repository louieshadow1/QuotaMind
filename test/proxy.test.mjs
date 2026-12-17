import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseWinInetProxy,
  pickProxyAddress,
  resolveWinInetProxy,
  maskProxyUrl,
  buildNoProxy,
  normalizeBypassList,
  decideProxyPlan,
  envProxyEnabled,
  BASE_NO_PROXY,
  DEFAULT_PROXY_BYPASS
} from '../lib/proxy.mjs';

const REG_OFF = '    ProxyEnable    REG_DWORD    0x0\r\n    ProxyServer    REG_SZ    127.0.0.1:7890\r\n';
const REG_ON = '    ProxyEnable    REG_DWORD    0x1\r\n    ProxyServer    REG_SZ    127.0.0.1:7890\r\n';

test('parseWinInetProxy：同时解析开关与地址', () => {
  assert.deepEqual(parseWinInetProxy(REG_OFF), { enable: 0, server: '127.0.0.1:7890' });
  assert.deepEqual(parseWinInetProxy(REG_ON), { enable: 1, server: '127.0.0.1:7890' });
  assert.deepEqual(parseWinInetProxy(''), { enable: null, server: null });
  assert.deepEqual(parseWinInetProxy(null), { enable: null, server: null });
});

test('pickProxyAddress：优先 https=，忽略 socks，补全协议', () => {
  assert.equal(pickProxyAddress('http=1.1.1.1:80;https=2.2.2.2:443'), 'http://2.2.2.2:443');
  assert.equal(pickProxyAddress('2.2.2.2:8080'), 'http://2.2.2.2:8080');
  assert.equal(pickProxyAddress('socks=127.0.0.1:1080'), null);
  assert.equal(pickProxyAddress('https://3.3.3.3:8443'), 'https://3.3.3.3:8443');
  assert.equal(pickProxyAddress(''), null);
});

test('resolveWinInetProxy：开关关闭时直连（不因端口在监听而硬走代理）', () => {
  assert.equal(resolveWinInetProxy({ enable: 0, server: '127.0.0.1:7890' }), null);
  assert.equal(resolveWinInetProxy({ enable: 1, server: '127.0.0.1:7890' }), 'http://127.0.0.1:7890');
  assert.equal(resolveWinInetProxy({ enable: null, server: '127.0.0.1:7890' }), 'http://127.0.0.1:7890');
  assert.equal(resolveWinInetProxy({ enable: 1, server: null }), null);
});

test('maskProxyUrl：保留 host:port，丢掉凭据', () => {
  assert.equal(maskProxyUrl('http://user:pass@127.0.0.1:7890'), '127.0.0.1:7890');
  assert.equal(maskProxyUrl('127.0.0.1:7890'), '127.0.0.1:7890');
  assert.equal(maskProxyUrl('https://proxy.example.com'), 'proxy.example.com:443');
  assert.equal(maskProxyUrl('http://example.invalid:bad-port?token=PRIVATE_FIXTURE'), '');
  assert.equal(maskProxyUrl('user:private@host:bad'), '');
  assert.equal(maskProxyUrl(''), '');
});

test('normalizeBypassList：接受数组/逗号空格分隔，去掉协议与通配符', () => {
  assert.deepEqual(normalizeBypassList(['opencode.ai']), ['opencode.ai']);
  assert.deepEqual(normalizeBypassList('a.com, b.com *.c.com'), ['a.com', 'b.com', 'c.com']);
  assert.deepEqual(normalizeBypassList('https://foo.com/x'), ['foo.com']);
  assert.deepEqual(normalizeBypassList(''), []);
  assert.deepEqual(normalizeBypassList(['A.com', 'a.com']), ['a.com']);
});

test('buildNoProxy：本机永远直连，旁路去重保序', () => {
  assert.equal(buildNoProxy([]), BASE_NO_PROXY.join(','));
  assert.equal(buildNoProxy(['opencode.ai']), '127.0.0.1,localhost,::1,opencode.ai');
  assert.equal(buildNoProxy(['127.0.0.1', 'x.com']), '127.0.0.1,localhost,::1,x.com');
});

test('默认直连旁路含 opencode.ai；chatgpt.com 必须走代理', () => {
  assert.ok(DEFAULT_PROXY_BYPASS.includes('opencode.ai'));
  assert.ok(!DEFAULT_PROXY_BYPASS.includes('chatgpt.com'));
});

test('decideProxyPlan：显式配置优先于系统设置', () => {
  const plan = decideProxyPlan({
    setting: 'http://10.0.0.1:8080',
    winInet: { enable: 0, server: '127.0.0.1:7890' },
    bypass: ['opencode.ai'],
    proxyPortReachable: false,
    directReachableOk: true
  });
  assert.equal(plan.action, 'proxy');
  assert.equal(plan.proxy, 'http://10.0.0.1:8080');
  assert.match(plan.noProxy, /opencode\.ai$/);
});

test('decideProxyPlan：代理开关打开时用系统代理', () => {
  const plan = decideProxyPlan({
    setting: 'auto',
    winInet: { enable: 1, server: '127.0.0.1:7890' },
    bypass: [],
    proxyPortReachable: false,
    directReachableOk: true
  });
  assert.equal(plan.action, 'proxy');
  assert.equal(plan.reason, 'system-proxy-on');
});

test('decideProxyPlan：开关关闭 + 直连可用 → 直连', () => {
  const plan = decideProxyPlan({
    setting: 'auto',
    winInet: { enable: 0, server: '127.0.0.1:7890' },
    bypass: [],
    proxyPortReachable: true,
    directReachableOk: true
  });
  assert.equal(plan.action, 'direct');
  assert.equal(plan.reason, 'direct-works');
});

test('decideProxyPlan：开关关闭但直连不通且代理在跑 → 仍走代理（国内 chatgpt 需要）', () => {
  const plan = decideProxyPlan({
    setting: 'auto',
    winInet: { enable: 0, server: '127.0.0.1:7890' },
    bypass: ['opencode.ai'],
    proxyPortReachable: true,
    directReachableOk: false
  });
  assert.equal(plan.action, 'proxy');
  assert.equal(plan.reason, 'direct-fails');
  assert.match(plan.noProxy, /opencode\.ai/);
});

test('decideProxyPlan：代理端口没在跑 → 直连', () => {
  const plan = decideProxyPlan({
    setting: 'auto',
    winInet: { enable: 0, server: '127.0.0.1:7890' },
    bypass: [],
    proxyPortReachable: false,
    directReachableOk: false
  });
  assert.equal(plan.action, 'direct');
  assert.equal(plan.reason, 'proxy-port-closed');
});

test('decideProxyPlan：没有代理地址 → 直连', () => {
  const plan = decideProxyPlan({ setting: 'auto', winInet: { enable: 0, server: null }, bypass: [], proxyPortReachable: false, directReachableOk: true });
  assert.equal(plan.action, 'direct');
  assert.equal(plan.reason, 'no-proxy-address');
});

test('envProxyEnabled：只认 1/true', () => {
  assert.equal(envProxyEnabled({ NODE_USE_ENV_PROXY: '1' }), true);
  assert.equal(envProxyEnabled({ NODE_USE_ENV_PROXY: 'true' }), true);
  assert.equal(envProxyEnabled({ NODE_USE_ENV_PROXY: '0' }), false);
  assert.equal(envProxyEnabled({}), false);
});
