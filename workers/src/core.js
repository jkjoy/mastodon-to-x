/**
 * 与运行时无关的纯函数：HTML 转文本、X 加权长度、OAuth 1.0a 签名。
 * 浏览器/Workers/Node 18+ 均可运行。
 */

const NAMED_ENTITIES = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
};

export function decodeEntities(input) {
  return input.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (match, entity) => {
    if (entity[0] === "#") {
      const hex = entity[1].toLowerCase() === "x";
      const code = parseInt(entity.slice(hex ? 2 : 1), hex ? 16 : 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : match;
    }
    return NAMED_ENTITIES[entity.toLowerCase()] ?? match;
  });
}

/** Mastodon status 的 HTML 转成适合 X 的纯文本。 */
export function toPlainText(content) {
  let text = content.replace(/<img\b[^>]*alt="([^"]*)"[^>]*>/gi, "$1");
  text = text.replace(/<br\s*\/?>/gi, "\n");
  text = text.replace(/<\/p>\s*<p[^>]*>/gi, "\n\n");
  text = text.replace(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi, (_match, attrs, inner) => {
    const visible = decodeEntities(inner.replace(/<[^>]+>/g, ""));
    const hrefMatch = attrs.match(/href="([^"]+)"/i);
    if (!hrefMatch) return visible;
    const href = decodeEntities(hrefMatch[1]);
    // 提及和话题标签保留可见文本，普通链接保留完整 URL
    if (/\bmention\b|\bhashtag\b/i.test(attrs) || /^https?:\/\/[^/]+\/@/.test(href)) {
      return visible;
    }
    return href;
  });
  text = text.replace(/<[^>]+>/g, "");
  text = decodeEntities(text);
  text = text.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n");
  return text.trim();
}

const URL_PATTERN = /https?:\/\/[^\s]+/g;

function charWeight(code) {
  if (code === 0xfe0e || code === 0xfe0f || code === 0x200d || code === 0x20e3) {
    return 0;
  }
  if ((code >= 0x1f000 && code <= 0x1faff) || (code >= 0x2600 && code <= 0x27bf)) {
    return 2;
  }
  if (
    (code >= 0x1100 && code <= 0x115f) ||
    (code >= 0x2e80 && code <= 0xa4cf) ||
    (code >= 0xac00 && code <= 0xd7a3) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xfe30 && code <= 0xfe4f) ||
    (code >= 0xff00 && code <= 0xff60) ||
    (code >= 0xffe0 && code <= 0xffe6) ||
    (code >= 0x20000 && code <= 0x3fffd)
  ) {
    return 2;
  }
  return 1;
}

/** 近似 X 的加权字符数：CJK/emoji 记 2，链接固定记 23。 */
export function weightedLength(text) {
  let total = 0;
  let position = 0;
  for (const match of text.matchAll(URL_PATTERN)) {
    for (const ch of text.slice(position, match.index)) total += charWeight(ch.codePointAt(0));
    total += 23;
    position = match.index + match[0].length;
  }
  for (const ch of text.slice(position)) total += charWeight(ch.codePointAt(0));
  return total;
}

export function truncate(text, limit) {
  if (weightedLength(text) <= limit) return text;

  // 先按 URL / 单字符切词，URL 整体占 23，避免在链接中间截断
  const tokens = [];
  let position = 0;
  for (const match of text.matchAll(URL_PATTERN)) {
    if (match.index > position) {
      for (const ch of text.slice(position, match.index)) tokens.push(ch);
    }
    tokens.push({ url: match[0] });
    position = match.index + match[0].length;
  }
  if (position < text.length) {
    for (const ch of text.slice(position)) tokens.push(ch);
  }

  let output = "";
  let weight = 0;
  for (const token of tokens) {
    if (typeof token === "string") {
      const w = charWeight(token.codePointAt(0));
      if (weight + w > limit) break;
      output += token;
      weight += w;
    } else {
      if (weight + 23 > limit) break;
      output += token.url;
      weight += 23;
    }
  }
  return output.trimEnd();
}

export function compose(status, includeLink = true, allowCw = false) {
  let body = toPlainText(status.content || "");
  const cw = (status.spoiler_text || "").trim();
  if (cw && allowCw) body = `CW: ${cw}\n\n${body}`.trim();
  if (!body) body = cw;

  const link = status.url || status.uri || "";
  let suffix = includeLink && link && !body.includes(link) ? `\n\n${link}` : "";
  let budget = 280 - weightedLength(suffix);
  if (budget < 40) {
    suffix = "";
    budget = 280;
  }
  if (weightedLength(body) > budget) {
    body = `${truncate(body, Math.max(budget - 1, 1)).trimEnd()}…`;
  }
  return `${body}${suffix}`.trim();
}

export function shouldForward(status, cfg) {
  if (status.reblog) return false;
  if (cfg.skipReplies && status.in_reply_to_id) return false;

  const visibility = status.visibility;
  if (!(visibility === "public" || (visibility === "unlisted" && cfg.allowUnlisted))) {
    return false;
  }
  if (status.sensitive && !cfg.allowSensitive) return false;
  if (status.spoiler_text && !cfg.allowCw) return false;

  const tags = new Set((status.tags || []).map((tag) => (tag.name || "").toLowerCase()));
  return !cfg.skipTags.some((tag) => tags.has(tag));
}

// ---------------------------------------------------------------- OAuth 1.0a

export function percentEncode(value) {
  return encodeURIComponent(String(value)).replace(/[!'()*]/g, (ch) => {
    return `%${ch.charCodeAt(0).toString(16).toUpperCase()}`;
  });
}

export async function hmacSha1Base64(key, data) {
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(key),
    { name: "HMAC", hash: "SHA-1" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign("HMAC", cryptoKey, new TextEncoder().encode(data));
  return btoa(String.fromCharCode(...new Uint8Array(signature)));
}

/**
 * 生成 X API 的 OAuth 1.0a Authorization 头。
 * 注意：JSON body 和 multipart 字段不参与签名，只有 query 参数才放进 extraParams。
 */
export async function oauthHeader({
  method,
  url,
  consumerKey,
  consumerSecret,
  token,
  tokenSecret,
  extraParams = {},
  nonce,
  timestamp,
}) {
  const oauthParams = {
    oauth_consumer_key: consumerKey,
    oauth_nonce: nonce ?? crypto.randomUUID().replace(/-/g, ""),
    oauth_signature_method: "HMAC-SHA1",
    oauth_timestamp: String(timestamp ?? Math.floor(Date.now() / 1000)),
    oauth_token: token,
    oauth_version: "1.0",
  };

  const signedParams = { ...oauthParams, ...extraParams };
  const paramString = Object.keys(signedParams)
    .sort()
    .map((key) => `${percentEncode(key)}=${percentEncode(signedParams[key])}`)
    .join("&");
  const baseUrl = url.split("?")[0];
  const baseString = [
    method.toUpperCase(),
    percentEncode(baseUrl),
    percentEncode(paramString),
  ].join("&");
  const signingKey = `${percentEncode(consumerSecret)}&${percentEncode(tokenSecret)}`;
  const signature = await hmacSha1Base64(signingKey, baseString);

  const headerParams = { ...oauthParams, oauth_signature: signature };
  const header = Object.keys(headerParams)
    .sort()
    .map((key) => `${percentEncode(key)}="${percentEncode(headerParams[key])}"`)
    .join(", ");
  return `OAuth ${header}`;
}
