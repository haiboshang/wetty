#!/usr/bin/env bash
set -euo pipefail

SOURCE_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
INSTALL_DIR=/opt/mynotes
DATA_DIR=/var/lib/mynotes
ETC_DIR=/etc/mynotes
SERVICE_USER=mynotes-svc
SERVICE_GROUP=mynotes-svc
NOTES_GROUP=mynotes
PACKAGED_NODE="$SOURCE_DIR/runtime/node"

die() { echo "安装失败：$*" >&2; exit 1; }
[[ ${EUID} -eq 0 ]] || die "请使用 sudo ./install.sh 运行。"
if [[ -x "$PACKAGED_NODE" ]]; then
  NODE_BINARY="$PACKAGED_NODE"
elif command -v node >/dev/null; then
  NODE_BINARY=$(command -v node)
else
  die "安装包未包含 Node 运行时，且系统没有 Node.js 20 或更高版本。请使用 build-release.sh 重新打包。"
fi
"$NODE_BINARY" -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 20 ? 0 : 1)' || die "内置或系统 Node.js 版本低于 20。"
command -v openssl >/dev/null || die "需要 openssl。"

getent group "$NOTES_GROUP" >/dev/null || groupadd --system "$NOTES_GROUP"
getent group "$SERVICE_GROUP" >/dev/null || groupadd --system "$SERVICE_GROUP"
id "$SERVICE_USER" >/dev/null 2>&1 || useradd --system --gid "$SERVICE_GROUP" --home-dir /nonexistent --shell /usr/sbin/nologin "$SERVICE_USER"

if [[ ! -x "$SOURCE_DIR/bin/mynotes-pam-auth" ]]; then
  command -v make >/dev/null || die "缺少 PAM 辅助程序且系统没有 make。请使用 build-release.sh 打包后的安装器。"
  make -C "$SOURCE_DIR" build
fi

install -d -m 0755 "$INSTALL_DIR"
install -m 0644 "$SOURCE_DIR/server.js" "$INSTALL_DIR/server.js"
install -m 0644 "$SOURCE_DIR/package.json" "$INSTALL_DIR/package.json"
install -d -m 0755 "$INSTALL_DIR/runtime"
install -o root -g root -m 0755 "$NODE_BINARY" "$INSTALL_DIR/runtime/node"
if [[ ! -x "$PACKAGED_NODE" ]]; then
  echo "安装包未内置 Node，已复制系统 Node 到服务目录：$NODE_BINARY"
fi
install -d -m 0755 /usr/local/libexec
install -o root -g root -m 4755 "$SOURCE_DIR/bin/mynotes-pam-auth" /usr/local/libexec/mynotes-pam-auth
install -o root -g root -m 0755 "$SOURCE_DIR/mynotesctl" /usr/local/bin/mynotesctl

install -d -o "$SERVICE_USER" -g "$SERVICE_GROUP" -m 0700 "$DATA_DIR"
install -d -o root -g "$SERVICE_GROUP" -m 0750 "$ETC_DIR" "$ETC_DIR/tls"
if [[ ! -f "$ETC_DIR/master.key" ]]; then
  umask 077
  openssl rand -hex 32 > "$ETC_DIR/master.key"
fi
chown "$SERVICE_USER:$SERVICE_GROUP" "$ETC_DIR/master.key"
chmod 0600 "$ETC_DIR/master.key"

CERT="$ETC_DIR/tls/mynotes.crt"
KEY="$ETC_DIR/tls/mynotes.key"
if [[ -f "$CERT" || -f "$KEY" ]]; then
  [[ -f "$CERT" && -f "$KEY" ]] || die "证书或私钥只存在其中一个；为避免误覆盖，请先修复 $ETC_DIR/tls。"
  echo "已检测到现有 TLS 证书，保持不变。"
elif [[ -f "$SOURCE_DIR/assets/default-tls.crt" || -f "$SOURCE_DIR/assets/default-tls.key" ]]; then
  [[ -f "$SOURCE_DIR/assets/default-tls.crt" && -f "$SOURCE_DIR/assets/default-tls.key" ]] || die "发布包中的默认 TLS 证书不完整。"
  install -o "$SERVICE_USER" -g "$SERVICE_GROUP" -m 0644 "$SOURCE_DIR/assets/default-tls.crt" "$CERT"
  install -o "$SERVICE_USER" -g "$SERVICE_GROUP" -m 0600 "$SOURCE_DIR/assets/default-tls.key" "$KEY"
  echo "已安装发布包预置 TLS 证书。"
else
  hostname_value=$(hostname -f 2>/dev/null || hostname)
  openssl req -x509 -newkey rsa:3072 -sha256 -nodes -days 365 \
    -subj "/CN=${hostname_value}" \
    -keyout "$KEY" -out "$CERT" >/dev/null 2>&1
  chown "$SERVICE_USER:$SERVICE_GROUP" "$CERT" "$KEY"
  chmod 0644 "$CERT"; chmod 0600 "$KEY"
  echo "未发现预置证书，已在本机生成自签名兜底证书。"
fi
if ! runuser -u "$SERVICE_USER" -- test -r "$CERT" || ! runuser -u "$SERVICE_USER" -- test -r "$KEY"; then
  die "TLS 证书存在但 $SERVICE_USER 无读取权限。安装器不会覆盖已有证书；请授予该服务账户只读权限后重试。"
fi

install -o root -g root -m 0644 "$SOURCE_DIR/pam.d.mynotes" /etc/pam.d/mynotes
install -o root -g root -m 0644 "$SOURCE_DIR/mynotes.service" /etc/systemd/system/mynotes.service
cat > "$ETC_DIR/mynotes.env" <<EOF
MYNOTES_HOST=0.0.0.0
MYNOTES_PORT=6543
MYNOTES_DATA_DIR=$DATA_DIR
MYNOTES_KEY_FILE=$ETC_DIR/master.key
MYNOTES_TLS_CERT=$CERT
MYNOTES_TLS_KEY=$KEY
MYNOTES_PAM_HELPER=/usr/local/libexec/mynotes-pam-auth
EOF
chown root:"$SERVICE_GROUP" "$ETC_DIR/mynotes.env"
chmod 0640 "$ETC_DIR/mynotes.env"

# Deny every SSH access path for ordinary notebook users. sudo administrators
# are not normally put in the mynotes group, so their existing SSH access stays intact.
install -d -m 0755 /etc/ssh/sshd_config.d
cat > /etc/ssh/sshd_config.d/90-mynotes-no-login.conf <<'EOF'
Match Group mynotes
    PasswordAuthentication no
    PubkeyAuthentication no
    KbdInteractiveAuthentication no
    ForceCommand /usr/sbin/nologin
EOF
if command -v sshd >/dev/null && ! sshd -t; then
  rm -f /etc/ssh/sshd_config.d/90-mynotes-no-login.conf
  die "生成的 SSH 限制配置未通过 sshd -t 校验，已回滚该配置。"
fi

systemctl daemon-reload
systemctl enable --now mynotes.service
if systemctl is-active --quiet ssh; then systemctl reload ssh; fi
if systemctl is-active --quiet sshd; then systemctl reload sshd; fi
echo "MyNotes 安装完成： https://$(hostname -f 2>/dev/null || hostname):6543/"
echo "运行 'sudo mynotesctl' 创建笔记用户。"
