---
kind: upgrade-guide
description: "通过可选插件为 DSH 工作台启用企业登录。"
---

# 配置企业登录

[English](guide.md) | 中文

## 变更

Web 和桌面工作台默认使用 DSH 自带的启动凭据。配置启用企业登录插件后，工作台还会验证企业账号。

## 迁移

使用旧版内置企业登录的共享实例应先在原配置安装并启用独立登录包，再升级并重启。

1. 将企业身份服务地址写入 DSH 启动环境的 `DSH_ENTERPRISE_ORIGINS`。服务需要实现[企业登录协议](../../../../packages/host/enterprise-login/README.zh.md)。
2. 使用该配置的管理员，在工作台的「插件」页添加本地安装包，或执行 `dsh plugin --profile web add ./wxg-prc-cpg-dsh-enterprise-login-1.0.0.tgz`。在桌面版使用 Desktop 配置的插件管理。
3. 完全重启对应实例，从启动地址或桌面窗口验证企业登录。已启用企业登录的 Web 主目录使用管理命令和非交互配置时需要 `DSH_ENTERPRISE_ACCESS_TOKEN`。卸载插件后重启可恢复 DSH 原生登录。
