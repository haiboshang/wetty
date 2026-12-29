#!/usr/bin/env bash
set -euo pipefail

SOURCE_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
OUT_FILE=${1:-"$SOURCE_DIR/mynotes-installer.bin"}
STAGE=$(mktemp -d)
trap 'rm -rf "$STAGE"' EXIT

NODE_BINARY=${MYNOTES_NODE_BINARY:-$(command -v node || true)}
[[ -n "$NODE_BINARY" && -x "$NODE_BINARY" ]] || { echo "未找到可打包的 Node.js 运行时。" >&2; exit 1; }
"$NODE_BINARY" -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 20 ? 0 : 1)' || { echo "需要 Node.js 20 或更高版本来生成安装包。" >&2; exit 1; }
[[ $(uname -m) == x86_64 ]] || { echo "当前打包流程仅提供 x86_64 Ubuntu 运行时。请在目标架构机器上重新打包。" >&2; exit 1; }

make -C "$SOURCE_DIR" build
install -d "$STAGE/mynotes/assets" "$STAGE/mynotes/bin" "$STAGE/mynotes/runtime"
for file in README.md server.js package.json install.sh mynotes.service pam.d.mynotes mynotesctl; do
  install -m 0644 "$SOURCE_DIR/$file" "$STAGE/mynotes/$file"
done
chmod 0755 "$STAGE/mynotes/install.sh" "$STAGE/mynotes/mynotesctl"
install -m 0755 "$SOURCE_DIR/bin/mynotes-pam-auth" "$STAGE/mynotes/bin/mynotes-pam-auth"
install -m 0755 "$NODE_BINARY" "$STAGE/mynotes/runtime/node"
if [[ -f "$SOURCE_DIR/assets/default-tls.crt" || -f "$SOURCE_DIR/assets/default-tls.key" ]]; then
  [[ -f "$SOURCE_DIR/assets/default-tls.crt" && -f "$SOURCE_DIR/assets/default-tls.key" ]] || { echo "默认 TLS 证书不完整。" >&2; exit 1; }
  install -m 0644 "$SOURCE_DIR/assets/default-tls.crt" "$STAGE/mynotes/assets/default-tls.crt"
  install -m 0600 "$SOURCE_DIR/assets/default-tls.key" "$STAGE/mynotes/assets/default-tls.key"
else
  # A package-specific fallback satisfies offline installation without putting
  # a reusable private key in the source repository.  Supply real files above
  # when a browser-trusted certificate is available.
  cert_cn=${MYNOTES_CERT_CN:-mynotes.local}
  openssl req -x509 -newkey rsa:3072 -sha256 -nodes -days 365 \
    -subj "/CN=${cert_cn}" -addext "subjectAltName=DNS:${cert_cn}" \
    -keyout "$STAGE/mynotes/assets/default-tls.key" \
    -out "$STAGE/mynotes/assets/default-tls.crt" >/dev/null 2>&1
  chmod 0600 "$STAGE/mynotes/assets/default-tls.key"
  chmod 0644 "$STAGE/mynotes/assets/default-tls.crt"
  echo "已生成并打包一个自签名兜底 TLS 证书（CN: $cert_cn）。"
fi
tar -C "$STAGE" -czf "$STAGE/payload.tar.gz" mynotes
{
  sed '/^__MYNOTES_PAYLOAD_BELOW__$/q' "$SOURCE_DIR/installer.stub"
  base64 -w 76 "$STAGE/payload.tar.gz"
} > "$OUT_FILE"
chmod 0755 "$OUT_FILE"
echo "已生成自安装包：$OUT_FILE"
echo "已内置 Node.js $($NODE_BINARY --version)（x86_64），目标机无需安装 Node.js。"
