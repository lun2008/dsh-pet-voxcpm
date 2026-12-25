# dsh-pet-voxcpm

给 [dsh-pet](https://github.com/PC2005-cloud/dsh-pet) 增加本机 VoxCPM 声音克隆音色。DeepSeek Harness 中桌宠的「语音播报 → 音色」会多出一组 VoxCPM 本地音色。

这是一个第三方插件，与 dsh-pet 和 OpenBMB / VoxCPM 官方均无隶属关系。

## 前提条件

插件**不附带**模型、Python 环境和任何参考音频，需要你自行准备：

1. 一个装有 [`voxcpm`](https://github.com/OpenBMB/VoxCPM) 的 Python 环境；
2. 已下载好的 VoxCPM2 模型（默认 `openbmb/VoxCPM2`，首次需联网下载，之后插件以离线模式加载）；
3. 你自己的参考音频（见下文）。

## 安装

1. 在 DeepSeek Harness 的插件市场 / 插件页安装 `dsh-pet-voxcpm`，或在 profile 中执行：

   ```sh
   dsh plugin --profile <profile> add dsh-pet-voxcpm
   ```

2. 确保 dsh-pet 已安装并启用。
3. 在 dsh-pet 设置页的「语音播报 → 音色」中选择 **VoxCPM 本地克隆 / 你的音色名**。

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

## 环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `VOXCPM_PYTHON` | `~/voxcpm-env/bin/python` | 装有 `voxcpm` 的 Python 解释器 |
| `VOXCPM_MODEL` | `openbmb/VoxCPM2` | 模型 ID 或本地路径 |
| `VOXCPM_DEVICE` | macOS 为 `mps`，其他平台为 `cpu` | 推理设备，如 `cpu`、`mps`、`cuda` |
| `VOXCPM_VOICES_DIR` | `~/.dsh/dsh-pet-voxcpm/voices` | 参考音频目录 |

首次合成会在后台加载模型（可能需要十几秒），之后复用同一个 Python 进程。日志位于系统临时目录的 `dsh-pet-voxcpm.log`。

## 版权与使用提醒

参考音频和克隆出的声音**不会随插件发布**，需要用户自行提供。请只使用你本人录制的声音，或已获得声音权利人与录音权利人明确授权的声音；未经许可克隆并传播他人的声音可能侵犯录音制作者权、表演者权以及自然人声音权益。不要把克隆出的声音用于冒充、诈骗或误导他人。

## 许可证

本插件以 [MIT](./LICENSE) 许可证发布。它依赖的第三方组件（VoxCPM、dsh-pet）不被本包分发，详见 [THIRD-PARTY-NOTICES.md](./THIRD-PARTY-NOTICES.md)。
