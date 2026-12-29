# MyNotes

MyNotes 是一个面向 Ubuntu 24.04 私有服务器的简化笔记本：PAM 登录、Linux 组授权、TLS、加密数据文件和三层笔记树。

## 安装

在发布目录内以 root 身份执行：

```bash
./install.sh
```

安装器会创建 `mynotes` 用户组和 `mynotes-svc` 服务账户、`/var/lib/mynotes` 加密数据目录、`/etc/mynotes` 密钥/证书目录以及 `mynotes.service`。服务监听 `https://<host>:6543`。由 `build-release.sh` 生成的 x86_64 安装包内置 Node.js 运行时，目标 Ubuntu 24.04 不需要预先安装 Node。

若发布包中有 `assets/default-tls.crt` 和 `assets/default-tls.key`，且目标证书不存在，安装器会安装它们；已有成对证书绝不会被覆盖。仓库刻意不包含共享私钥：打包时未提供证书，`build-release.sh` 会仅在该安装包内生成一份自签名兜底证书。请在打包前把域名对应的正式证书放入 `assets/`，以避免浏览器证书提示。

## 用户管理

系统管理员运行：

```bash
mynotesctl
```

进入中文菜单创建、禁用、重置或删除笔记用户。普通用户会被加入 `mynotes` 组，并配置 `/usr/sbin/nologin` shell；他们只能登录 MyNotes，不能通过 SSH、console 或 shell 登录 Linux。`sudo` 组成员自动是笔记管理员。

## 开发验证

不安装 PAM 时，可用仅绑定 localhost 的开发模式启动：

```bash
MYNOTES_HTTP=1 MYNOTES_DEV_AUTH=1 MYNOTES_DEV_PASSWORD=demo \
MYNOTES_DATA_DIR=/tmp/mynotes-data MYNOTES_KEY_FILE=/tmp/mynotes-data/key \
node server.js
```

使用任意符合 Linux 用户名格式的用户名和密码 `demo` 登录。此模式只用于开发，生产服务拒绝启动 `MYNOTES_DEV_AUTH`。
