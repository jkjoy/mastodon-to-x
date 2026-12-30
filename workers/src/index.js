import { compose, oauthHeader, shouldForward } from "./core.js";

class HttpError extends Error {
  constructor(status, body) {
    super(`HTTP ${status}: ${body.slice(0, 300)}`);
    this.name = "HttpError";
    this.status = status;
    this.body = body;
  }
}

function readConfig(env) {
  const required = {
    MASTODON_BASE: env.MASTODON_BASE,
    MASTODON_TOKEN: env.MASTODON_TOKEN,
    MASTODON_ACCOUNT: env.MASTODON_ACCOUNT,
    X_API_KEY: env.X_API_KEY,
    X_API_SECRET: env.X_API_SECRET,
    X_ACCESS_TOKEN: env.X_ACCESS_TOKEN,
    X_ACCESS_SECRET: env.X_ACCESS_SECRET,
  };
  const missing = Object.entries(required)
    .filter(([, value]) => !value)
    .map(([key]) => key);
  if (missing.length) throw new Error(`缺少环境变量: ${missing.join(", ")}`);

  return {
    mastodonBase: required.MASTODON_BASE.replace(/\/+$/, ""),
    mastodonToken: required.MASTODON_TOKEN,
    mastodonAccount: required.MASTODON_ACCOUNT.replace(/^@/, ""),
    xKey: required.X_API_KEY,
    xSecret: required.X_API_SECRET,
    xToken: required.X_ACCESS_TOKEN,
    xTokenSecret: required.X_ACCESS_SECRET,
    includeLink: env.INCLUDE_LINK !== "false",
    allowUnlisted: env.ALLOW_UNLISTED === "true",
    allowSensitive: env.ALLOW_SENSITIVE === "true",
    allowCw: env.ALLOW_CW === "true",
    skipMedia: env.SKIP_MEDIA === "true",
    skipReplies: env.SKIP_REPLIES !== "false",
    skipTags: (env.SKIP_TAGS ?? "no-x,nobot")
      .split(",")
      .map((tag) => tag.trim().replace(/^#/, "").toLowerCase())
      .filter(Boolean),
  };
}

// ---------------------------------------------------------------- mastodon

async function mastodonGet(cfg, path, params = {}) {
  const url = new URL(path, cfg.mastodonBase);
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== "") {
      url.searchParams.set(key, String(value));
    }
  }
  const response = await fetch(url, {
    headers: {
      Authorization: `Bearer ${cfg.mastodonToken}`,
      Accept: "application/json",
    },
  });
  const text = await response.text();
  if (!response.ok) throw new HttpError(response.status, text);
  return JSON.parse(text);
}

async function lookupAccount(cfg) {
  const account = await mastodonGet(cfg, "/api/v1/accounts/lookup", {
    acct: cfg.mastodonAccount,
  });
  return account.id;
}

function fetchStatuses(cfg, accountId, sinceId, limit = 20) {
  return mastodonGet(cfg, `/api/v1/accounts/${accountId}/statuses`, {
    exclude_replies: "true",
    exclude_reblogs: "true",
    limit,
    since_id: sinceId,
  });
}

// ---------------------------------------------------------------- x

async function xRequest(cfg, url, { json, form } = {}) {
  const headers = {
    Authorization: await oauthHeader({
      method: "POST",
      url,
      consumerKey: cfg.xKey,
      consumerSecret: cfg.xSecret,
      token: cfg.xToken,
      tokenSecret: cfg.xTokenSecret,
    }),
  };

  let body;
  if (json !== undefined) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(json);
  } else {
    body = form;
  }

  const response = await fetch(url, { method: "POST", headers, body });
  const text = await response.text();
  if (!response.ok) throw new HttpError(response.status, text);
  return text ? JSON.parse(text) : {};
}

const IMAGE_TYPES = new Set(["image/jpeg", "image/png", "image/webp", "image/gif"]);
const EXTENSION_TYPES = {
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
  gif: "image/gif",
};

async function downloadImage(url) {
  const response = await fetch(url, { headers: { Accept: "image/*" } });
  if (!response.ok) throw new HttpError(response.status, `image ${url}`);

  let mime = (response.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
  if (!mime) {
    const ext = new URL(url).pathname.split(".").pop()?.toLowerCase();
    mime = EXTENSION_TYPES[ext] || "image/jpeg";
  }
  if (!IMAGE_TYPES.has(mime)) {
    console.warn(`不支持的图片类型 ${mime}: ${url}`);
    return null;
  }

  const buffer = await response.arrayBuffer();
  const limit = mime === "image/gif" ? 15 * 1024 * 1024 : 5 * 1024 * 1024;
  if (buffer.byteLength > limit) {
    console.warn(`图片超过 X 大小限制（${buffer.byteLength} bytes），跳过: ${url}`);
    return null;
  }
  return { bytes: buffer, mime };
}

async function uploadMedia(cfg, bytes, mime, altText) {
  const form = new FormData();
  form.append("media", new Blob([bytes], { type: mime }), "media");
  form.append("media_category", mime === "image/gif" ? "tweet_gif" : "tweet_image");

  const upload = await xRequest(cfg, "https://upload.twitter.com/1.1/media/upload.json", {
    form,
  });
  const mediaId = upload.media_id_string;

  if (altText) {
    try {
      await xRequest(cfg, "https://upload.twitter.com/1.1/media/metadata/create.json", {
        json: { media_id_string: mediaId, alt_text: { text: altText.slice(0, 1000) } },
      });
    } catch (error) {
      console.warn(`设置图片 alt 失败（不影响发布）: ${error.message}`);
    }
  }
  return mediaId;
}

async function postTweet(cfg, text, mediaIds) {
  const payload = { text };
  if (mediaIds.length) payload.media = { media_ids: mediaIds };
  const result = await xRequest(cfg, "https://api.x.com/2/tweets", { json: payload });
  return result.data.id;
}

async function forward(cfg, status) {
  const mediaIds = [];
  if (!cfg.skipMedia) {
    for (const attachment of (status.media_attachments || []).slice(0, 4)) {
      if (attachment.type !== "image" || !attachment.url) continue;
      try {
        const image = await downloadImage(attachment.url);
        if (image) {
          mediaIds.push(await uploadMedia(cfg, image.bytes, image.mime, attachment.description));
        }
      } catch (error) {
        console.warn(`处理图片失败 ${attachment.url}: ${error.message}`);
      }
    }
  }
  const text = compose(status, cfg.includeLink, cfg.allowCw);
  return postTweet(cfg, text, mediaIds);
}

// ---------------------------------------------------------------- state

function prunePosted(posted) {
  const ids = Object.keys(posted);
  if (ids.length <= 500) return posted;
  ids.sort((a, b) => (BigInt(a) < BigInt(b) ? -1 : BigInt(a) > BigInt(b) ? 1 : 0));
  return Object.fromEntries(ids.slice(-500).map((id) => [id, posted[id]]));
}

function saveState(env, state) {
  return env.STATE.put("state", JSON.stringify(state));
}

// ---------------------------------------------------------------- runner

export async function runOnce(env, { dryRun = false } = {}) {
  const cfg = readConfig(env);
  const state = (await env.STATE.get("state", "json")) || {};
  state.posted ||= {};
  state.failures ||= {};

  const accountId = state.accountId || (await lookupAccount(cfg));
  state.accountId = accountId;

  const statuses = await fetchStatuses(cfg, accountId, state.lastStatusId);
  statuses.sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : BigInt(a.id) > BigInt(b.id) ? 1 : 0));

  // 首次运行只记录水位，避免把历史帖一次性刷到 X
  if (!state.lastStatusId) {
    const newest = statuses.at(-1);
    if (newest) {
      state.lastStatusId = newest.id;
      if (!dryRun) await saveState(env, state);
    }
    return {
      bootstrapped: newest?.id ?? null,
      processed: 0,
      forwarded: 0,
      skipped: 0,
      failed: 0,
    };
  }

  let forwarded = 0;
  let skipped = 0;
  let failed = 0;
  const previews = [];

  for (const status of statuses) {
    if (!shouldForward(status, cfg)) {
      skipped += 1;
      if (!dryRun) {
        state.lastStatusId = status.id;
        await saveState(env, state);
      }
      continue;
    }

    if (dryRun) {
      previews.push({ id: status.id, text: compose(status, cfg.includeLink, cfg.allowCw) });
      continue;
    }

    try {
      const tweetId = await forward(cfg, status);
      state.posted[status.id] = tweetId;
      delete state.failures[status.id];
      state.lastStatusId = status.id;
      state.posted = prunePosted(state.posted);
      forwarded += 1;
      console.log(`已转发 ${status.id} -> ${tweetId}`);
    } catch (error) {
      if (error instanceof HttpError && error.status === 403 && /duplicate/i.test(error.body)) {
        console.warn(`X 判定重复内容，跳过 ${status.id}`);
        delete state.failures[status.id];
        state.lastStatusId = status.id;
        skipped += 1;
        await saveState(env, state);
        continue;
      }

      // 限流和服务端错误是暂时的，不消耗重试次数
      if (error instanceof HttpError && (error.status === 429 || error.status >= 500)) {
        console.warn(`X 暂时不可用（${error.status}），保留水位等待下一轮`);
        await saveState(env, state);
        break;
      }

      const count = (state.failures[status.id] || 0) + 1;
      state.failures[status.id] = count;
      failed += 1;
      console.error(`转发 ${status.id} 失败（第 ${count} 次）: ${error.message}`);

      if (count >= 3) {
        console.error(`放弃 ${status.id}，水位继续前移`);
        delete state.failures[status.id];
        state.lastStatusId = status.id;
        await saveState(env, state);
        continue;
      }
      await saveState(env, state);
      break;
    }

    await saveState(env, state);
  }

  return {
    processed: statuses.length,
    forwarded,
    skipped,
    failed,
    ...(dryRun ? { previews } : {}),
  };
}

// ---------------------------------------------------------------- worker

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
}

function isManualRequest(request, env) {
  if (!env.MANUAL_TOKEN) return false;
  return request.headers.get("Authorization") === `Bearer ${env.MANUAL_TOKEN}`;
}

export default {
  async scheduled(_controller, env, ctx) {
    ctx.waitUntil(
      runOnce(env)
        .then((result) => console.log("cron run", JSON.stringify(result)))
        .catch((error) => console.error("cron run failed", error.stack || error.message)),
    );
  },

  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === "GET" && url.pathname === "/") {
      return json({ ok: true, service: "mastodon-to-x" });
    }

    if (url.pathname === "/run" && request.method === "POST") {
      if (!isManualRequest(request, env)) return json({ error: "not found" }, 404);
      try {
        return json(await runOnce(env, { dryRun: url.searchParams.get("dry") === "1" }));
      } catch (error) {
        return json({ error: error.message }, 500);
      }
    }

    if (url.pathname === "/state" && request.method === "GET") {
      if (!isManualRequest(request, env)) return json({ error: "not found" }, 404);
      const state = (await env.STATE.get("state", "json")) || {};
      return json({
        accountId: state.accountId ?? null,
        lastStatusId: state.lastStatusId ?? null,
        forwarded: Object.keys(state.posted || {}).length,
        failures: state.failures || {},
      });
    }

    return json({ error: "not found" }, 404);
  },
};
