# Orca Translate

[Orca](https://github.com/stablyai/orca) 聊天翻译插件：用中文写，发出去是英文；英文回复一键看中文。

![演示](docs/demo.gif)

- 输入框旁「ZH→EN」开关（按对话单独开），回车时先把中文翻成英文再发送；`Option+回车`（Windows `Alt+回车`）发原文
- 回复和自己的消息上有「EN | ZH」，点一下切换译文
- 翻译接口：OpenAI 兼容（默认 DeepSeek）或 Anthropic `/v1/messages`，可填中转地址
- API Key 存在 Orca 插件加密存储，不落文件

## 原理

Orca 插件接口改不了聊天界面，所以插件通过 Orca 的**远程调试端口（9333）**往界面里注入脚本：

```
面板 → 插件 worker → 常驻注入器 scripts/injector.mjs
                       ├─ 经调试端口把 page/translate.js 注入 Orca 界面
                       └─ 页面的翻译请求转回这里，调翻译接口（Key 只在这里）
```

因此 Orca 必须带调试端口启动，面板里的「重启 Orca」按钮会帮你处理。注意：调试端口只监听 `127.0.0.1`，但本机任何程序都能通过它控制 Orca。

## 使用

1. 安装插件（需要 Orca ≥ 1.4.248）：

   ```sh
   git clone https://github.com/GakkiNoOne/orca-translate.git
   orca plugin dev load ./orca-translate
   ```

   按提示确认授权（会打印 `--approve <fingerprint>`，再执行一次带上它）。

2. 打开右侧栏 **Orca Translate** 面板：选接口、填 API Key，点「保存」「测试」。
3. 打开「对话翻译」开关。没有调试端口时点「重启 Orca」。
4. 回到聊天，在输入框旁打开「ZH→EN」。

状态栏「译」：绿色 = 正常，黄色 = 开着但没生效（悬停看原因）。

数据、日志、缓存在 `~/.orca/orca-translate/`（Windows：`%USERPROFILE%\.orca\orca-translate\`）。

## 让 Orca 里的 Agent 帮你装

在 Orca 的对话里发：

```
帮我安装 Orca 插件 https://github.com/GakkiNoOne/orca-translate ：
clone 到本地后执行 orca plugin dev load <目录>，把它打印的授权说明和 fingerprint 给我看，
我确认后再用 --approve <fingerprint> 加载，最后用 orca plugin open 打开它的面板。
```

装好后按上面第 2~4 步配置即可。
