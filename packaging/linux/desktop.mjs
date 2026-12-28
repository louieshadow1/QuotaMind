import net from 'node:net';
import { spawn } from 'node:child_process';
import { lstat, unlink } from 'node:fs/promises';
import { dirname } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const [, , role, action] = process.argv;
if (!['owner', 'client'].includes(role) || process.env.QUOTA_BOARD_DESKTOP !== '1') {
  throw Error('请通过 bash start.sh --desktop 启动。');
}
// 相对的 Unix 套接字名在很长的中文目录里也适用。目录权限由 start.sh 设为 0700。
process.chdir(dirname(process.env.QUOTA_BOARD_DATA));
const control = './desktop.sock';
const gui = Boolean(process.env.DISPLAY || process.env.WAYLAND_DISPLAY);
function notify(text) {
  console.error('[额度一念] ' + text);
  if (!gui || action === '--status') return;
  const notice = spawn('notify-send', ['额度一念', text], { stdio: 'ignore' });
  notice.on('error', () => {});
  notice.unref();
}

function show(port) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error('无效端口');
  const url = 'http://127.0.0.1:' + port;
  console.log('额度一念 ' + url);
  if (action !== '--desktop' || !gui || process.env.QUOTAMIND_NO_OPEN === '1') return;
  const child = spawn('xdg-open', [url], { detached: true, stdio: 'ignore' });
  child.once('error', () => notify('请用浏览器打开 ' + url));
  child.once('exit', code => { if (code) notify('请用浏览器打开 ' + url); });
  child.unref();
}

function listen(server, address) {
  return new Promise((resolve, reject) => {
    const fail = err => { server.off('listening', ready); reject(err); };
    const ready = () => { server.off('error', fail); resolve(); };
    server.once('error', fail).once('listening', ready).listen(address);
  });
}

async function runPanel() {
  const leftover = await lstat(control).catch(err => {
    if (err.code !== 'ENOENT') throw err;
  });
  if (leftover) {
    if (!leftover.isSocket()) throw Error('控制路径被普通文件占用');
    await unlink(control);
  }
  const { createApp } = await import('../../server.mjs');
  const { server, port } = await createApp({ env: { ...process.env, PORT: '' } });
  const host = '127.0.0.1';
  try {
    await listen(server, { host, port });
  } catch (err) {
    if (err.code !== 'EADDRINUSE') throw err;
    // 让内核分配空闲端口，始终只打开本进程已经绑定的地址。
    await listen(server, { host, port: 0 });
  }
  const actual = server.address().port;
  let closing = false;
  const ipc = net.createServer(socket => {
    socket.setTimeout(3000, () => socket.destroy());
    socket.on('error', () => socket.destroy());
    socket.once('data', command => {
      if (command[0] === 1) shutdown(socket);
      else socket.end(String(actual));
    });
  });
  function shutdown(reply) {
    if (closing) { reply?.end('stopping'); return; }
    closing = true;
    ipc.close();
    server.close(() => reply?.end('stopped'));
    setTimeout(() => server.closeAllConnections(), 3500).unref();
  }
  try {
    await listen(ipc, control);
  } catch (err) {
    server.close();
    throw err;
  }
  process.once('SIGINT', () => shutdown());
  process.once('SIGTERM', () => shutdown());
  show(actual);
}

function request() {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(control);
    let data = '';
    socket.setTimeout(6000, () => socket.destroy(Error('控制连接超时')));
    socket.on('error', reject);
    socket.once('connect', () => socket.write(Buffer.from([action === '--stop' ? 1 : 0])));
    socket.on('data', buf => { data += buf; });
    socket.once('end', () => resolve(data));
  });
}

async function contactPanel() {
  for (let i = 0; ; i++) {
    try {
      const data = await request();
      if (action === '--stop') {
        if (!['stopped', 'stopping'].includes(data)) throw Error('未确认退出');
        notify(data === 'stopped' ? '面板已停止。' : '面板正在退出。');
      } else show(Number(data));
      return;
    } catch (err) {
      if (i >= 60 || !['ENOENT', 'ECONNREFUSED'].includes(err.code)) throw err;
      await delay(100);
    }
  }
}

try {
  if (role === 'owner') await runPanel();
  else await contactPanel();
} catch (err) {
  notify('面板操作失败，请检查数据目录和本机端口。' + (err.code || ''));
  process.exitCode = 1;
}
