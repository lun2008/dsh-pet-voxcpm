# 发布清单

版本：`1.2.0`（尚未发布）。npm 包名 `dsh-pet-voxcpm` 已确认未被占用。

## 1. 创建 GitHub 仓库

在 GitHub 新建公开仓库 `lun2008/dsh-pet-voxcpm`，不要勾选初始化 README、.gitignore 或 License。创建后添加 topic `dsh-plugin`。

本目录已经完成 `git init`、首次提交和 `v1.2.0` 标签，并已把 `origin` 设为 `https://github.com/lun2008/dsh-pet-voxcpm.git`。仓库创建后推送：

```sh
cd /Users/zhangzilun/Documents/deepseek-harness/default-workspace/dsh-pet-voxcpm
git push -u origin main --tags
```

本机当前没有配置 GitHub SSH 密钥，也没有 `gh` 或 npm 登录。首次推送前需要完成 GitHub 认证（例如 `gh auth login`、GitHub Desktop，或给 HTTPS 配置 PAT）；如果改用 SSH，请把 `origin` 换成 `git@github.com:lun2008/dsh-pet-voxcpm.git`。

## 2. 发布到 npm

当前机器尚未登录 npm，需要先在终端执行：

```sh
npm login
npm publish --access public
npm view dsh-pet-voxcpm version
```

若 npm 写日志时提示缓存目录无权限，可临时指定缓存：

```sh
npm_config_cache=/tmp/dsh-npm-cache npm publish --access public
```

## 3. 提交到 dsh-market 索引

向 `awesome-dsh-plugin/awesome-dsh-plugin` 提交 PR，只新增一个文件：

`data/plugins/lun2008__dsh-pet-voxcpm.yml`

```yaml
url: https://github.com/lun2008/dsh-pet-voxcpm
name: lun2008/dsh-pet-voxcpm
category: voice
description:
  en: "Adds local VoxCPM voice cloning to dsh-pet speech."
  zh: "把本机 VoxCPM 声音克隆接入 dsh-pet 语音播报。"
icon: https://raw.githubusercontent.com/lun2008/dsh-pet-voxcpm/main/assets/icon-180.png
```

提交前注意事项：

- GitHub 仓库创建需满 1 天，并且仓库已有 `dsh-plugin` topic；
- npm 包的 `repository` 字段已经指向该仓库，发布后可自动关联；
- 不要手改索引仓库生成的 README；
- `screenshots.json` 是可选的，目前未放。等插件在 dsh-pet 设置页显示后，可补一张真实截图（放在 `docs/screenshots/voice-list.png`），并在 `package.json` 旁新增 `screenshots.json`：

  ```json
  [
    "docs/screenshots/voice-list.png"
  ]
  ```

## 4. 发布后确认

- 重启 DeepSeek Harness，在插件页确认 `dsh-pet-voxcpm` 的详情页能显示 `docs/DETAIL.md` 中的插图；
- 在 dsh-pet 设置页确认 VoxCPM 音色分组；
- 用 `npm view dsh-pet-voxcpm` 确认 npm 上已有版本。
