# config/sites Index

> **重要**：新增/移除 provider 时必须同步 `src/lib/sites/registry.js` 与本文件。

## 职责

每个 JSON 是一个 site provider 的运行时配置：URL、selector 候选列表、超时、局部限流策略（`rateLimit`）、增量风控检测关键词（`riskPatterns`）、provider-specific 旋钮（如 ChatGPT 的 `promptTemplates`）。

## 文件清单

- `gemini.json`：Gemini 网页生图选择器（包含全尺寸下载按钮、关闭按钮等）
- `chatgpt.json`：ChatGPT 选择器（prompt 输入、send 按钮、stop 按钮、assistant message、result image）+ `promptTemplate`
- `flow.json`：Google Flow 选择器（项目新建/重命名、直出模式切换、设置触发器、模型/原生分辨率/比例/张数/思考等级分组、cookie 横幅、生成 RPC id、添加素材、编辑器 2K/4K 下载）与默认值（`defaultModel=nano-banana-3`、`defaultCount=4`）

## 漂移修复约定

- 优先在本目录的 JSON 里改 selector 候选列表，不要去改 `src/lib/sites/<name>.js` 的命令逻辑。
- 选择器以候选数组保存，加新 selector 不会破坏旧 selector 仍命中的场景。
- ChatGPT 的 selector 漂移频率高于 Gemini，预期 V1.1 之前会经常更新 `chatgpt.json`。
