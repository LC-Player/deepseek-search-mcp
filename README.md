# DeepSeek Search MCP

基于 [MCP 官方 SDK](https://github.com/modelcontextprotocol/typescript-sdk)（`@modelcontextprotocol/server`）构建的 MCP（Model Context Protocol）server，把 [DeepSeek 官方 Search / Fetch API](https://api-docs.deepseek.com/zh-cn/api/search)封装为标准 MCP 工具，供 Claude Code / Codex / ZCode / Deepseek Harness 等任意支持 MCP 的客户端使用。

- **`webSearch`**：联网搜索（`query` / `count` / `freshness`），输出 `details: Title/Meta/Content/URL` 列表，同时以 `structuredContent` 透传原始结构化数据
- **`imageSearch`**：图片搜索，一个工具同时支持以文搜图与以图搜图（`image_url` / `image_base64`，可用 `region` 只搜索图中指定区域），输出 `Image / Thumbnail / OriginImage` 链接与图文正文
- **`webFetch`**：抓取单个网页，返回 Markdown 标题与正文

## 工具说明

#### `webSearch(query, count?, freshness?, ori_question?, localization?, need_content?)`

| 参数           | 说明                                                                                                                                                                    |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `query`        | 必填，≤10000 字符。支持 `site:` / `-site:` / `lang:` / `after:` / `before:` / `"精确短语"` / `-排除词` 操作符（工具描述内嵌完整语法表）                                |
| `count`        | 返回条数，1-50，默认 10                                                                                                                                                 |
| `freshness`    | 时效过滤：`pd`(24h) / `pw`(7天) / `pm`(31天) / `py`(365天) 或 `YYYY-MM-DDtoYYYY-MM-DD`，自动翻译为 `after:`/`before:` 操作符；拼接后超 10000 字符时自动降级并在结果中提示 |
| `ori_question` | 可选，触发搜索的用户原始问题（官方字段，辅助意图理解），≤10000 字符                                                                                                    |
| `localization` | 可选，用于优先返回本地化结果的 IP 地址（官方字段）                                                                                                                      |
| `need_content` | 是否返回页面全文，默认 `false` 只返回摘要                                                                                                                               |

输出示例：

```
Input：
webSearch("DeepSeek Search API 上线", count=3, freshness="pw")

Output：
details: 共 3 条结果, 耗时 0.34s
Title: Change Log | DeepSeek API Docs
Meta: 发布于 2026-10-16 | 站点=DeepSeek | 权威度=3/4 | 相关性=2.61
Content: Improved Chinese Search Capabilities
URL: https://api-docs.deepseek.com/updates

Title: DeepSeek新版本上线
Meta: 发布于 2026-10-16 | 站点=jingjiribao.cn | 权威度=4/4 | 相关性=2.34
Content: # DeepSeek新版本上线
…（长摘要，此处截略）
URL: http://www.jingjiribao.cn/static/detail.jsp?id=690604

Title: DeepSeek上线搜索抓取API，V4.1快照短暂出现
Meta: 发布于 2026-10-16 | 站点=驱动中国 | 权威度=3/4 | 相关性=2.33
Content: # DeepSeek上线搜索抓取API，V4.1快照短暂出现
…（长摘要，此处截略）
URL: https://app.qudong.com/article/526406.html
```

#### `imageSearch(query?, image_url?, image_base64?, region?, count?, ori_question?, localization?, need_content?)`

不传图片时为**以文搜图**（`query` 必填）；传 `image_url` 或 `image_base64` 时为**以图搜图**（`query` 可选，作为辅助检索文本）。

| 参数            | 说明                                                                                                                                              |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `query`         | 以文搜图时必填；以图搜图时可选，≤10000 字符                                                                                                       |
| `image_url`     | 以图搜图的查询图片地址，http/https，≤8192 字符，不得含用户名或密码；与 `image_base64` 二选一                                                       |
| `image_base64`  | 以图搜图的查询图片，纯 Base64（带 `data:` 前缀会自动剥离），解码后 ≤32 MiB；与 `image_url` 二选一                                                 |
| `region`        | 可选，只搜索图片中的指定区域，相对坐标 `{x_min, y_min, x_max, y_max}` 取值 0~1，缺省为整图；仅在以图搜图时可用                                     |
| `count`         | 返回条数，1-50，默认 10                                                                                                                           |
| `ori_question`  | 可选，触发搜索的用户原始问题，≤10000 字符                                                                                                         |
| `localization`  | 可选，用于优先返回本地化结果的 IP 地址                                                                                                            |
| `need_content`  | 是否返回页面图文内容（文字与图片分段数组），默认 `false` 只返回摘要；开启后压平为 Markdown 文本展示                                                |

支持的图片格式：JPEG、PNG、GIF（取首帧）、WebP，单边 10~8192 像素。

输出示例：

```
Input：
imageSearch(image_url="https://example.com/poster.webp", region={x_min: 0.15, y_min: 0.10, x_max: 0.85, y_max: 0.90}, query="同风格海报", count=1)

Output：
details: 以图搜图 共 1 条结果, 耗时 1.02s（Image/Thumbnail 为 7 天有效的临时链接，可直接访问）
Title: 如何复刻一个 DeepSeek App
Meta: 发布于 2026-11-15 | 站点=程序员的个人修养 / 工程现场 | 权威度=1/4 | 相关性=1.55
Image: https://search-image.deepseeksvc.com/image/k1.wH1X4VRmX0uMjqrNhDYYB6Ms7UQ4uXf…
Thumbnail: https://search-image.deepseeksvc.com/image/k1.YfLrAxeaxewerInupk1jIN44aB9vg2XIG…
OriginImage: https://denghy.cn/media/x-originals/deepseek-chat-history/HXI7NWPaEAAtXaG.jpg
Content: 如何复刻一个 DeepSeek App
如何复刻一个 DeepSeek App · X 原文封面
…（长摘要，此处截略）
URL: https://denghy.cn/articles/deepseek-chat-history
```

- `Image` / `Thumbnail`：DeepSeek 图片服务提供的临时链接，有效期 7 天，无需 API Key 即可直接访问；过期返回 410，重新搜索即可获取新链接
- `OriginImage`：网页中原图的原始地址，可能不存在或不保证能访问
- 以文搜图的输出格式相同，首行为 `details: 以文搜图 …`

#### `webFetch(url)`

抓取 `http/https` 网页（≤8192 字符），返回 Markdown 正文（超过 60000 字符自动截断保护）。

输出示例：

```
Input：
webFetch("https://example.com/")

Output:
已抓取 0.47s | Example Domain

该域名仅用于文档示例，无需获得许可。这并非一项服务，请勿将其用于测试和监控目的。

This domain is for use in documentation examples without needing permission\. This is not a service\; avoid relying on it for testing and monitoring purposes\.
…（多语言正文，此处截略）
```

## 开始

首先在 [platform.deepseek.com](https://platform.deepseek.com/api_keys) 申请 API Key。

### Linux / macOS 

在 MCP 客户端配置中加入：

```json
{
  "mcpServers": {
    "DeepSeek_Search": {
      "command": "npx",
      "args": ["-y", "deepseek-websearch-mcp"],
      "env": {
        "DEEPSEEK_API_KEY": "你的API Key"
      }
    }
  }
}
```

### Windows

Windows 首先进行全局安装：

```shell
npm install -g deepseek-websearch-mcp
```

再在 MCP 客户端配置中加入：

```json
{
  "mcpServers": {
    "DeepSeek_Search": {
      "command": "cmd",
      "args": ["/c", "deepseek-websearch-mcp"],
      "env": {
        "DEEPSEEK_API_KEY": "你的API Key"
      }
    }
  }
}
```

## 计费与限流

- Search / Fetch 定价以[官方文档](https://api-docs.deepseek.com/zh-cn/guides/search)为准；失败、空结果、超时**不计费**，结果条数不影响单价；文本搜索与图片搜索同价，自动重试不会产生重复费用
- 每账号 Search 限 **100 QPS**（文本与图片搜索共用）、Fetch 限 **25 QPS**，两者独立计数；Fetch 另有按域名限流，超限返回 429
- 本 server 对 400 / 401（Key 无效）/ 402（余额不足）/ 403（安全策略）/ 404（无内容）/ 408 / 413 / 429（限流）/ 5xx 返回中文错误说明，重试耗尽时标注已重试次数，便于 Agent 自行判断是否再次重试

## 注意事项

- 本项目为**非官方**社区实现，与 DeepSeek 无关联；API 行为以[官方文档](https://api-docs.deepseek.com/zh-cn/api/search)为准
- 调用产生费用由使用者自行承担
- 请勿将 API Key 提交进任何仓库；本 server 仅通过环境变量 `DEEPSEEK_API_KEY` 读取密钥
- 图片搜索返回的 `Image` / `Thumbnail` 为 7 天有效的临时链接，需要长期保存请及时下载或改用 `OriginImage`

## License

[MIT](LICENSE)
