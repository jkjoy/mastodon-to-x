# Mastodon → X 自动转发（Cloudflare Workers 版）

不依赖本机常驻进程：Cron Trigger 每 2 分钟唤醒 Worker，从 Mastodon 拉新帖，经 KV 里的水位去重后发到 X。功能与 [Python 版](../README.md) 一致。

## 架构

```
Cron (*/2 * * * *) → scheduled()
                        ├─ GET  Mastodon /api/v1/accounts/:id/statuses?since_id=...
                        ├─ 过滤 / HTML→纯文本 / 加权长度截断
                        ├─ POST upload.twitter.com 1.1/media/upload（图片，可选）
                        ├─ POST api.x.com 2/tweets
                        └─ KV: { accountId, lastStatusId, posted, failures }
```

OAuth 1.0a 签名在 Worker 内用 Web Crypto 的 HMAC-SHA1 完成，无第三方依赖。`test/core.test.mjs` 里的签名结果与 Twitter 官方测试向量一致，`test/oauth-worker.js` 可在本地 workerd 里复算同一条向量。

## 部署

### 1. 创建 KV 并填配置

```bash
cd workers
npm install
wrangler login
wrangler kv namespace create STATE
```

把命令返回的 `id` 填到 `wrangler.jsonc` 的 `kv_namespaces[0].id`，同时改掉 `vars` 里的 `MASTODON_BASE` 和 `MASTODON_ACCOUNT`。

### 2. 写入密钥

```bash
wrangler secret put MASTODON_TOKEN      # Mastodon 应用令牌，scope: read:statuses
wrangler secret put X_API_KEY
wrangler secret put X_API_SECRET
wrangler secret put X_ACCESS_TOKEN
wrangler secret put X_ACCESS_SECRET
wrangler secret put MANUAL_TOKEN        # 自定义一串随机字符，用于手动触发 /run 和查看 /state
```

X 凭据是 OAuth 1.0a 的 API Key / Secret 和 Access Token / Secret，App 权限需要 Read and write。

### 3. 测试与部署

```bash
npm test                # HTML 转换、截断、过滤、OAuth 签名
wrangler deploy
wrangler tail           # 观察 cron 日志
```

部署后第一次 cron 只会把当前最新帖记为水位，不会把历史帖刷到 X。

### 4. 手动验证 / 触发

```bash
BASE=https://mastodon-to-x.<你的子域>.workers.dev
TOKEN=<MANUAL_TOKEN>

curl -H "Authorization: Bearer $TOKEN" "$BASE/state"
curl -X POST -H "Authorization: Bearer $TOKEN" "$BASE/run?dry=1"   # 只返回预览，不发布
curl -X POST -H "Authorization: Bearer $TOKEN" "$BASE/run"         # 真正发布
```

`/run?dry=1` 不会推进水位，适合先检查文本转换和媒体处理。`/` 是无需鉴权的健康检查。

## 本地开发

```bash
cp .dev.vars.example .dev.vars   # 填入测试凭据
npm run dev                       # wrangler dev --test-scheduled
```

触发一次 scheduled：

```bash
curl "http://127.0.0.1:8787/__scheduled?cron=*%2F2+*+*+*+*"
```

## 与 Python 版的差异

| | Python + launchd | Cloudflare Workers |
|---|---|---|
| 运行位置 | 本机 | Cloudflare 边缘 |
| 状态 | `state.json` | KV |
| 触发 | launchd 每 2 分钟 | Cron Trigger 每 2 分钟 |
| 断点续跑 | 有 | 有（KV 水位） |
| 维护 | 需要机器常开 | 部署后无需维护 |

## 限制与坑

- **KV 是最终一致的**：极端情况下相邻两次 cron 可能读到旧水位，导致重复处理。重复推文会被 X 以 `duplicate content` 拒绝，代码会自动跳过，不会无限重试。需要严格单飞时可以改用 Durable Object（用 `blockConcurrencyWhile` + storage）或 D1。
- **免费额度**：Workers 免费版单次 CPU 约 10ms、子请求 50 次；转发 4 张图大约用 12 次子请求，够用。X 免费档写入额度约 500 帖/月。
- **视频不转发**：只处理 `type === "image"` 的附件，GIFV/视频会跳过；GIF 图片可以上传。
- **Cloudflare 出口 IP**：个别 Mastodon 实例或 X 可能对数据中心 IP 有额外风控。用 `wrangler tail` 看状态码；如果是 403 challenge，考虑换自建反代或回到本机版。
- **workers.dev 访问**：部分地区网络访问 `*.workers.dev` 不稳定，但 cron 由 Cloudflare 内部触发，不受影响；只有手动 `/run` 需要可达，必要时给 Worker 绑自定义域名。
- 修改过的 Mastodon 帖不会重新同步（状态 ID 不变）；跨站 `@user` 在 X 上可能误圈人；不要和 X→Mastodon 反向桥同时开。
