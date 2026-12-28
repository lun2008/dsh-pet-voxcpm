# dsh-pet-voxcpm

给 [dsh-pet](https://github.com/PC2005-cloud/dsh-pet) 增加本机 VoxCPM 声音克隆音色。DeepSeek Harness 中桌宠的「语音播报 → 音色」会多出一组 VoxCPM 本地音色。

这是一个第三方插件，与 dsh-pet 和 OpenBMB / VoxCPM 官方均无隶属关系。

> GitHub 版本 `1.3.0`。从 1.2.0 或试用版升级请看 [升级说明](UPGRADE.md)。已在 macOS ARM64 完成本地 MPS 合成、系统播放器测试，并由负责人确认正式桌宠实机验收通过（本发布工作区未附带独立桌面窗口实机日志）。Windows/Linux 尚未完成实机验证；Windows 11 x64 仍处于适配阶段，环境配置与验收步骤见 [Windows 兼容性说明](./WINDOWS-COMPATIBILITY.md)。

## 前提条件

插件**不分发** Python 运行环境、模型权重或私人音库，需要你自行准备：

1. 一个装有 [`voxcpm`](https://github.com/OpenBMB/VoxCPM) 的 Python 环境；
2. 已下载好的 VoxCPM2 模型（默认 `openbmb/VoxCPM2`，首次需联网下载，之后插件以离线模式加载）；
3. 你自己的参考音频（见下文）。

> **第三方传递依赖许可提示**：按上游安装流程安装 `voxcpm` 时，会通过无条件依赖 `funasr` 间接安装 `kaldiio 2.18.1`（`voxcpm` → `funasr` → `kaldiio`）。本机核验的 `kaldiio 2.18.1` 许可为 NTT 评估许可（`SOFTWARE LICENSE AGREEMENT FOR EVALUATION`），明确限制仅用于特定内部评估并禁止分发、转让及非评估商业用途。本插件源码包不包含 `kaldiio` 或任何 Python 运行环境，详见 [THIRD-PARTY-NOTICES.md](./THIRD-PARTY-NOTICES.md)。

## 安装 1.3.0

请按 [Mac 安装指南](INSTALL-GUIDE.md) 操作，保留原版以便 [回退](ROLLBACK-GUIDE.md)。请下载本仓库 v1.3.0 Release 中的 `dsh-pet-voxcpm-1.3.0.zip` 并核对 SHA-256。本次仅通过 GitHub 分发。适用的 DSH 范围为 `^0.4.0-rc.1`。

## 语音与气泡

本地 TTS Text Processor 1.0 仅处理送往 Python 的朗读文本。例如 `（开心地摇尾巴）主人，你终于回来啦！（蹭蹭）` 只读正文，气泡仍显示完整回复。`明天（周六）见` 中的说明会保留。只有动作时返回 50 毫秒静音。处理器不可用时仍用原文合成。旧缓存命中时不会再调用插件，请用新句子验收。

## 添加音色

把参考音频放进用户目录：

```
~/.dsh/dsh-pet-voxcpm/voices/
```

- 支持 `.wav`（推荐）、`.flac`、`.ogg`、`.mp3`；
- 文件名（去掉扩展名）就是音色名，例如 `my-voice.wav` 显示为 `my-voice`；
- 保存后几秒内自动出现在音色列表里，无需改代码或重装插件；
- 可选：在音频旁放一个同名的 `.prompt.txt`（例如 `my-voice.prompt.txt`），写入参考音频里说的那句话，插件会改用 VoxCPM 的续写 / 极致克隆模式，语气口音更像原声。

建议参考音频为 5～15 秒、单人、无明显背景噪声的干声。

空目录会保持监听，发现首个音频后注册，删除最后一个音色时注销。设置了 DSH_HOME 时，默认音色目录位于该目录下的 dsh-pet-voxcpm/voices。VOXCPM_VOICES_DIR 可单独覆盖它。

同一目录内按中文文件名排序，用户目录优先于源码中的 assets。空白会在 ID 中转为连字符，冲突时依次追加 -2、-3。增删冲突文件可能改变 ID，建议使用唯一文件名。监听失效时每 5 秒补扫一次。能否解码具体格式取决于本地音频库。

## 媒体导入后端（可选）

在可信本地 Node.js 程序中从 `dsh-pet-voxcpm/media-import` 导入 `importVoice`。传入 `name` 和 `url` 或 `filePath`（本地绝对路径）其中一项。调用方须先取得下载、处理和使用声音的授权，再传入 `rightsConfirmed: true`。`promptText`、`signal` 和 `onProgress` 可选。

本地视频需要 PATH 中的 FFmpeg。公开视频链接另需近期版本的 yt-dlp。插件不会自动下载安装工具、读取浏览器 Cookie 或尝试解除访问限制。导入完整第一条音轨，生成 16 kHz 单声道 PCM16 WAV，建议选择简短清晰的单人片段。重名拒绝保存，成功后由现有音色目录监听刷新。当前没有新增界面。

## 音色库管理后端

从 `dsh-pet-voxcpm` 导入 `getVoiceLibrary`，使用插件启用时的同一上下文查询已注册音色、文件可读状态、提示文件和 ID 冲突。状态检查只访问文件元数据。未提供可靠的使用状态时，管理接口保持只读。启用写操作后，重命名会同步处理独占提示文本，删除需要单独二次确认。内置音色、使用中音色和存在不安全文件的音色不会被修改。接口约定与错误处理见 [VOICE-LIBRARY.md](./VOICE-LIBRARY.md)。

管理操作会在音色目录保存 `.voxcpm-retired-` 开头的空目录，用于避免同名重建时沿用旧缓存。备份、移动音色库时请保留这些隐藏目录。旧缓存由 dsh-pet 自行淘汰。本轮没有新增设置界面或改变宿主配置。

## 预下载和离线运行

先按 [VoxCPM 安装说明](https://github.com/OpenBMB/VoxCPM) 准备与设备匹配的 PyTorch 和 voxcpm，确保同一环境可导入 soundfile 和 huggingface_hub。以下命令在含 worker.py 的插件目录运行。使用与插件相同的系统账户、解释器和 Hugging Face 缓存配置，下载时不要启用 HF_HUB_OFFLINE。

macOS / Linux 示例

```sh
"$HOME/voxcpm-env/bin/python" worker.py --download-only --model openbmb/VoxCPM2
```

Windows PowerShell 示例

```powershell
& "$HOME\voxcpm-env\Scripts\python.exe" worker.py --download-only --model openbmb/VoxCPM2
```

命令仅请求模型快照，不执行推理。已有完整本地模型目录时跳过下载，直接设置 VOXCPM_MODEL 为绝对路径。运行时插件设置 HF_HUB_OFFLINE=1 和 local_files_only=True。缓存缺失时会返回加载错误，不会自动联网。先核对模型 ID、缓存和解释器是否与下载时一致。

## 环境变量

在启动 DeepSeek Harness 的环境中设置并重启宿主。GUI 启动的应用可能不继承终端变量。

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| VOXCPM_PYTHON | 自动查找 | 解释器路径或 PATH 命令，不附带参数。优先用户主目录下 voxcpm-env，再查 VIRTUAL_ENV、CONDA_PREFIX，最后尝试 Windows 的 python.exe 或其他平台的 python3 |
| VOXCPM_MODEL | openbmb/VoxCPM2 | Hub ID 或模型目录，推荐绝对路径 |
| VOXCPM_DEVICE | auto | 按 PyTorch 报告依次选 CUDA、MPS、CPU。可指定 cpu、mps、cuda 或 cuda:N，显式设备不可用时直接报错 |
| VOXCPM_VOICES_DIR | ~/.dsh/dsh-pet-voxcpm/voices | 参考音频目录，默认跟随 DSH_HOME |
| VOXCPM_PRELOAD | 0 | 设为 1 时，注册后若已有音色则提前离线加载模型，不送入音频或发起推理 |
| VOXCPM_SHUTDOWN_MS | 5000 | 正常卸载时等待 EOF 退出的毫秒数，包含在途请求收尾 |
| VOXCPM_TIMEOUT_MS | 180000 | 单次请求从入队开始的毫秒数，包含首次加载 |
| VOXCPM_MAX_REQUESTS | 32 | 包括执行中的任务，满时拒绝新请求 |

目标组合是 macOS Apple Silicon 的 MPS / CPU、Windows 和 Linux 的 NVIDIA CUDA / CPU。路径与设备分支有模拟测试，实际可用性取决于本地环境，尚未完成跨平台实机推理验证。升级前使用 CPU 的机器若需保持原行为，请显式设为 cpu。

默认首次请求加载模型，后续请求复用进程串行执行。预加载会提前占用内存，日志显示 worker ready 后才可省去首条加载时间。dsh-pet 0.4.14 客户端对合成请求固定等待 30 秒。插件超时仅约束提供方，无法延长客户端时限，长文本与慢设备仍可能超时。

等待中的请求取消只移除该项，加载失败会结束当前批次。在途取消或超时会拒绝该请求并关闭 stdin，最多等 1 秒（不超过卸载期限）让 Worker 自行退出。旧进程关闭后继续队列。正常卸载拒绝未发送项，在宽限期内接收最后一个已发送请求的结果。宽限期到期后，macOS 和 Linux 先发送 SIGTERM，2 秒后仍未退出才发 SIGKILL。Windows 尝试对本插件启动的 Worker 进程树执行 taskkill，失败时仅终止直接子进程。

脚本仍从安装目录定位。只有启动时确实指向本模块的桌面安装链接，后续才会重新解析。移动后需更新链接，其余安装方式请从新目录重新加载。运行中的进程和 JS 不会自动换版。模型、解释器和自定义库路径请使用绝对路径。

每次启动创建私有临时工作目录（cwd）。运行期间的 `dsh-pet-voxcpm.log` 在其中按约 1 MiB 轮转一次，关闭时连同本次编译缓存清理。宿主可接收脱敏诊断。dsh-pet 自身仍可能记录音色标识和路径，请使用匿名文件名。

请将 `VOXCPM_VOICES_DIR` 指向真实目录。仅使用目录第一层普通文件，勿用指向目录或文件的符号链接。同名提示文本限 UTF-8、最多 1 MiB、单一硬链接。提示缺失时使用普通克隆，存在但不可安全读取时该请求失败。单条 IPC 请求含换行最多 1 MiB，响应不计换行最多 64 MiB。

## 开发测试

在源码根目录执行 `npm test`。使用 Node.js 内置测试框架和 Python 标准库，可用 TEST_PYTHON 指定测试解释器。测试用真实 Python 创建无 pip 的临时虚拟环境，模拟 PyTorch、Hub、VoxCPM 与 SoundFile，不使用个人音频和模型。完整联测须将 TEST_PET_VOICE_DIR 指向可信的 dsh-pet 0.4.14 的 src/host/voice 绝对目录，并用 TEST_PYTHON 指定 CPython。未提供这些条件时可选用例会跳过。使用支持原生加载 TypeScript 和同步加载 ESM 的 Node 22.24.0 或 24.22.3。

## 版权与使用提醒

参考音频和克隆出的声音**不会随插件发布**，需要用户自行提供。请只使用你本人录制的声音，或已获得声音权利人与录音权利人明确授权的声音；未经许可克隆并传播他人的声音可能侵犯录音制作者权、表演者权以及自然人声音权益。不要把克隆出的声音用于冒充、诈骗或误导他人。

## 许可证

本插件以 [MIT](./LICENSE) 许可证发布。它依赖的第三方组件（VoxCPM、dsh-pet）不被本包分发，详见 [THIRD-PARTY-NOTICES.md](./THIRD-PARTY-NOTICES.md)。
