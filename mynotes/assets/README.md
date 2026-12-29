把发布服务器专用的 `default-tls.crt` 和 `default-tls.key` 放在此目录后运行
`./build-release.sh`。安装器仅会在目标服务器尚无 MyNotes 证书时使用它们。

不要提交私钥到版本库。未提供这两个文件时，`build-release.sh` 会在生成的单个安装包中创建自签名兜底证书；源代码目录不会留下私钥。
