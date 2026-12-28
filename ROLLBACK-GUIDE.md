# 如何回到升级前

先保存工作，等播报结束，正常退出 DeepSeek Harness。保留旧版目录、升级目录和安装前的备份。不要删除模型、音色、同名提示文本、隐藏目录或语音缓存。

## 原来没有安装 VoxCPM 插件

仅在确定本次为首次安装时，在 Mac 的“终端”执行下行命令。它从桌面配置中移除本插件的注册。它不会替你移除 dsh-pet，也不需要清理音色目录。

```sh
pnpm_config_offline=true pnpm_config_ignore_scripts=true "/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh" plugin --profile desktop remove dsh-pet-voxcpm
```

## 原来使用本地插件

保留升级目录，使用同名本地链接切回原目录，不要先卸载。下例只适用于经负责人确认旧目录就是 `~/VoxCPM-Old/dsh-pet-voxcpm` 的 Mac。其他人请把路径换成自己记录的原目录。先在访达确认旧目录存在，其 `package.json` 是旧版本。原目录若是失效链接，先停止。

```sh
"/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh" plugin --profile desktop add "dsh-pet-voxcpm@link:$HOME/VoxCPM-Old/dsh-pet-voxcpm" --offline --ignore-scripts
```

## 原来由市场安装，或上述步骤失败

请让负责人按原来的来源和确切版本恢复。先把升级后配置另存，不要直接覆盖。对照备份的桌面配置与锁文件，检查期间是否发生其他插件或设置变化。只恢复与本包有关的差异，用原安装方式让依赖目录与记录一致。单独复制配置文件可能留下错误的安装链接。缺少旧版安装来源或有其他改动时，不要自行强制操作。

## 确认恢复成功

重新打开 DSH，核对插件列表和原音色，试播一条从未说过的新句子。首次安装后卸载的用户应恢复原语音提供方。不要用曾播放的同一句判断版本，缓存可能仍命中升级期间的音频。全程无需提交代码、修改 Python 或删除文件。
