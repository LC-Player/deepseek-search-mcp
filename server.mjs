#!/usr/bin/env node
/**
 * DeepSeek Search MCP — DeepSeek 联网搜索（网页 / 图片）的 stdio MCP server
 *
 * 基于 MCP 官方 SDK（@modelcontextprotocol/server）构建，协议层零手写。
 * 网页搜索支持多搜索源回退，按 API Key 是否存在依次选择（默认 deepseek → stepfun → 其他）：
 *   POST https://api.deepseek.com/v1/tools/search  网页搜索与图片搜索（type 区分）
 *   POST https://api.deepseek.com/v1/tools/fetch   抓取单页转 Markdown（webFetch）
 *   POST https://api.stepfun.com/v1/search         网页搜索（StepFun）
 *
 * 工具:
 *   webSearch(query, count?, freshness?, ori_question?, localization?, need_content?)
 *   imageSearch(query?, image_url?, image_base64?, region?, count?, ori_question?, localization?, need_content?)
 *   webFetch(url)
 *
 * 相对官方接口的增强:
 *   1. freshness 便捷参数（pd/pw/pm/py 或 YYYY-MM-DDtoYYYY-MM-DD），自动翻译为
 *      after:/before: 查询操作符；
 *   2. webSearch 结果格式化为 Title/Meta/Content/URL 文本（清洗转义噪声），同时
 *      以 structuredContent 透传原始结构化数据，供程序化消费；
 *   3. imageSearch 以一个工具覆盖以文搜图与以图搜图：传图即以图搜图，否则以文搜图。
 *
 * 运行: node server.mjs（stdio 传输，Node 18+）
 * 配置: 支持从 .env 读取环境变量（已存在的进程环境变量优先，不会被 .env 覆盖）；
 *       网页搜索至少配置 DEEPSEEK_API_KEY 或 STEPFUN_API_KEY 之一，imageSearch / webFetch 需 DEEPSEEK_API_KEY
 * 容错: 指数避让，首次请求 10s 超时，重试时超时与间隔逐次翻倍（超时 10s→20s→40s，间隔 0.5s→1s），
 *       服务端返回 Retry-After 时在其范围内优先遵循；对网络错误与 HTTP 408/429/5xx 自动重试 2 次，无需配置
 * 计费: 成功请求计费（失败/空结果不计费），单价与限流以各搜索源官方文档为准
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import * as z from "zod/v4";

const API_BASE = "https://api.deepseek.com";
const SEARCH_PATH = "/v1/tools/search";
const FETCH_PATH = "/v1/tools/fetch";
const STEPFUN_BASE = "https://api.stepfun.com";
const STEPFUN_SEARCH_PATH = "/v1/search";
const STEPFUN_COUNT_MAX = 20; // StepFun n 上限（DeepSeek 为 50）
// 快捷时效语义: pd=过去24小时 pw=过去7天 pm=过去31天 py=过去365天
const FRESHNESS_DAYS = { pd: 1, pw: 7, pm: 31, py: 365 };
const QUERY_MAX = 10000;      // 官方: query / ori_question 1~10000 个 Unicode 字符
const IMAGE_URL_MAX = 8192;   // 官方: 查询图片地址上限
const IMAGE_MAX_BYTES = 32 * 1024 * 1024; // 官方: 查询图片解码后上限 32 MiB
const FETCH_URL_MAX = 8192;   // 官方: fetch url 上限
const FETCH_CONTENT_MAX = 60000; // 超长正文截断保护，避免撑爆模型上下文
// 容错参数（指数避让）: 首次请求 10s 超时，每次重试超时翻倍（10s → 20s → 40s，封顶 60s）；
// 重试间隔 500ms 起步同样翻倍（0.5s → 1s → 2s，封顶 8s），服务端返回 Retry-After 时在该范围内优先遵循
// 官方: 遇到 HTTP 408、429 或 5xx 应等待后重试，网络错误同理
const TIMEOUT_BASE_MS = 10000;
const TIMEOUT_MAX_MS = 60000;
const WAIT_BASE_MS = 500;
const WAIT_MAX_MS = 8000;
const MAX_RETRIES = 2;
/** 指数避让取值：base 起步每次翻倍，封顶 cap；n 从 0 计 */
const expo = (base, cap, n) => Math.min(base * 2 ** n, cap);

/**
 * 从 .env 读取环境变量。已存在的进程环境变量优先，不会被 .env 覆盖。
 * 查找顺序：当前工作目录/.env、脚本所在目录/.env（前者优先）。
 * 支持 `export KEY=VALUE`、单/双引号包裹、以及行尾 `# 注释`。
 */
function loadDotEnv() {
  const candidates = [
    resolve(process.cwd(), ".env"),
    fileURLToPath(new URL("./.env", import.meta.url)),
  ];
  const seen = new Set();
  for (const file of candidates) {
    if (seen.has(file)) continue;
    seen.add(file);
    let raw;
    try {
      raw = readFileSync(file, "utf-8");
    } catch {
      continue; // 文件不存在则跳过
    }
    for (const line of raw.split(/\r?\n/)) {
      const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
      if (!m) continue;
      const key = m[1];
      let val = m[2].trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      } else {
        val = val.replace(/\s+#.*$/, "").trim();
      }
      if (process.env[key] === undefined) process.env[key] = val;
    }
  }
}

/** 取第一个非空的 API Key（按名称顺序），都没有时返回空串 */
function getKey(...names) {
  for (const n of names) {
    const v = (process.env[n] || "").trim();
    if (v) return v;
  }
  return "";
}

const { name, version } = JSON.parse(
  readFileSync(new URL("./package.json", import.meta.url), "utf-8")
);

/** 把 freshness 快捷参数翻译成 DeepSeek 的 after:/before: 查询操作符 */
function freshnessToOps(freshness) {
  if (!freshness) return "";
  const f = String(freshness).trim().toLowerCase();
  if (f in FRESHNESS_DAYS) {
    const start = new Date(Date.now() - FRESHNESS_DAYS[f] * 86400000);
    return " after:" + start.toISOString().slice(0, 10);
  }
  if (f.includes("to")) {
    const [a, b] = f.split("to", 2).map((s) => s.trim());
    if (!/^\d{4}-\d{2}-\d{2}$/.test(a) || !/^\d{4}-\d{2}-\d{2}$/.test(b)) {
      throw new Error(`freshness 日期范围格式无效: ${freshness}，应为 pd/pw/pm/py 或 YYYY-MM-DDtoYYYY-MM-DD`);
    }
    return " after:" + a + (b ? " before:" + b : "");
  }
  throw new Error(`freshness 参数无效: ${freshness}，支持 pd(24h)/pw(7天)/pm(31天)/py(365天) 或 YYYY-MM-DDtoYYYY-MM-DD`);
}

/** 非 2xx 响应的中文提示（对齐官方错误码表；408/429/5xx 到达这里时已重试耗尽） */
const HTTP_HINTS = {
  400: "请求不合法（字段值无效、查询图片无法获取或格式不受支持，或未通过内容审核）",
  401: "API Key 缺失或无效",
  402: "账户余额不足，请到对应搜索平台充值",
  403: "请求被安全策略拒绝",
  404: "未获取到可用内容（如网页无法抓取）",
  408: "读取请求体超时",
  413: "请求体超过大小限制",
  429: "触发限流，请稍后重试",
  500: "服务端内部错误",
  503: "图片预处理服务繁忙，请稍后重试",
  504: "下游请求超时",
};

/**
 * 解析 Retry-After 响应头（秒数或 HTTP 日期）为毫秒数；缺失或无法解析返回 null
 */
function retryAfterMs(header) {
  if (!header) return null;
  const seconds = Number(header);
  if (Number.isFinite(seconds)) return seconds * 1000;
  const at = Date.parse(header);
  return Number.isNaN(at) ? null : at - Date.now();
}

/**
 * 调用搜索源接口，返回 { data, ms }（ms 含重试耗时）。
 * 网络错误与 HTTP 408/429/5xx 触发重试，超时与间隔均指数避让：
 * 第 n 次尝试的超时为 TIMEOUT_BASE_MS·2ⁿ（封顶 TIMEOUT_MAX_MS），第 n 次重试前等待 WAIT_BASE_MS·2ⁿ（封顶 WAIT_MAX_MS），
 * 服务端返回 Retry-After 时在其范围内优先遵循；重试耗尽或遇到其它 4xx 时抛 Error（带中文提示）。
 * key 为调用方已解析好的 API Key，keyLabel 用于错误提示中的环境变量名。
 */
async function apiPost(url, payload, key, keyLabel) {
  if (!key) {
    throw new Error(`未配置 ${keyLabel} 环境变量。请在 .env 或 MCP 注册配置的 env 中填入对应平台的 API Key。`);
  }
  const t0 = Date.now();
  let attempt = 0;
  const tried = () => (attempt ? `（已重试 ${attempt} 次）` : "");
  /** 记一次重试：递增计数、在 stderr 留痕并等待；hintMs 为服务端 Retry-After 换算的毫秒数（可能为 null） */
  async function retryLater(why, hintMs) {
    attempt += 1;
    // 服务端给出 Retry-After 时优先遵循（限定在 WAIT_BASE_MS ~ WAIT_MAX_MS），否则按 WAIT_BASE_MS 起步翻倍
    const wait = hintMs == null ? expo(WAIT_BASE_MS, WAIT_MAX_MS, attempt - 1) : Math.min(Math.max(hintMs, WAIT_BASE_MS), WAIT_MAX_MS);
    console.error(`[deepseek-search-mcp] ${why}，${wait}ms 后进行第 ${attempt}/${MAX_RETRIES} 次重试`);
    await new Promise((res) => setTimeout(res, wait));
  }

  for (;;) {
    const timeoutMs = expo(TIMEOUT_BASE_MS, TIMEOUT_MAX_MS, attempt); // 重试时超时翻倍
    let resp;
    let body;
    try {
      resp = await fetch(url, {
        method: "POST",
        headers: { Authorization: "Bearer " + key, "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(timeoutMs),
      });
      body = await resp.text();
    } catch (e) {
      // 客户端超时单独提示（附本次超时阈值），其余网络错误保留错误码
      const reason = e?.name === "TimeoutError" ? `请求超过 ${timeoutMs}ms 未响应` : e?.cause?.code || e?.message || e;
      if (attempt < MAX_RETRIES) {
        await retryLater("网络错误 " + reason);
        continue;
      }
      throw new Error("无法连接 DeepSeek API" + tried() + ": " + reason);
    }
    if (resp.ok) return { data: JSON.parse(body), ms: (Date.now() - t0) / 1000 };
    if ((resp.status === 408 || resp.status === 429 || resp.status >= 500) && attempt < MAX_RETRIES) {
      await retryLater("HTTP " + resp.status, retryAfterMs(resp.headers.get("retry-after")));
      continue;
    }
    let detail = "";
    try { detail = JSON.parse(body)?.error?.message || ""; } catch { /* 非 JSON 错误体，保留空详情 */ }
    throw new Error(`DeepSeek API HTTP ${resp.status}${tried()}: ${HTTP_HINTS[resp.status] || ""} ${detail.slice(0, 300)}`.trimEnd());
  }
}

/** 清理 DeepSeek 长摘要中的转义噪声（\, \/ ） */
const clean = (s) => String(s).replace(/\\,/g, ",").replace(/\\\//g, "/").trim();

/** 图片搜索的 content 是文字与图片交织的分段数组，压平为 Markdown 文本 */
function flattenImageContent(segments) {
  return segments
    .map((s) => (s.type === "image" ? `![${s.img_alt || "图片"}](${s.img_url})` : s.text || ""))
    .join("\n");
}

/** 把搜索结果格式化为 Title/Meta/Content/URL 文本；label 为搜索类型标签（图片搜索时传入） */
function formatSearchResults(results, ms, note, label = "") {
  const lines = [`details: ${label}共 ${results.length} 条结果, 耗时 ${ms.toFixed(2)}s${note}`];
  for (const r of results) {
    lines.push("Title: " + (r.title || "(无标题)"));
    const meta = [];
    if (r.date) meta.push("发布于 " + String(r.date).slice(0, 10));
    if (r.site_name) meta.push("站点=" + r.site_name);
    if (r.authority != null && r.authority !== -1) meta.push(`权威度=${r.authority}/4`);
    if (r.rerank_score != null) meta.push(`相关性=${Number(r.rerank_score).toFixed(2)}`);
    if (meta.length) lines.push("Meta: " + meta.join(" | "));
    if (r.image) {
      // url / thumbnail_url 为 7 天有效的临时链接，无需 Key 即可访问；originurl 为原图地址，不保证可访问
      lines.push("Image: " + (r.image.url || r.image.originurl || "(无可用图片链接)"));
      if (r.image.thumbnail_url) lines.push("Thumbnail: " + r.image.thumbnail_url);
      if (r.image.originurl) lines.push("OriginImage: " + r.image.originurl);
      if (r.image.image_alt) lines.push("ImageAlt: " + r.image.image_alt);
    }
    let body = r.summary || r.snippet || "";
    if (Array.isArray(r.content)) body = flattenImageContent(r.content).slice(0, 6000) || body;
    else if (r.content) body = r.content.slice(0, 6000); // need_content 开启时展示正文前段，全量仍在 structuredContent
    lines.push("Content: " + clean(body));
    lines.push("URL: " + r.url);
    lines.push("");
  }
  return lines.join("\n").trimEnd();
}

// ---- 网页搜索多源：按 API Key 是否存在依次回退 ----

/** DeepSeek 网页搜索：count 上限 50，支持 need_content / ori_question / localization */
async function deepseekWebSearch({ fullQuery, count, needContent, oriQuestion, localization }) {
  const payload = { query: fullQuery, count, need_content: needContent };
  if (oriQuestion) payload.ori_question = oriQuestion; // 长度上限由 schema 约束
  if (localization) payload.localization = localization;
  const { data, ms } = await apiPost(API_BASE + SEARCH_PATH, payload, getKey("DEEPSEEK_API_KEY"), "DEEPSEEK_API_KEY");
  return { data, ms, results: data.results || [] };
}

/** StepFun 网页搜索：n 上限 20，无 need_content / ori_question / localization（content 始终返回全文） */
async function stepfunWebSearch({ fullQuery, count, note }) {
  const n = Math.min(Math.max(count, 1), STEPFUN_COUNT_MAX);
  const resultNote = count > STEPFUN_COUNT_MAX
    ? note + `（提示: StepFun 单次最多返回 ${STEPFUN_COUNT_MAX} 条，已按 ${STEPFUN_COUNT_MAX} 条请求）`
    : note;
  const { data, ms } = await apiPost(
    STEPFUN_BASE + STEPFUN_SEARCH_PATH,
    { query: fullQuery, n },
    getKey("STEPFUN_API_KEY", "STEP_API_KEY"),
    "STEPFUN_API_KEY"
  );
  // 归一化为与 DeepSeek 一致的结果结构，复用 formatSearchResults（StepFun 的 time 映射为 date）
  const results = (data.results || []).map((r) => ({
    title: r.title,
    url: r.url,
    date: r.time,
    snippet: r.snippet,
    content: r.content,
  }));
  return { data, ms, results, note: resultNote };
}

// 网页搜索源优先级：按顺序取第一个「已配置 API Key」的源；新增搜索源在此追加即可参与回退
const WEB_SEARCH_PROVIDERS = [
  { id: "deepseek", keys: ["DEEPSEEK_API_KEY"], search: deepseekWebSearch },
  { id: "stepfun", keys: ["STEPFUN_API_KEY", "STEP_API_KEY"], search: stepfunWebSearch },
];

/** 按是否配置 API Key 选择网页搜索源，未配置任何 Key 时返回 null */
function resolveWebSearchProvider() {
  return WEB_SEARCH_PROVIDERS.find((p) => p.keys.some((k) => getKey(k))) || null;
}

async function toolWebSearch(args) {
  const query = String(args.query ?? "").trim();
  if (!query) return text("query 不能为空。", true);
  if (query.length > QUERY_MAX) {
    return text(`query 超过上限 ${QUERY_MAX} 字符（当前 ${query.length}），请缩短后重试。`, true);
  }
  const count = args.count ?? 10; // schema 约束 1~50；StepFun 会再夹到自身上限
  const needContent = Boolean(args.need_content);
  const oriQuestion = String(args.ori_question ?? "").trim(); // 用户原始问题，辅助意图理解（DeepSeek 生效）

  let ops;
  try {
    ops = freshnessToOps(args.freshness);
  } catch (e) {
    return text(e.message, true);
  }

  let fullQuery = query + ops;
  let note = "";
  if (fullQuery.length > QUERY_MAX) {
    // 拼上时间过滤后超长时降级为不加时间过滤，保证搜索仍然可用
    fullQuery = query.slice(0, QUERY_MAX);
    note = `（提示: query 已达 ${QUERY_MAX} 字符上限，freshness 时间过滤本次未生效）`;
  }

  const provider = resolveWebSearchProvider();
  if (!provider) {
    return text("未配置任何搜索 API Key：请设置 DEEPSEEK_API_KEY 或 STEPFUN_API_KEY（可在 .env 中配置）。", true);
  }

  const { data, ms, results, note: resultNote = note } = await provider.search({
    fullQuery,
    count,
    needContent,
    oriQuestion,
    localization: args.localization ? String(args.localization) : "",
    note,
  });
  if (!results.length) return text("无搜索结果（空结果不计费）。" + resultNote);

  return {
    // 原始结构化数据透传，供支持 structuredContent 的客户端程序化消费
    structuredContent: data,
    content: [{ type: "text", text: formatSearchResults(results, ms, resultNote) }],
  };
}

/** 校验 http(s) 地址：必须含 host，且不能携带用户名或密码（官方约束） */
function isHttpUrl(raw) {
  try {
    const u = new URL(raw);
    return (u.protocol === "http:" || u.protocol === "https:") && Boolean(u.host) && !u.username && !u.password;
  } catch {
    return false;
  }
}

/** 校验并补全以图搜图的区域坐标（相对坐标 0~1，缺省为整图），非法时抛 Error（带中文提示） */
function normalizeRegion(region) {
  const { x_min = 0, y_min = 0, x_max = 1, y_max = 1 } = region;
  for (const [k, v] of Object.entries({ x_min, y_min, x_max, y_max })) {
    if (!(v >= 0 && v <= 1)) throw new Error(`region.${k} 必须在 0~1 之间（当前 ${v}）`);
  }
  if (!(x_max > x_min) || !(y_max > y_min)) throw new Error("region 需满足 x_max > x_min 且 y_max > y_min");
  return { x_min, y_min, x_max, y_max };
}

async function toolImageSearch(args) {
  const query = String(args.query ?? "").trim();
  const imageUrl = String(args.image_url ?? "").trim();
  // 兼容直接粘贴 data URL 的做法；官方只接受纯 Base64
  const imageBase64 = String(args.image_base64 ?? "")
    .trim()
    .replace(/^data:[^,]*,/, "");
  const hasImage = Boolean(imageUrl || imageBase64);

  if (!query && !hasImage) return text("以文搜图需要 query；以图搜图需要 image_url 或 image_base64。", true);
  if (query.length > QUERY_MAX) {
    return text(`query 超过 DeepSeek 上限 ${QUERY_MAX} 字符（当前 ${query.length}），请缩短后重试。`, true);
  }
  if (imageUrl && imageBase64) return text("image_url 与 image_base64 只能传一个。", true);
  if (imageUrl) {
    if (imageUrl.length > IMAGE_URL_MAX) return text(`image_url 超过 DeepSeek 上限 ${IMAGE_URL_MAX} 字符。`, true);
    if (!isHttpUrl(imageUrl)) return text("image_url 必须是不含用户名或密码的 http/https 地址。", true);
  }
  if (imageBase64.length > Math.ceil(IMAGE_MAX_BYTES / 3) * 4) {
    return text("image_base64 解码后超过 DeepSeek 上限 32 MiB。", true);
  }
  if (args.region && !hasImage) return text("region 仅在以图搜图（传入 image_url 或 image_base64）时可用。", true);

  let region;
  try {
    region = args.region ? normalizeRegion(args.region) : null;
  } catch (e) {
    return text(e.message, true);
  }

  // 传图即以图搜图，否则以文搜图
  const payload = { type: hasImage ? "image_to_image" : "text_to_image", count: args.count ?? 10, need_content: Boolean(args.need_content) };
  if (query) payload.query = query;
  if (hasImage) payload.image = imageUrl ? { url: imageUrl } : { base64: imageBase64 };
  if (region) payload.image.region = region;
  const oriQuestion = String(args.ori_question ?? "").trim();
  if (oriQuestion) payload.ori_question = oriQuestion;
  if (args.localization) payload.localization = String(args.localization);

  const { data, ms } = await apiPost(API_BASE + SEARCH_PATH, payload, getKey("DEEPSEEK_API_KEY"), "DEEPSEEK_API_KEY");
  const results = data.results || [];
  if (!results.length) return text("无搜索结果（空结果不计费）。");

  const label = (hasImage ? "以图搜图 " : "以文搜图 ");
  const note = "（Image/Thumbnail 为 7 天有效的临时链接，可直接访问）";
  return {
    // 原始结构化数据透传，供支持 structuredContent 的客户端程序化消费
    structuredContent: data,
    content: [{ type: "text", text: formatSearchResults(results, ms, note, label) }],
  };
}

async function toolWebFetch(args) {
  const url = String(args.url ?? "").trim();
  if (!url) return text("url 不能为空。", true);
  if (url.length > FETCH_URL_MAX) return text(`url 超过 DeepSeek 上限 ${FETCH_URL_MAX} 字符。`, true);
  if (!/^https?:\/\//.test(url)) return text("url 必须以 http:// 或 https:// 开头。", true);

  const { data, ms } = await apiPost(API_BASE + FETCH_PATH, { url }, getKey("DEEPSEEK_API_KEY"), "DEEPSEEK_API_KEY");
  const title = (data.title || "").trim();
  let content = (data.content || "").trim();
  if (!content) return text("页面无可用正文（不计费）。", true);
  if (content.length > FETCH_CONTENT_MAX) {
    content = content.slice(0, FETCH_CONTENT_MAX) + `\n\n…（正文超过 ${FETCH_CONTENT_MAX} 字符已截断）`;
  }
  const header = title ? `已抓取 ${ms.toFixed(2)}s | ${title}\n\n` : `已抓取 ${ms.toFixed(2)}s\n\n`;
  return { content: [{ type: "text", text: header + content }] }; // 正文可能很大，不进 structuredContent 以免双倍载荷
}

const text = (t, isError = false) => ({ content: [{ type: "text", text: t }], isError });

const SEARCH_QUERY_DESC = `Search keywords or phrase, required, ≤${QUERY_MAX} characters. Supports search syntax operators including but not limited to \`site:\`, \`-site:\`, \`-exclude\`, \`"exact phrase"\`, etc.`;

// 检索操作符说明通过 MCP 的 server instructions（initialize 时下发给客户端）提供，不塞进参数说明
const SEARCH_SYNTAX_GUIDE = [
  "The query of this server's search tools (webSearch / imageSearch) supports the following search operators:",
  "",
  "- site: limit to a site, e.g. `DeepSeek site:github.com`; separate multiple sites with spaces, joined with OR",
  "- -site: exclude a site, e.g. `DeepSeek -site:example.com`",
  "- -word: exclude pages containing the word, e.g. `DeepSeek -ads`",
  '- -"...": exclude an exact phrase, e.g. `DeepSeek -"release notes"`',
  '- "...": exact phrase match, e.g. `DeepSeek "exact phrase"`',
  "- lang: limit to language codes, comma-separated, e.g. `DeepSeek lang:zh,en`",
  "- after: / before: filter by publish date, e.g. `DeepSeek after:2025-01-01`; the freshness parameter generates these automatically",
  "",
  "Multiple operators can be combined.",
].join("\n");

// webSearch 与 imageSearch 共用的参数 schema
const COUNT_SCHEMA = z.number().int().min(1).max(50).optional().describe("Number of results to return, 1-50, default 10");
const ORI_QUESTION_SCHEMA = z
  .string()
  .max(QUERY_MAX)
  .nullable()
  .optional()
  .describe(`The user's original question that triggered the search, optional, ≤${QUERY_MAX} characters. Providing it helps better understand the search intent`);
const LOCALIZATION_SCHEMA = z
  .string()
  .optional()
  .describe("Optional IP address used to prefer localized search results. Defaults to an empty string");

const IMAGE_SEARCH_DESC =
  "Image search. Without an image it performs text-to-image search (query required); with image_url or image_base64 it performs image-to-image search (query optional, used as auxiliary retrieval text), and region can restrict the search to a specific area of the image. " +
  "Supports JPEG/PNG/GIF/WebP. Returns a Title/Meta/Image/Thumbnail/OriginImage/Content/URL list and also provides raw data via structuredContent. " +
  "Image/Thumbnail are temporary links; OriginImage is the original image address.";

// 三个工具都是只读的外部查询：不修改本地环境，但每次成功调用都会计费，因此不标记为幂等
const TOOL_ANNOTATIONS = { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: true };

function createServer() {
  const server = new McpServer({ name, version }, { instructions: SEARCH_SYNTAX_GUIDE });

  server.registerTool(
    "webSearch",
    {
      annotations: { ...TOOL_ANNOTATIONS, title: "Web Search" },
      description: "Web search",
      inputSchema: z.object({
        query: z.string().min(1).describe(SEARCH_QUERY_DESC),
        count: COUNT_SCHEMA,
        freshness: z
          .string()
          .optional()
          .describe(
            "Time filter, optional. pd=past 24 hours, pw=past 7 days, pm=past 31 days, py=past 365 days, or YYYY-MM-DDtoYYYY-MM-DD; " +
              "automatically translated into after:/before: operators"
          ),
        ori_question: ORI_QUESTION_SCHEMA,
        localization: LOCALIZATION_SCHEMA,
        need_content: z
          .boolean()
          .optional()
          .describe("Whether to return the full page text (content field). Default false returns only snippets; enabling it gives more information per result"),
      }),
    },
    toolWebSearch
  );

  server.registerTool(
    "imageSearch",
    {
      annotations: { ...TOOL_ANNOTATIONS, title: "Image Search" },
      description: IMAGE_SEARCH_DESC,
      inputSchema: z.object({
        query: z
          .string()
          .max(QUERY_MAX)
          .optional()
          .describe("Search term. Required for text-to-image search; optional for image-to-image search as auxiliary retrieval text"),
        image_url: z
          .string()
          .max(IMAGE_URL_MAX)
          .optional()
          .describe("Query image URL for image-to-image search, http/https, must not contain a username or password; mutually exclusive with image_base64"),
        image_base64: z
          .string()
          .optional()
          .describe("Query image for image-to-image search, raw Base64 (a data: prefix is stripped automatically), ≤32 MiB after decoding; mutually exclusive with image_url"),
        region: z
          .object({
            x_min: z.number().min(0).max(1).optional(),
            y_min: z.number().min(0).max(1).optional(),
            x_max: z.number().min(0).max(1).optional(),
            y_max: z.number().min(0).max(1).optional(),
          })
          .optional()
          .describe("Restrict the search to a specific area of the image, relative coordinates 0~1; defaults to the whole image. Requires x_max > x_min and y_max > y_min"),
        count: COUNT_SCHEMA,
        ori_question: ORI_QUESTION_SCHEMA,
        localization: LOCALIZATION_SCHEMA,
        need_content: z
          .boolean()
          .optional()
          .describe("Whether to return page image-and-text content (content field). Default false returns only snippets; enabling it gives more information per result"),
      }),
    },
    toolImageSearch
  );

  server.registerTool(
    "webFetch",
    {
      annotations: { ...TOOL_ANNOTATIONS, title: "Web Fetch" },
      description: "Fetch a single web page's contents. Use it when you don't have any other integrated WebFetch tools, or they don't run well.",
      inputSchema: z.object({
        url: z.string(),
      }),
    },
    toolWebFetch
  );

  return server;
}

function readConfig() {
  if (!resolveWebSearchProvider()) {
    // 与 SDK 错误口径一致：启动期直接失败并给出中文指引
    throw new Error("未配置任何搜索 API Key：请设置 DEEPSEEK_API_KEY 或 STEPFUN_API_KEY（可在 .env 中配置）。");
  }
}

try {
  loadDotEnv();
  readConfig();
  serveStdio(() => createServer());
} catch (error) {
  console.error("[deepseek-search-mcp] " + (error instanceof Error ? error.message : String(error)));
  process.exitCode = 1;
}
