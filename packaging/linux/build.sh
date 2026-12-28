#!/usr/bin/env bash
# 用官方 Node 归档构建 Linux x64 免安装包。仅发布列出的文件，不复制 data/。
set -euo pipefail
cd -- "$(dirname -- "$0")/../.."
umask 077
version=v24.24.0
node_dir=node-$version-linux-x64
sha=e18f625c59096773a08eabc889e41a9b44a265478ca3ad36441b66f8216dde17
name=QuotaMind-Linux-x64
mkdir -p dist
stage=$(mktemp -d "$PWD/dist/build.XXXXXXXX")
trap 'rm -rf -- "$stage"' EXIT
archive=${1:-"$stage/node.tar.xz"}
if [[ $# -eq 0 ]]; then
  wget -nv --tries=2 --timeout=40 -O "$archive" "https://nodejs.org/dist/$version/$node_dir.tar.xz"
fi
printf '%s  %s\n' "$sha" "$archive" | sha256sum -c -
app="$stage/$name"
mkdir -p "$app"/{lib,public/vendor/licenses,packaging/linux,docs,runtime}
tar -xJf "$archive" --strip-components=1 -C "$app/runtime" "$node_dir/bin/node" "$node_dir/LICENSE"
cp LICENSE package.json server.mjs start.sh 启动额度一念.sh 停止额度一念.sh "$app/"
cp packaging/linux/README.md "$app/使用说明.md"
cp packaging/linux/{desktop,shortcuts}.mjs "$app/packaging/linux/"
cp lib/*.mjs "$app/lib/"
cp public/*.{js,css,html,ico,json} "$app/public/"
cp public/vendor/{echarts.min.js,lucide.min.js,README.md} "$app/public/vendor/"
cp public/vendor/licenses/*.txt "$app/public/vendor/licenses/"
cp docs/{demo.html,usage.md} "$app/docs/"
chmod 755 "$app"/*.sh "$app/runtime/bin/node"
(cd "$app" && bash start.sh --check)
tar --sort=name --owner=0 --group=0 --numeric-owner --mode='u+rwX,go+rX,go-w' -C "$stage" -cf - "$name" | gzip -n -4 > "$stage/$name.tar.gz"
mv "$stage/$name.tar.gz" "dist/$name.tar.gz"
(cd dist && sha256sum "$name.tar.gz" > "$name.tar.gz.sha256")
printf '已生成 %s/dist/%s.tar.gz\n' "$PWD" "$name"
