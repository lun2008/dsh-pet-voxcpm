# 音色库管理接口

适用于 1.3.0 的 Node.js 管理接口。保留现有 Provider、Python Worker、JSON IPC、原始音色路径与 DSH 配置。未新增 UI、网络服务或外部依赖。

## 获取当前实例

在已执行 `apply(ctx)` 的插件模块内，向同一上下文请求管理句柄。不需要再次启用插件。所有管理方法同步返回或抛出 `VoiceLibraryError`。供可信的本地设置后端使用，界面仅应传递 ID、版本、目标名称和确认信息。

```js
import { getVoiceLibrary } from "dsh-pet-voxcpm";

const reader = getVoiceLibrary(ctx);
const registered = reader.list();
const orphans = reader.listOrphanPrompts();
```

默认只读。需要写操作时，接入方应在受信任的后端实现 `getProtectedVoices`，同步返回当前选中、播放中以及宿主已排队但尚未派发的音色 ID 数组。可使用本地 ID 或 `voxcpm/音色ID`。只有确定当前没有受保护的音色时才返回空数组。未知时应返回 `null`。不要信任前端直接提交的使用状态。

```js
const library = getVoiceLibrary(ctx, { getProtectedVoices: readProtectedIds });
const rows = library.refresh();
const item = rows.find(row => row.id === selectedLibraryItemId);
if (item?.editable) {
  const { voiceId } = library.checkName(proposedName);
  const updated = library.rename({
    id: item.id, revision: item.revision, name: proposedName,
  });
}
```

示例中的 `readProtectedIds` 是未来宿主集成需要实现的回调。已核对的 dsh-pet 0.4.14 注册表只负责注册和查询，不能单凭注册表判断客户端选中及播放状态。回调缺失、异常、异步或返回值无效时禁止写操作。插件自身另外检查等待队列、在途请求和 Worker 关闭阶段。卸载后原句柄失效。

## 信息和写入约定

| 方法 | 行为 |
| --- | --- |
| `list()` | 返回当前 `voxcpm` 注册表的快照，逐项检查真实文件状态。保留从注册到下次刷新期间已消失的记录，标为 `missing`。 |
| `refresh()` | 立即触发原有扫描和注册同步，返回更新后的列表。最后一个音色消失时注销，新增首个音色时恢复注册。 |
| `listOrphanPrompts()` | 列出用户目录第一层没有对应受支持音频的普通 `.prompt.txt` 文件名。不读取提示文本，不注册缺失的音色。 |
| `checkName(name)` | 预检名称及目标 ID，返回 `{voiceId}`。写入时再次检查。避免同名音频、归一化 ID、自动后缀、孤立提示及进行中的导入冲突。 |
| `rename({id,revision,name})` | 使用不带扩展名的新名称，保留原音频扩展名和可选提示文件，刷新后返回新条目。旧 ID 不再可选。 |
| `prepareDelete({id,revision})` | 检查使用状态、文件身份和权限，返回 `{id,name,includesPrompt,token,expiresAt}`。此步不删除文件。 |
| `confirmDelete({id,token,confirmed})` | 必须有同一句柄签发的有效令牌且 `confirmed === true`。成功返回 `{deleted:true,id}`。 |
| `cancelDelete()` | 撤回该句柄的待确认操作，不修改文件。 |

条目包括 `id`、`name`、`format`、`source`、`revision`、`status`、`audio`、`prompt`、`inUse`、`editable`、`conflict` 和 `sharedPrompt`。`audio` 与 `prompt` 分别返回 `{exists,readable,safe}`。例如 `format === "wav"` 时查看 `audio.exists` 和 `audio.readable`。使用 lstat 和读取权限检查，拒绝链接等不安全对象，不打开音频或转录文件。`ready` 表示元数据满足要求，不保证音频能够解码或提示文本编码有效。缺失提示文本允许普通克隆。`inUse === null` 表示无法确定使用状态。展示名和 ID 可能含个人信息，调用方不应直接写入日志。

`revision` 是基于文件身份、大小、时间和提示文件存在情况的摘要。写入必须使用最新条目版本。重命名或删除时只接受已注册本地 ID，通过内部映射定位文件。禁止传入任意路径，拒绝内置资源、路径穿越、目录替换、符号链接、额外硬链接、不可读素材、共享提示文件和目标覆盖。名称沿用媒体导入的跨平台规则。仅改变大小写、空白或 Unicode 表示导致同 ID 的改名也会被拒绝。

## 二次确认流程

```js
const ticket = library.prepareDelete({ id: row.id, revision: row.revision });
// 将名称和是否包含参考文本展示给用户，等待独立的确认动作。
const accepted = await confirmWithUser(ticket.name, ticket.includesPrompt);
if (accepted === true) {
  library.confirmDelete({ id: ticket.id, token: ticket.token, confirmed: true });
} else {
  library.cancelDelete();
}
```

令牌只保留在当前句柄内，30 秒后过期。再次申请会作废前一张令牌。每次尝试确认均消耗令牌，再次检查文件、版本和使用状态。不要记录令牌，也不要自动代替用户确认。成功删除会永久移除用户目录内的该音频和独占提示文本，没有自动撤销功能。

## 注册、缓存与恢复

- `catalog.js` 对扫描、导入、重命名使用同一名称和 ID 分配规则。沿用用户音色优先、目录首层扫描、监听防抖和 5 秒轮询。管理操作成功后立即同步现有提供方，无需额外注册。
- dsh-pet 0.4.14 在 `src/host/voice/speak.ts:189–208,260–268` 先解析限定 ID，再按 `cache.ts:41–51` 中的音色、语速和文本查缓存。命中会跳过插件。管理操作先创建 `.voxcpm-retired-<ID 的 SHA-256>` 空目录，随后移除旧文件名。扫描和再次导入会跳过退役 ID。例如删除 `demo` 后同名重建可分配 `demo-2`。其他音色缓存继续有效。标记不含音频和转录正文，摘要不能视作匿名化保证。
- 旧缓存由宿主保留并按自身政策淘汰。这里实现逻辑失效，不清空宿主的 WAV，不保证清除已播放或已下载的内容。通过外部文件管理器替换素材、删除退役标记、回退旧版插件或复用管理功能上线前的历史名称，可能再次命中旧缓存。搬迁音色库时保留隐藏标记。
- 音色目录需可信且支持硬链接。排他建立目标，禁止覆盖。修改期间使用 `.voxcpm-import-` 子目录与导入任务互斥。源文件移除失败时，核对身份后恢复原名；多文件操作不具备断电事务保证。进入最终清理阶段后如第二个暂存文件清理失败，前一个可能已永久移除。收到 `RECOVERY_REQUIRED` 时停止重试，保留暂存目录与剩余文件，人工核对后再处理。其他进程恶意并发替换路径不在完全防护范围内。
- `STALE_VOICE`、`NOT_FOUND`、`REFRESH_FAILED` 需要刷新后核对状态；`INVALID_NAME`、`NAME_CONFLICT`、`BUSY` 需换名或等待；`VOICE_IN_USE`、`USAGE_UNKNOWN`、`READ_ONLY`、`SHARED_PROMPT` 禁止直接修改；`UNSAFE_DIRECTORY`、`UNSAFE_FILE`、`IO_ERROR` 需检查存储权限或文件类型；`CONFIRMATION_REQUIRED` 需重新确认；`DISPOSED` 需获取有效实例。错误仅含固定描述和错误码。
