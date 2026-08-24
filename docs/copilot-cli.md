# 在普通 VS Code 终端中使用 Copilot CLI

PolyBridge 可以把已保存的中转站、模型和 API Key 自动交给 GitHub Copilot CLI。配置完成后，日常使用就是：

```text
新建一个普通 VS Code 终端 → 输入 copilot → 使用你选择的 PolyBridge 模型
```

不需要专用终端、不需要编辑 PowerShell profile / `.bashrc`，也不需要手动 `export` 环境变量。

> 适用范围：本文的「自动」方式只作用于 **当前 VS Code 窗口中新建的集成终端**。Windows Terminal、独立 PowerShell、cmd、macOS Terminal、SSH 会话和 CI 不会自动读取 VS Code 扩展的 SecretStorage，见[外部终端与 CI](#外部终端与-ci)。

## 两分钟上手

### 1. 安装 Copilot CLI

先在任意终端检查：

```bash
copilot --version
```

没有该命令时安装：

```bash
npm install -g @github/copilot
```

安装后关闭并重新打开终端，再次运行 `copilot --version`。首次使用仍可能需要按照 Copilot CLI 的提示登录 GitHub。

### 2. 在 PolyBridge 配好中转站

1. 点击 VS Code 左侧活动栏的 **PolyBridge**，打开管理界面。
2. 添加中转站：填写地址、接口格式、模型列表，然后点击 **保存设置**。
3. 点击中转站标题右侧的 **填写密钥**，将 API Key 保存到 VS Code SecretStorage。
4. 确认要用于 CLI 的模型已勾选 **支持工具调用**。Copilot CLI 要求上游支持**流式输出和工具调用**。

### 3. 打开 CLI 终端开关

在管理界面的 **Copilot CLI** 卡片中：

1. 在「**1 选择 CLI 的默认模型**」选中想作为默认值的模型。
2. 打开「**2 让 VS Code 终端里的 copilot 走中转站**」。
3. 卡片应显示「**已就绪**」和模型名称。如果显示「尚未生效」，先按它给出的原因处理，例如填写 API Key 或重新选择已删除的模型。

也可从命令面板运行：

```text
Poly Model Bridge: Toggle Copilot CLI in Terminals
```

第一次打开时它会要求选择默认模型。

### 4. 新建一个普通 VS Code 终端

使用终端面板的 **+** 新建终端，或运行 **Terminal: Create New Terminal**。默认 PowerShell、bash、zsh、cmd 都可以。

> 已经在开关之前打开的终端不会被修改。**必须新建一个终端**。

在新终端中直接运行：

```bash
copilot
```

这就是普通 Copilot CLI，只是所有模型请求会被送往刚才选择的中转站和模型。

## 如何确认确实走了中转站

建议至少检查其中一项：

1. **管理界面状态**：CLI 卡片显示「已就绪：现在新建一个普通 VS Code 终端，输入 `copilot` 就会使用……」。
2. **PolyBridge 输出通道**：运行 **View: Output**，下拉选择 **PolyBridge**。应看到类似：

   ```text
   [cli] 终端注入已启用
   [cli] 我的中转站/模型ID -> https://example.com/v1 (type=openai)
   ```

   此处不会输出 API Key。
3. **中转站后台日志 / 用量面板**：发一条简单请求，例如“读取当前目录的 `package.json` 并告诉我 version”，确认请求模型和 URL 与预期一致。

CLI 设置了自定义 Provider 后，CLI 的 GitHub 订阅模型不会用于该终端，GitHub AI Credits / Premium Requests 也不应被该次模型请求消耗。

## 关闭后恢复 GitHub Copilot

回到 PolyBridge 的 **Copilot CLI** 卡片关闭开关，或再次运行：

```text
Poly Model Bridge: Toggle Copilot CLI in Terminals
```

然后**新建一个终端**。这个新终端中的：

```bash
copilot
```

就恢复为 GitHub Copilot 默认模型。旧终端保留其创建时的环境，关闭即可。

## 切换 CLI 模型

### 换默认模型（最可靠）

适用于任何模型，包括不同中转站、不同协议、独立 URL 或不同 token 上限：

1. 打开 **Copilot CLI** 卡片。
2. 在默认模型下拉框中选择目标模型。
3. 开关已打开时，PolyBridge 会立即更新**之后新建**终端的配置。
4. 退出当前 CLI，创建一个新 VS Code 终端，然后运行 `copilot`。

### 同一连接配置的快速重启

`/model` 不能切换本地 BYOK 模型；这是 Copilot CLI 的限制。对**连接配置完全相同**的模型，PolyBridge 会在「换模型」区域列出可以直接运行的命令，例如：

```bash
copilot --model gpt-5-mini
copilot --model gpt-5 --effort high
```

先退出当前 CLI，再在同一个已注入的 VS Code 终端运行其中一条即可。

为什么不是所有同中转站模型都列在这里？`--model` 只改变模型 ID；如果另一个模型使用不同 endpoint、接口格式、请求头或 token 上限，继续沿用旧环境会产生隐蔽错误。对这些模型请使用上面的「换默认模型」流程。

### 为什么 `/model` 没有 PolyBridge 模型？

Copilot CLI 的本地环境变量 BYOK 模式是单 Provider 模式：设置 `COPILOT_PROVIDER_BASE_URL` 后，CLI 会返回空的模型列表。因此会话内 `/model` 无法显示或热切换 PolyBridge 模型。

CLI SDK 内部确实存在 `providers` / `models` 多模型注册表，但交互式 `copilot` 命令尚未开放环境变量、配置文件或命令行参数来填写它。这个限制来自 CLI，不来自你的网关或 PolyBridge。

## 外部终端与 CI

PolyBridge 的自动开关故意只作用于 VS Code 集成终端：API Key 存在 VS Code SecretStorage 中，扩展不能、也不应该把它写入用户环境变量、PowerShell profile、`.bashrc`、PATH wrapper 或仓库文件，让系统中所有进程长期读取。

若要在 Windows Terminal、独立终端、SSH 或 CI 使用：

1. 在 PolyBridge 的 **Copilot CLI → 手动配置（外部终端、Windows Terminal、CI 等）** 展开区域选择 shell。
2. 点击 **复制环境变量**。
3. 粘贴到目标终端后，将 `YOUR_API_KEY_HERE` 替换为真实 Key，再运行 `copilot`。

复制内容始终使用占位符，不会从 SecretStorage 读取明文 API Key。不要把替换后的内容提交到 Git、粘贴到聊天记录或保存到 shell 初始化文件。CI 应使用平台自己的 Secret / encrypted variable 功能。

## 请求格式与认证

PolyBridge 会按模型配置转换为 Copilot CLI 的 BYOK 环境变量：

| PolyBridge 接口格式 | CLI Provider | CLI 请求路径行为 |
| --- | --- | --- |
| Anthropic Messages | `anthropic` | CLI 从根地址追加 `/v1/messages` |
| OpenAI Chat Completions | `openai` | CLI 从 `/v1` 追加 `/chat/completions` |
| OpenAI Responses | `openai` + `responses` | CLI 从 `/v1` 追加 `/responses` |

- 自定义请求头以 `名称: 值` 的形式发送；不是 JSON。
- OpenAI 协议通常使用 `Authorization: Bearer`。若中转站要求 `x-api-key`，PolyBridge 会兼容发送它并在面板提示可能的网关限制。
- 模型的「单独网址」如果不是该协议的标准路径，CLI 无法原样使用；它只能拼接自身固定的协议路径。请改用支持标准路径的中转站地址。

## 安全边界

打开开关后，API Key 会进入**此 VS Code 窗口之后创建的集成终端的 shell 环境**，以便你能直接输入 `copilot`。因此：

- 请不要在该终端执行不信任的脚本，或把完整环境输出到日志；同一用户下的任何进程环境变量都不是长期密钥保险箱。
- API Key 不会写进 `settings.json`、管理网页、复制预览或扩展包；关闭 VS Code，或关闭开关后新建终端，变量就不再注入。
- 点击 **现在新开一个终端并启动** 或从终端 `+` 下拉选择 **Copilot CLI (PolyBridge)** 时，PolyBridge 会额外向 CLI 传入 `--secret-env-vars`，要求它从其工具和 MCP 子进程环境中剥离 provider 凭据，并在 CLI 输出中脱敏。
- 在普通集成终端手动输入裸 `copilot` 时，CLI 没有能由环境变量配置的等价 `--secret-env-vars` 默认值；这是「一条命令直接启动」的便利性边界。仍应只在可信工作区使用，并避免让模型 / 工具读取环境变量。

## 排障

| 现象 | 排查方式 |
| --- | --- |
| `copilot` 不是命令 | 运行 `npm install -g @github/copilot`，重开终端，检查 `copilot --version`。 |
| 普通终端仍走 GitHub | 确认 CLI 卡片显示「已就绪」，然后**新建** VS Code 集成终端。旧终端不会更新。 |
| 卡片显示「尚未生效」 | 阅读卡片橙色原因：最常见是尚未保存 API Key、选择的模型已删除或模型未勾选工具调用。 |
| 401 / 403 | 检查该中转站的 API Key 和认证方式；Anthropic 常用 `x-api-key`，OpenAI 常用 Bearer。 |
| 400 / `protocol_mismatch` | 模型的协议与中转站不匹配。检查模型的「接口格式」。 |
| `/model` 没有模型 | 正常现象，本地环境变量 BYOK 不支持原生模型列表；使用「换默认模型」或显示出来的 `copilot --model` 命令。 |
| `--model` 切换仍报错 | 只使用 CLI 面板「换模型」区域列出的命令。若目标不在列表，重新选择默认模型并新建终端。 |
| 想在 Windows Terminal / CI 直接运行 | 自动开关不覆盖外部终端；使用「手动配置」片段并将 Key 交给安全的 secret 管理机制。 |
