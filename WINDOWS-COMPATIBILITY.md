# Windows 10 / 11 x64 兼容性与实机验收

**v1.3.0 尚未完成 Windows 验收。** 首要目标为 Windows 11 x64 的 CPU 和 NVIDIA CUDA。Windows 10 x64 仅做静态检查，尚未确认各项依赖及桌面宿主的版本组合。需要 Windows 10 时应单独执行以下验收并记录 OS 构建号。没有 ARM64 或 32 位 Windows 的实测结论。

## 四层兼容性

| 层次 | 已有依据 | 还需要验证 |
| --- | --- | --- |
| Node.js 插件 | Windows 路径、环境变量、无 shell 启动、队列和进程回收已实现。macOS 上跑过路径单测 | Windows Runner 上的 NTFS、目录连接、管道和进程树退出 |
| Python Worker | 沿用 JSON 行协议，增加 UTF-8 和 CRLF 处理、设备选择与离线校验。模拟模型在 macOS 子进程运行 | Windows 上 Python 原生运行，以及独立的真实 CPU、CUDA 实验 |
| DeepSeek Harness | [官方下载页](https://www.deepseek.com/harness/)提供 64 位 Windows 桌面端，[桌面说明](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.2/apps/desktop/README.zh.md#L204-L205)列出 Windows 构建 | 实机确认所用版本允许加载本插件并继承解释器、音色与缓存配置 |
| dsh-pet 集成 | [安装说明](https://github.com/PC2005-cloud/dsh-pet/blob/v0.4.14/INSTALL.md#L21-L42)介绍 desktop 配置，[独立包说明](https://github.com/PC2005-cloud/dsh-pet/blob/v0.4.14/INSTALL.md#L64-L77)另列独立运行方式 | 独立包有自己的运行环境。需在 DSH 中确认同一配置里的 petApi7340、音色注册、自动播报与实际扬声器输出 |

本版本保留正式插件的 `engines.dsh = ^0.4.0-rc.1`。[dsh-pet 0.4.14 的兼容声明](https://github.com/PC2005-cloud/dsh-pet/blob/v0.4.14/dsh-pet/package.json#L118-L124)列出 0.2.2 的若干预发布版，未列出上述基线。两者在 Windows 上能否一起加载仍需确认。若版本检查阻止安装，记录准确版本和错误，保留原配置，暂停桌面验收。独立 Worker 的检查可以继续。

## 安装前检查与隔离配置

1. 在独立测试账户中将经校验的插件源码解压到受信任的本地目录。确认 `index.js`、`worker.py`、`package.json` 与 `cordis.patch.yml` 位于同一插件根目录。请使用 GitHub 发布附件，在线同名包无法证明是本轮代码。
2. 先在源码根目录用 x64 Node.js 22 或 24 和带 venv 的 x64 CPython 3.12 执行 `npm test`。可将 `TEST_PYTHON` 指向普通的基础解释器。此阶段仅需模拟模型，不要求 CUDA 或 DSH。下方真实设备检查另需已安装依赖和本地模型。
3. B 和 C 可独立检查 Worker。到 D 再用所选 DSH 版本提供的本地插件加载方式，将插件目录与兼容版本的 dsh-pet 加到**同一个隔离配置**，核对加载位置、版本及提供方数量。不能确认隔离、版本或本地加载方式时，暂停桌面步骤，不覆盖正式配置。

在隔离的 PowerShell 会话内配置。下例路径是占位示例，指向本机**已有**解释器、完整模型和获授权的音色目录。配置只对从当前会话启动的进程生效。不要把个人路径、音频或模型写入仓库。

```powershell
$env:VOXCPM_PYTHON = Join-Path $HOME 'voxcpm-env\Scripts\python.exe'
$env:VOXCPM_MODEL = 'D:\Local Models\VoxCPM2'
$env:VOXCPM_VOICES_DIR = 'D:\Voice Test\voices'
$env:VOXCPM_DEVICE = 'cpu'
$env:VOXCPM_PRELOAD = '1'
$env:NUMBA_CACHE_DIR = Join-Path $env:LOCALAPPDATA 'VoxCPM-RC-Test\numba'
$env:HF_HUB_OFFLINE = '1'
$env:TRANSFORMERS_OFFLINE = '1'
$env:PYTHONUTF8 = '1'
& $env:VOXCPM_PYTHON -c "import sys, struct, torch, voxcpm, soundfile; print(sys.version, struct.calcsize('P') * 8, torch.__version__, torch.version.cuda)"
```

- 解释器依次查找 `VOXCPM_PYTHON`、主目录的 `voxcpm-env\Scripts\python.exe`、`VIRTUAL_ENV\Scripts\python.exe`、`CONDA_PREFIX\python.exe`、PATH 中的 `python.exe`。显式值只填一个可执行文件，不能拼接参数。遇到应用商店别名或多个环境时用绝对路径。参考 [Python venv](https://docs.python.org/3.12/library/venv.html)。
- 盘符路径、UNC、开头的 `~` 或 `%USERPROFILE%`、空格和中文已覆盖路径模拟。Windows 中文账户、网络权限、长路径和共享盘监听仍需实机验证。相对文件路径按插件配置时的宿主工作目录解析，Worker 的工作目录为每次启动新建的私有临时目录，脚本从安装目录定位。优先用本地绝对路径，避免仅有盘符而没有根目录的写法。
- 未设 `VOXCPM_VOICES_DIR` 时使用 `DSH_HOME\dsh-pet-voxcpm\voices`，缺省根目录为 `%USERPROFILE%\.dsh`。音色 ID 中的空白替换为连字符，冲突追加编号。使用 Windows 合法且唯一的短文件名，避免保留名、大小写重名、末尾空格或点。音色目录请使用真实目录，避免链接和重解析点。同名 UTF-8 的 `.prompt.txt` 最多 1 MiB，只可使用普通文件。
- 已有 Hub 快照也可设置 `VOXCPM_MODEL=openbmb/VoxCPM2` 并指定原先的 `HF_HOME` 或 `HF_HUB_CACHE`。运行时强制离线并传入 `local_files_only=True`。缓存缺失报告加载错误。临时编译缓存可用 `NUMBA_CACHE_DIR` 指向独立可写目录。宿主语音缓存另由 dsh-pet 管理。
- `auto` 依次探测 CUDA、MPS、CPU。CUDA 不可用或探测抛出运行时、系统错误时继续选择。明确选择 `cpu` 跳过 CUDA 探测。明确选择 `cuda` 或 `cuda:N` 时不可用就报告错误。模型加载或推理失败不会自动换设备。macOS 可继续指定 `mps`。

### 动态链接库（DLL）与 NVIDIA 检查

上方命令应显示 64 位并能导入相应模块。`torch.version.cuda` 只表示 PyTorch 构建信息。进行 C 验收时，再用相同解释器执行下方探测，并在真实合成时核对设备活动。

```powershell
& $env:VOXCPM_PYTHON -c "import torch; print(torch.cuda.is_available(), torch.cuda.device_count())"
```

如果导入失败，先核对解释器、依赖与驱动架构。插件会传入 `PATH`、`SYSTEMROOT`、`CONDA_PREFIX`、`CUDA_HOME`、`CUDA_PATH`、`CUDA_VISIBLE_DEVICES` 等明确允许的变量。它不执行 Conda 激活脚本，也不添加 DLL 搜索路径。依赖激活环境时，用已正确激活的测试会话启动隔离宿主。勿向系统目录拷贝来源不明的 DLL。图形界面启动的宿主可能没有继承终端配置，需在实际宿主中再验收。

## 进程、协议与超时

Node 直接传参并隐藏控制台。Worker 在 stdin 接收以换行分隔的 JSON，接受开头的 BOM 和 CRLF。stdout 每帧为 `@@RESULT@@` 加 UTF-8 JSON 和 LF。沿用 `loading`、`ready`、`load-error`、请求 ID 和 WAV Base64，诊断输出走 stderr。插件请求含 LF 上限 1 MiB，响应除 LF 上限 64 MiB。运行日志位于每个 Worker 私有目录中，关闭后清理，宿主可接收脱敏诊断。

队列上限默认 32，入队即开始计时。排队取消仅移除对应项。在途取消或超时先关 stdin，最多等 1 秒。正常卸载拒绝队列中未发送项，默认给在途请求和 EOF 退出共 5 秒。仅在宽限期用尽且子进程仍运行时，Windows 才调用系统 [taskkill](https://learn.microsoft.com/en-us/windows-server/administration/windows-commands/taskkill)，按本次启动的 PID 和进程树终止，以覆盖虚拟环境可能创建的第二个 Python。系统策略阻止该命令时仅能终止直接子进程，需排查残留和管道占用。macOS 和 Linux 保留 SIGTERM 与 SIGKILL 两级兜底。进程退出后若仍有管道未关闭，最多再等 1 秒释放本端句柄。关闭事件后才允许重启。

[dsh-pet 0.4.14 客户端](https://github.com/PC2005-cloud/dsh-pet/blob/v0.4.14/dsh-pet/src/shared/voice.ts#L47-L53)等待合成结果的上限为 30 秒。[语音服务](https://github.com/PC2005-cloud/dsh-pet/blob/v0.4.14/dsh-pet/src/host/voice/speak.ts)最多同时容纳 3 项，排队超过 28 秒可能丢弃。插件的 180 秒默认期限无法延长客户端等待。预加载可以提前加载模型，长文本或慢设备仍可能超时。客户端放弃也不保证传递取消信号。未修改宿主。

## 后续验收顺序

以下 A 至 D 表示 Windows 验收里程碑。它们与跨平台审查中表示证据来源的 A 至 D 含义不同。

1. **A · Windows CI**　在获准提交和推送之后，检查对应提交的两个 Windows x64 任务及 macOS、Linux 回归。确认有原生 venv、进程退出和缓存用例的日志。GitHub 的 [windows-2025](https://docs.github.com/en/actions/reference/runners/github-hosted-runners) 是服务器环境，Windows 10 和 11 客户端仍需分别实测。
2. **B · Windows 11 CPU**　记录系统、Node、Python、PyTorch、VoxCPM 版本和模型快照。在隔离环境使用已备好的本地模型和授权参考音频。用下方命令连续发送两条请求，核对 ready 设备、非空 WAV、采样率和正常退出，分别记录冷启动与复用耗时。检查离线缓存缺失时明确失败，恢复配置后可重试。
3. **C · Windows 11 NVIDIA**　记录显卡、驱动和 PyTorch CUDA 版本。设置 `VOXCPM_DEVICE=cuda:0` 后重复 B，核对 ready 设备及实际 GPU 活动。用无效编号验证显式失败，并在无 CUDA 环境确认 auto 选择 CPU。分别保留成功、失败与耗时记录。
4. **D · 完整播放**　使用独立测试账户或隔离的桌面配置、独立日志和语音缓存。先核实版本、环境继承、插件加载路径与单次注册。等待 ready 后实听首句、连续三句、四个音色、较长文本和重复句。记录每次合成耗时、可听结果、取消及超过 30 秒的表现。检查缓存命中不重复合成，换音色重新生成。卸载并重新启用，确认旧 Worker 和子进程退出、无重复注册、再次播报成功。未实听时保留待验收状态。

### 实机独立 Worker 检查

仅在后续实机验收时使用。以 `cpu` 或 `cuda:0` 为显式设备，在插件源码根目录、已设置上方变量的 PowerShell 中运行。把示例文件名换为已授权的本地 WAV。命令将相同文本发送两次以观察进程复用，输出就绪、两次响应耗时和音频参数。两次请求使用同一模型，未经过桌面语音缓存。此命令直接启动 Python，绕过 Node 的环境白名单、日志过滤和请求计时，请在无凭据会话运行并看护退出，勿上传原始终端输出。

```powershell
@'
import base64, io, json, os, pathlib, subprocess, sys, time, wave
ref = pathlib.Path(os.environ["VOXCPM_VOICES_DIR"]) / "demo.wav"
if not ref.is_file():
    raise RuntimeError("missing local WAV fixture")
device = os.environ["VOXCPM_DEVICE"]
start = time.monotonic()
with subprocess.Popen([sys.executable, "worker.py", "--model", os.environ["VOXCPM_MODEL"],
                       "--device", device], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                      text=True, encoding="utf-8") as proc:
    def receive():
        line = proc.stdout.readline()
        if not line.startswith("@@RESULT@@"):
            raise RuntimeError("missing worker frame")
        result = json.loads(line[10:])
        if result.get("error"):
            raise RuntimeError(result["error"])
        return result
    if receive().get("event") != "loading":
        raise RuntimeError("missing loading event")
    ready = receive()
    if ready.get("event") != "ready" or ready.get("device") != device:
        raise RuntimeError("unexpected device or event")
    print("ready", device, round(time.monotonic() - start, 2), "s")
    for i in (1, 2):
        start = time.monotonic()
        req = dict(id=i, text="Offline speech test.", referenceWavPath=str(ref))
        proc.stdin.write(json.dumps(req) + "\n")
        proc.stdin.flush()
        out = receive()
        if out.get("ok") is not True or out.get("id") != i:
            raise RuntimeError("invalid reply")
        with wave.open(io.BytesIO(base64.b64decode(out["audioBase64"]))) as wav:
            if wav.getnframes() <= 0 or wav.getframerate() != out["sampleRate"]:
                raise RuntimeError("invalid WAV")
            print(i, wav.getframerate(), wav.getnframes(), round(time.monotonic() - start, 2), "s")
    proc.stdin.close()
    if proc.wait(timeout=15) != 0:
        raise RuntimeError("worker exit failed")
'@ | & $env:VOXCPM_PYTHON -
```

[dsh-pet 缓存键](https://github.com/PC2005-cloud/dsh-pet/blob/v0.4.14/dsh-pet/src/host/voice/cache.ts)包含限定音色 ID、语速和文本。替换同名参考音频或模型后可能仍命中旧结果。验收时换新文本或新音色名，保留正式缓存和原始音频。
