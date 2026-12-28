import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const destination = resolve(process.argv[2] || root);
if (/[\n\r\t]/.test(root)) throw Error('启动路径不能含换行或制表符。');

// 直接取项目 ICO 内嵌的 PNG。部分 Linux 图标加载器不支持这种 ICO。
async function getIcon() {
  const bytes = await readFile(join(root, 'public/icon.ico'));
  let best = null;
  for (let i = 0; i < bytes.readUInt16LE(4); i++) {
    const item = 6 + 16 * i;
    const start = bytes.readUInt32LE(item + 12);
    const data = bytes.subarray(start, start + bytes.readUInt32LE(item + 8));
    if (data.length > 24 && data.readUInt32BE(0) === 0x89504e47 &&
        (!best || data.readUInt32BE(16) > best.readUInt32BE(16))) best = data;
  }
  if (!best) return 'utilities-system-monitor';
  const icon = join(root, 'packaging/linux/icon.png');
  try {
    await writeFile(icon, best, { flag: 'wx' });
  } catch (err) {
    if (err.code !== 'EEXIST') return 'utilities-system-monitor';
  }
  return icon.replaceAll('\\', '\\\\');
}

const icon = await getIcon();
const exec = join(root, 'start.sh').replace(/["`$\\]/g, '\\$&').replaceAll('\\', '\\\\').replaceAll('%', '%%');
await mkdir(destination, { recursive: true });
for (const [name, flag, comment] of [
  ['额度一念', '--desktop', '在浏览器中查看本机用量，重复点击可重新打开'],
  ['停止额度一念', '--stop', '停止当前用户的额度一念桌面服务']
]) {
  const target = join(destination, name + '.desktop');
  const entry = [
    '[Desktop Entry]', 'Type=Application', 'Version=1.0', 'Name=' + name,
    'Comment=' + comment, 'Icon=' + icon, 'Exec=/bin/bash "' + exec + '" ' + flag,
    'Terminal=false', 'Categories=Utility;', 'StartupNotify=false', ''
  ].join('\n');
  try {
    await writeFile(target, entry, { flag: 'wx', mode: 0o755 });
  } catch (err) {
    if (err.code !== 'EEXIST') throw err;
    if (await readFile(target, 'utf8') !== entry) {
      console.error('已保留同名的其他快捷方式，请更换输出目录：' + target);
      process.exitCode = 1;
      continue;
    }
  }
  await chmod(target, 0o755);
  console.log(target);
}
