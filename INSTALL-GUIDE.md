# 先读这里 · Mac 安装 1.3.0

请使用 GitHub Release 的 `dsh-pet-voxcpm-1.3.0.zip`，先核对同页校验值。升级用户先读 [升级说明](UPGRADE.md)。本指南适用于已配置本地语音环境的 Mac。不要从市场搜索同名包代替这份 ZIP。

## 开始前

- 确认 DeepSeek Harness 里已经能看到 dsh-pet，桌宠能正常聊天。此次检查使用 DSH 0.4.0-rc.1、dsh-pet 0.4.14 和 Apple 芯片；macOS ARM64 已由负责人确认正式桌宠实机验收通过（发布工作区未附带独立桌面窗口实机日志）。Windows 和 Linux 尚未完成实机验证。
- 需要已有的 VoxCPM Python 环境、完整本地 VoxCPM2 模型和自己有权使用的声音。本项目**不分发** Python 运行环境、模型权重或私人音库。按上游安装流程安装 `voxcpm` 时，会通过 `funasr` 间接安装 `kaldiio 2.18.1`（NTT 评估用途许可，禁止分发及非评估商业用途），详见 [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md)。如果不确定环境是否齐全，请让负责人先检查，无需提供密码、Cookie 或原始录音。
- 已经有正常可用的 VoxCPM 音色时，保留原来的目录和文件。没有音色时，可将一条自己录制的清晰 WAV **复制**到 `~/.dsh/dsh-pet-voxcpm/voices/`，例如 `demo.wav`。可选的 `demo.prompt.txt` 只写录音中说的话。有同名文件就换新名字。若单独配置过目录，以原配置为准。
- 以下步骤适用于默认安装在“应用程序”的 Mac 版 DSH 和默认桌面配置。若使用自定义配置、受管理设备或另一套插件管理方式，请先联系负责人。测试前不要清空缓存。

## 1. 保存和备份

1. 保存当前工作。等桌宠说完话，正常退出 DeepSeek Harness。只在你决定开始使用时做这一步。
2. 打开访达，按 `Shift + Command + G`，输入 `~/.dsh/profiles/desktop`。在其他位置新建一个仅自己可访问、带日期的备份文件夹，复制其中已有的 `package.json`、`pnpm-lock.yaml`、`pnpm-workspace.yaml`、`cordis.yml` 和 `cordis.patch.yml`。不要把备份发给别人。
3. 如果已有 VoxCPM 插件，记录它的版本、原始安装方式、完整目录和当前音色。保留旧目录并另外备份实际插件文件。指向原目录的替身不能充当备份。若不能确认旧版如何恢复，先不要安装。可参阅 [回退指南](ROLLBACK-GUIDE.md)。
4. 双击解压 ZIP。用访达按 `Shift + Command + H` 打开个人文件夹，新建 `VoxCPM-1.3.0`，把整个 `dsh-pet-voxcpm` 文件夹放进去。已有同名文件夹时不要替换。确认 `VoxCPM-1.3.0/dsh-pet-voxcpm` 里直接能看到 `index.js`、`tts-text.js`、`tts-rules.js`、`worker.py` 和 `package.json`。

## 2. 安装本地插件

打开“终端”，完整复制下面这一行，按回车。它只链接该目录，要求包管理器离线工作，禁用安装脚本。安装后请保留解压目录。

```sh
"/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh" plugin --profile desktop add "dsh-pet-voxcpm@link:$HOME/VoxCPM-1.3.0/dsh-pet-voxcpm" --offline --ignore-scripts
```

看到 `dsh-pet-voxcpm 1.3.0` 后再打开 DSH。若出现红色错误、找不到文件、缺少离线依赖或版本不兼容，请停止并按回退指南核对。不要强行安装、重复添加插件或输入管理员密码。空白测试配置中的成功记录不能保证每个已有配置都能离线安装。

## 3. 验收

1. 确认 dsh-pet 与本地 VoxCPM 插件均已启用，而且只出现一组 VoxCPM 本地音色。在桌宠设置的“语音播报”里选择自己的音色，确认桌面播报已打开。
2. 让桌宠回复一句从未合成过的话，例如 `（开心地摇尾巴）主人，你终于回来啦！（蹭蹭）`。检查**桌宠的回复气泡**有完整动作，扬声器只读“主人，你终于回来啦！”。如果模型没有照写，按实际回复判断。
3. 再试 `（挥手）Hello，明天（周六）见！`，应听到“周六”。纯动作 `（点头）` 应安静。点击一条新回复旁的喇叭再试手动播报。切换到另一音色后试一句新话。
4. 旧句子仍带动作时，换一句从未播过的正文。宿主可能直接使用旧音频。首次没有声音时先等模型加载，再试短句。0.4.14 客户端等候上限约 30 秒。请勿连续点播。
5. 仍异常时，告诉负责人设备型号、版本、自动或手动播报、脱敏后的测试短句和现象。不要发送个人录音、提示文本、配置文件或整份日志。

macOS ARM64 上负责人已确认正式桌宠实机验收通过（发布工作区未附带独立桌面窗口实机日志）。在其他设备或环境中首次安装时，请仍按上述步骤确认听感、实际气泡、手动点播和重开后的设置保留。
