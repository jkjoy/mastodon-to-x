import test from "node:test";
import assert from "node:assert/strict";

import {
  compose,
  decodeEntities,
  oauthHeader,
  shouldForward,
  toPlainText,
  truncate,
  weightedLength,
} from "../src/core.js";

const baseStatus = {
  id: "1",
  visibility: "public",
  content: "",
  url: "https://mastodon.social/@me/1",
};

test("HTML 转纯文本：保留提及、话题标签和完整链接", () => {
  const content =
    '<p>こんにちは <span class="h-card"><a href="https://mastodon.social/@alice" class="u-url mention">@<span>alice</span></a></span> #テスト</p>' +
    '<p>リンクは<a href="https://example.com/a?b=1&amp;c=2">こちら</a>です。</p>';
  assert.equal(
    toPlainText(content),
    "こんにちは @alice #テスト\n\nリンクはhttps://example.com/a?b=1&c=2です。",
  );
});

test("decodeEntities 处理命名和数字实体", () => {
  assert.equal(decodeEntities("&amp;&lt;&gt;&quot;&#39;&nbsp;"), "&<>\"' ");
  assert.equal(decodeEntities("&#x1F600;"), "😀");
});

test("compose 附上原帖链接", () => {
  const text = compose({
    ...baseStatus,
    content: "<p>hello</p>",
  });
  assert.equal(text, "hello\n\nhttps://mastodon.social/@me/1");
});

test("长文按加权长度截断且不超过 280", () => {
  const text = compose({
    ...baseStatus,
    content: `<p>${"あ".repeat(300)}</p>`,
  });
  assert.ok(weightedLength(text) <= 280, `weighted=${weightedLength(text)}`);
  assert.ok(text.endsWith("https://mastodon.social/@me/1"));
  assert.ok(text.includes("…"));
});

test("URL 固定按 23 字符计算", () => {
  assert.equal(weightedLength("https://example.com/" + "a".repeat(100)), 23);
  assert.equal(weightedLength("あ"), 2);
  assert.equal(weightedLength("a"), 1);
});

test("truncate 不会截断 URL 中间", () => {
  const url = "https://example.com/" + "a".repeat(50);
  assert.equal(truncate(`abc ${url}`, 27), `abc ${url}`);
  assert.equal(truncate(`abc ${url}`, 26), "abc");
});

test("CW 默认跳过，开启后加前缀", () => {
  const cfg = {
    skipReplies: true,
    allowUnlisted: false,
    allowSensitive: false,
    allowCw: false,
    skipTags: [],
  };
  const status = { ...baseStatus, spoiler_text: "ネタバレ", content: "<p>body</p>" };
  assert.equal(shouldForward(status, cfg), false);
  assert.equal(compose(status, true, true), "CW: ネタバレ\n\nbody\n\nhttps://mastodon.social/@me/1");
});

test("过滤规则：回复、转推、非公开、敏感、跳过标签", () => {
  const cfg = {
    skipReplies: true,
    allowUnlisted: false,
    allowSensitive: false,
    allowCw: false,
    skipTags: ["no-x"],
  };
  assert.equal(shouldForward({ ...baseStatus }, cfg), true);
  assert.equal(shouldForward({ ...baseStatus, in_reply_to_id: "9" }, cfg), false);
  assert.equal(shouldForward({ ...baseStatus, reblog: {} }, cfg), false);
  assert.equal(shouldForward({ ...baseStatus, visibility: "private" }, cfg), false);
  assert.equal(shouldForward({ ...baseStatus, sensitive: true }, cfg), false);
  assert.equal(shouldForward({ ...baseStatus, tags: [{ name: "no-x" }] }, cfg), false);
});

test("OAuth 1.0a 签名匹配 Twitter 官方测试向量", async () => {
  const header = await oauthHeader({
    method: "POST",
    url: "https://api.twitter.com/1.1/statuses/update.json?include_entities=true",
    consumerKey: "xvz1evFS4wEEPTGEFPHBog",
    consumerSecret: "kAcSOqF21Fu85e7zjz7ZN2U4ZRhfV3WpwPAoE3Z7kBw",
    token: "370773112-GmHxMAgYyLbNEtIKZeRNFsMKPR9EyMZeS9weJAEb",
    tokenSecret: "LswwdoUaIvS8ltyTt5jkRh4J50vUPVVHtR2YPi5kE",
    extraParams: {
      include_entities: "true",
      status: "Hello Ladies + Gentlemen, a signed OAuth request!",
    },
    nonce: "kYjzVBB8Y0ZFabxSWbWovY3uYSQ2pTgmZeNu2VS4cg",
    timestamp: 1318622958,
  });

  assert.match(header, /oauth_signature="hCtSmYh%2BiHYCEqBWrE7C7hYmtUk%3D"/);
  assert.match(header, /oauth_signature_method="HMAC-SHA1"/);
});
