---
description: "在打开 DSH 工作台前，通过指定企业服务解析租户、验证身份并建立会话。"
kind: "package-reference"
---

# DSH 企业登录

[English](README.md) | 中文

## 概述

在目标配置安装企业登录插件并重启 DSH。部署时将允许处理企业账号密码的服务域名写入进程环境变量 `DSH_ENTERPRISE_ORIGINS`。多个地址用逗号分隔，首项是页面默认值。使用 HTTPS 域名，本机测试可填写带端口的 HTTP 回环地址。未配置服务时，工作台保持锁定。

## 本机试用

先在仓库根目录构建项目。首次安装按根目录的 Node 和 pnpm 版本要求执行。

```sh
pnpm install --frozen-lockfile
pnpm run build:artifacts
node packages/host/enterprise-login/tests/demo-service.mjs
```

保留此终端。测试服务在 `127.0.0.1:19191` 监听，每次启动打印一个新的测试密码。在第二个终端从同一目录启动 DSH。

```sh
node apps/cli/lib/bin.js plugin --profile web add /path/to/wxg-prc-cpg-dsh-enterprise-login-1.0.0.tgz
DSH_ENTERPRISE_ORIGINS=http://127.0.0.1:19191 node apps/cli/lib/bin.js web
```

1. 打开 DSH 启动时给出的完整地址。输入企业编码 `DEMO`，点击「解析」即可看到「示例企业」和应用 `DSH`。
2. 点击「保存并去登录」，输入账号 `demo` 和测试服务终端打印的密码。登录成功后进入工作台。
3. 如有多个可信域名，在「高级配置」里填写目标域名即可预览完整登录地址。修改域名或编码后需要重新解析。
4. 在 Web 账号菜单打开「企业账号与登录」可退出。浏览器只保存已确认的连接信息。登录页的「清空本地配置」可删除这些信息。

## 对接企业服务

以下是本项目的测试协议。由 DSH 宿主拼接路径并访问企业服务。所有成功响应返回 HTTP 200 和 JSON，失败返回非 2xx 状态。时间戳使用 Unix 毫秒。企业服务应验证账号或令牌具有当前租户的 DSH 应用访问权，无权访问时返回 403。

| 调用 | 请求 | 成功响应字段 |
|---|---|---|
| `POST /api/enterprise/resolve` | JSON `enterpriseCode`、`appCode`，应用编码可为空 | `tenant: {code,name}`、`appCode` |
| `POST /api/enterprise/login` | JSON `enterpriseCode`、`appCode`、`account`、`password` | 上述租户及应用、`user: {id,name}`、`expiresAt`。测试服务还为直接调用方签发 `accessToken` |
| `GET /api/enterprise/session` | 请求头 `Authorization: Bearer <token>` | 租户、应用、用户、`expiresAt` |

身份服务可在已认证的登录和会话响应中返回 `weknora: {baseUrl}`。这个值是该企业以 `/api/v1` 结尾的完整 WeKnora API 地址，使用 HTTPS，本机测试可用回环 HTTP。浏览器登录后，`GET /enterprise-auth/session` 返回可用地址及 `weknora.authorizationReady`。员工专属宿主使用每次登录验证的员工身份换票。配置了 `DSH_ENTERPRISE_WEKNORA_BINDING` 的实例要求身份与指定员工匹配。如果身份服务返回的地址与部署指定的知识库地址冲突，宿主会拒绝换票。

企业接入时可实现此协议，或在 [宿主适配器](src/provider.ts) 修改路径、字段和响应映射。管理员在启动 Web 或桌面应用的进程环境中配置可信服务。桌面版使用同一套解析与登录表单。

SDK、ACP、Headless 和命令行管理操作通过企业服务验证 `DSH_ENTERPRISE_ACCESS_TOKEN`。有多个服务时，通过 `DSH_ENTERPRISE_SERVICE_ORIGIN` 选择签发该令牌的可信域名。可运行 `dsh headless --help` 验证登录。

## 企业插件市场

设置 `DSH_ENTERPRISE_MARKET_MODE=enterprise`，将 `DSH_ENTERPRISE_MARKET_URL` 指向完整的 HTTPS 目录地址。本机测试可以使用 HTTP 回环地址。部署方要使用固定的公网 HTTP 目录时，还需设置 `DSH_ENTERPRISE_MARKET_ALLOW_HTTP=true`，并在市场服务和市场票据签发器中设置 `allowHttpCatalog: true`。HTTP 连接会明文传输市场票据。企业登录响应需要提供 `accessToken`，宿主在本次登录期间将其保存在内存中。

企业身份服务实现 `POST /api/enterprise/market/session`。宿主使用 Bearer 请求头传递登录令牌，JSON 请求体包含 `audience`（固定为 `dsh-enterprise-market`）和 `catalogUrl`。身份服务根据已验证的会话取得企业、应用与用户，返回 `audience`、`catalogUrl`、`enterpriseCode`、`appCode`、`userId`、Unix 毫秒时间戳 `expiresAt` 以及签发给该目录的 `accessToken`。市场凭据的有效期最长五分钟。宿主容许签发方时钟最多快一秒，并将本地可用时间限制在五分钟内。用户退出时，宿主会取消该会话正在处理的市场请求。

同一宿主可以根据各自的登录会话，为同时在线的不同企业用户提供对应目录。若要将一个配置文件专用于某家企业并允许安装，将包含可信 `origin`、`enterpriseCode` 和 `appCode` 的 JSON 对象写入 `DSH_ENTERPRISE_MARKET_BINDING`。已绑定 WeKnora 的专用配置文件提供相同信息。两处都设置时必须一致。

在员工专用工作站的启动环境设置 `DSH_ENTERPRISE_WEKNORA_PROFILE_MODE=employee` 和 `WEKNORA_AUTH_MODE=enterprise-session`。企业市场绑定可预选企业和应用，员工只需输入账号和密码。已验证的登录响应提供知识库地址。在企业市场绑定里设置可选的 `weknoraBaseUrl` 可以固定目标，并在登录响应省略地址时提供目标。身份服务通过 `POST /api/enterprise/weknora/session` 为当前员工及目标服务签发短期凭据。

每名员工使用独立的操作系统账号或运行环境、DSH 主目录和工作区。使用全新主目录，或使用原本就由该员工独享的主目录。首次交互登录成功后，宿主将签发来源、企业、应用和员工 ID 写入 `$DSH_HOME/state/enterprise-login/employee.json`，其中仅保存身份标识。后续登录和命令行认证会检查这份归属记录，退出、重启或修改 profile 配置后仍然生效。更换员工时应为其创建新的主目录及工作区。共享市场实例沿用市场身份模式。显式员工绑定继续限制只有指定员工可以登录。

## 模型体验

该插件验证访问者身份，不向模型提供输入。

#### 对 KV 缓存的影响

模型请求内容保持一致。

## 已知限制与延后事项

- 宿主将企业登录限制在本次 DSH 实例与原有操作员凭据上。宿主取企业有效期和八小时上限中的较短者，到期、退出或重启后需重新登录。会话有效期内企业侧的主动撤销尚未同步至已建立的 Web 会话。企业身份验证不提供企业成员之间的工作区隔离。
