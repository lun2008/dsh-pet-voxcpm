# Third-party notices

本插件不打包、不重新分发以下组件；它们由用户在本地自行安装，使用时应遵守各自的许可证。

## VoxCPM / VoxCPM2

- 项目：<https://github.com/OpenBMB/VoxCPM>
- 许可：Apache License 2.0（`voxcpm` Python 包与 `openbmb/VoxCPM2` 模型均为 Apache-2.0）

本插件通过子进程调用用户本机安装的 `voxcpm` Python 包并加载 `openbmb/VoxCPM2` 模型，属于对 Apache-2.0 组件的正常使用，未修改或再分发其代码与权重。

## dsh-pet

- 项目：<https://github.com/PC2005-cloud/dsh-pet>
- 许可：MIT

本插件仅通过 dsh-pet 提供的 `petApi7340` 语音注册接口与桌宠交互，未包含或修改 dsh-pet 的源代码与素材。

## 可选媒体导入工具

插件通过本机可执行文件调用 [FFmpeg](https://ffmpeg.org/) 提取音轨，并在 URL 模式下调用 [yt-dlp](https://github.com/yt-dlp/yt-dlp) 获取授权媒体。两者均由用户自行安装，源码包与 npm 文件清单不含其二进制文件。请核对所用构建及附带组件的许可。

## 分发边界

MIT 仅覆盖本项目有权许可的内容。dsh-pet 的角色、录音与动画有独立授权，本插件不提供这些资源。参考录音须自行获得许可。

- [PyTorch](https://github.com/pytorch/pytorch/blob/main/LICENSE) 含多项许可，按实际构建附带声明核查。[SoundFile](https://github.com/bastibe/python-soundfile) 使用 BSD-3-Clause，底层 libsndfile 独立许可。[huggingface_hub](https://github.com/huggingface/huggingface_hub) 使用 Apache-2.0。
- [VoxCPM2 模型卡](https://huggingface.co/openbmb/VoxCPM2) 与 [VoxCPM 源码](https://github.com/OpenBMB/VoxCPM) 分别核对。部分环境间接引入 [kaldiio 2.18.1](https://github.com/nttcslab-sp/kaldiio/blob/v2.18.1/LICENSE)，其许可有评估用途限制。使用或交付此类环境前先确认适用范围和授权。
- [FFmpeg](https://ffmpeg.org/legal.html) 的许可随编译配置变化，可能包含 GPL 组件。[yt-dlp](https://github.com/yt-dlp/yt-dlp#license) 源码采用 Unlicense，打包产物及可选依赖另核。以上外部工具、Python 环境与模型均未随包分发。
