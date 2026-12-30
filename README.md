# Mastodon → X 自动转发

单向把 Mastodon 账号的**新公开帖**转发到 X（Twitter）。只依赖 Mastodon 官方 API 和 X API v2，不需要浏览器自动化，也不需要第三方桥接服务。

> 不想让本机常驻的话，有一个功能等价的 [Cloudflare Workers 版](workers/README.md)，部署后由 Cron Trigger 运行。

## 为什么不用现成桥

早年流行的 moa.party、crossposter.masto.donte.com.br 等公共桥基本都已停止服务，主要原因是 X API 改为付费且限制严格。现在可靠的路线只有三种：

1. **自托管脚本**（本目录）：最灵活，免费，缺点是要自己申请 X API 权限。
2. **n8n / Zapier / Make**：可视化工作流，Mastodon 触发 + X 发布，适合不想写代码的人；X 节点同样受 API 额度限制。
3. **Buffer / Metricool**：原生支持 Mastodon 和 X 多平台发布，但只对“在工具里新建的帖子”生效，不能自动搬运已发内容。

## 前置准备

### 1. Mastodon 访问令牌

登录你的实例 → 首选项 → 开发 → 新建应用：

- 应用名随意，比如 `x-bridge`
- 权限只勾 **`read:statuses`**
- 保存后复制 **访问令牌**

### 2. X API 凭据

1. 在 <https://developer.x.com> 创建 Project 和 App。
2. App 的 User authentication 设置为 **Read and write**。
3. 生成 **API Key / API Secret** 和 **Access Token / Access Token Secret**（OAuth 1.0a）。
4. 注意 X 免费档的写入额度（目前约 500 帖/月）。如果额度或权限不支持媒体上传，在 `.env` 里设 `SKIP_MEDIA=true` 只转发文字。

## 安装

```bash
cd /path/to/mastodon-to-x
python3 -m venv .venv
./.venv/bin/pip install -r requirements.txt
cp .env.example .env
```

编辑 `.env`，填入两组凭据和 `MASTODON_ACCOUNT`（本实例内的账号名，不带 `@`）。

## 使用

```bash
# 记录当前最新帖为水位，避免把历史帖刷到 X
./.venv/bin/python bridge.py --init

# 先看看新帖会被转成什么样，不调用 X
./.venv/bin/python bridge.py --dry-run

# 处理一次（适合 cron / launchd）
./.venv/bin/python bridge.py --once

# 常驻轮询（默认 90 秒）
./.venv/bin/python bridge.py
```

水位和已转发记录保存在 `state.json`，删掉它会导致下次启动重新初始化水位。

## 用 launchd 定时运行（macOS）

复制 `com.example.mastodon-to-x.plist.example` 到 `~/Library/LaunchAgents/com.example.mastodon-to-x.plist`，按需改路径，然后：

```bash
launchctl load ~/Library/LaunchAgents/com.example.mastodon-to-x.plist
```

日志在 `/tmp/mastodon-to-x.log` 和 `/tmp/mastodon-to-x.err`。

## 默认行为

- 只转发 `public` 帖；`unlisted`、`private`、`direct` 一律跳过（可用 `ALLOW_UNLISTED` 放开 unlisted）。
- 跳过回复、转推、带内容警告（CW）的帖、标记敏感的帖，以及含 `#no-x` / `#nobot` 的帖。
- 正文从 HTML 转纯文本，保留换行、完整链接、话题标签和 `@user` 提及。
- 超过 X 长度限制时按加权长度截断（CJK/emoji 记 2），末尾附原帖链接。
- 最多转发 4 张图片，Mastodon 的图片描述会写成 X 的 alt text；视频和 GIFV 不转发。
- 修改过的 Mastodon 帖不会重新同步，因为状态 ID 不变。
- 转发失败（限流、网络错误等）会保留水位，下一轮重试；连续失败 3 次才跳过该帖。

## 已知坑

- **X 拒绝重复内容**：连续转发两条文字完全相同的帖会返回 403，日志里能看到 `duplicate content`。
- **跨站 @ 提及会误圈人**：Mastodon 的 `@user` 在 X 上可能对应另一个人，介意的话可以在 Mastodon 侧避免使用提及，或自行改 `to_plain_text` 把提及改写成 `user@instance`。
- **额度**：X 免费档每月写入额度有限，转发量大时需要升级或降低转发频率；媒体上传是否可用取决于当前档位，失败时会退化为纯文字（也可主动设 `SKIP_MEDIA=true`）。
- **不要和 X→Mastodon 的反向桥同时开**，否则可能来回循环。需要双向同步时，务必给转发帖打标记并在两端过滤。
