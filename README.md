# 影库管家 CineVault

本地 / 外接硬盘电影库的桌面管家：多级智能扫盘、海报墙、免代理刮削（豆瓣 + IMDb 兜底）、中文字幕自动匹配、音轨-字幕自动对轴、一键全流程与可选的 AI 智能助手。
基于 **Electron 45.8.2**（纯 JavaScript，无任何 C++ 原生模块），支持 **macOS (Apple Silicon)** 与 **Windows x64**。

## v1.4.0 新特性

- **3D 流光墙海报墙**：全新默认海报视图，黑底单列倾斜 3D 展板依次铺展，底部「书脊」信息条展示评分、片名与字幕状态；滚轮 / 拖动带惯性阻尼滑动，焦点展板自动抬升放大，顶栏一键切回经典海报网格；自动遵循系统「减弱动态效果」回退为静态列表，大片库启用虚拟化挂载保持流畅。
- **极简意象化界面与详情页减字重构**：可折叠极简左栏、纯图标顶栏与右下角固定「+」悬浮球（含自动收起的任务进度队列）；影院风模糊背景详情页默认仅保留核心信息行与纯图标操作按钮，剧情简介、技术参数与高级操作分别收入 `ⓘ` 信息浮层与「更多 ▾」菜单。
- **外部播放器菜单化选择**：详情页主播放按钮升级为「▶ + ▾」分裂按钮，点击 `▾` 直接展开已探测播放器列表并切换首选且自动记住；设置页新增本机播放器单选卡片（自动选择 / 系统默认 / 自定义路径），首选播放器缺失时自动回退默认探测顺序并给出提示。
- **应用内更新器系统代理修复**：更新检查与下载改用 Electron `net.fetch` 网络栈，自动遵循 macOS / Windows 系统代理、PAC 与 VPN；流式下载加固超时、取消与异常状态判定，不再把停滞超时误判为用户取消。

## v1.3.0 新特性

- **界面全面去重减负**：移除侧栏/顶栏重复操作按钮与冗余统计条，整合「更多 ▾」菜单、可折叠次级筛选抽屉与详情页高级诊断折叠区，优化弹窗与提示层次。
- **外部播放器可靠唤起与自定义配置**：扩展 macOS / Windows 播放器探测清单，加入启动 300ms 存活检测、候选播放器自动回退与系统默认 `shell.openPath` 兜底；设置页新增「外部视频播放器」配置卡片，可直接手填或浏览选择播放器路径。
- **内置预览字幕彻底开关与防重叠**：支持关闭字幕、外置字幕、内嵌文本字幕（按需抽提为 WebVTT）三态切换且彻底禁用不弹回；支持底部不透明黑底遮罩（常规/加高）与顶部避让显示，避开画面硬字幕。
- **内嵌中文字幕抽样识别与优先匹配**：媒体探测升级至 `SUB_PROBE_VERSION = 3`，自动对 `und`/`chi`/`zh` 等无标签或模糊内嵌文本轨进行正文抽样辨识；检测到目标语言内嵌轨时自动解除错配/非目标外挂字幕遮蔽，并在批处理完成回执中汇总 `🔵 内置已匹配 N 部`。
- **剧集自动分组与选集弹窗**：单季/多季剧集解析兼顾精准防误伤（不误判电影标题中的数字），海报墙自动聚合成剧集合集卡片；点击进入分季选集弹窗，支持直接预览/外播/校准单集，并支持 TMDB TV 重匹配全集元数据同步。

## v1.2.0 新特性

- **错误语言内置/外挂字幕全识别与“无死角覆盖”**：
  - 全轨探测 MKV/MP4 内置字幕（语言、标题、default/forced、文本/位图轨）并自动完成 `subProbeVersion=2` 缓存迁移；同目录外挂字幕结合文件名标签与正文采样判定语种，绝不把只有错误语言内置/外挂字幕的影片误判为“已有字幕”跳过。
  - **播放器零漏字覆盖**：内置 HTML5 预览强制关闭所有非 CineVault 轨道仅显示目标轨道；外部播放器自动注入覆盖参数（`mpv`: `--sid=auto --secondary-sid=no --sub-file=...`、`IINA`: `--sub=... --mpv-secondary-sid=no`、`VLC`: `--sub-file=...`、`PotPlayer`: `/sub=...`）。
  - **`.default` 优先命名与非破坏停用**：存在错误语言默认内置轨时，外挂目标字幕自动采用 `.<lang>.default.<ext>`（如 `.zh.default.srt`）；支持一键将非目标外挂备份停用为 `.disabled.bak`（绝不删除原文件）。
  - **硬字幕不透明黑底遮罩模式**：一键生成 `BorderStyle=3`、`BackColour=&H00000000`、`Outline=16`、带 `\h\h` 边缘填充的 ASS 遮罩字幕，并同步内置预览纯黑遮罩样式，彻底遮盖烧录在画面里的不可关闭硬字幕。
  - **离线繁转简 & 带安全护栏的无损容器重封装**：支持一键提取内置繁体文本轨并离线转简体，或直接将外挂繁体转为简体；支持 `ffmpeg -c copy` 无损移除错误内置轨或封装为唯一默认目标语言轨（只读卷、磁盘余量 `>= 1.15×片长体积+200MB`、杜比视界与 `.ts/.m2ts/.rmvb` 容器均设安全拦截，原片自动备份为 `.orig_video.bak` 并支持一键还原）。
- **多语言国际化（i18n）与三语配置**：
  - 完整支持 **简体中文 / 繁體中文 / English** 全界面实时切换；界面语言（`uiLang`）、刮削元数据语言（`metaLang`）与目标字幕语言（`subtitleLang`）三项独立配置并自动联动刮削与字幕评分排序。
- **开放可插拔海报源与字幕源（含国内 / 海外推荐预设）**：
  - 元数据源：`豆瓣`、`IMDb`、`TVmaze`（20 req/10s 限速）、`OMDb`、`TMDB`；字幕源：`迅雷`、`射手网 ASSRT`、`Subdl`、`OpenSubtitles REST v1`、`SubSource`。
  - 提供「中国大陆直连推荐（cn）」与「海外 / 国际推荐（global）」一键预设，支持独立开关、优先级排序、本机 BYOK API Key（绝不回显明文）、连通性测试与 8~15s 超时及 3 次失败自动熔断降级。
  - 设置页内含 TMDB、OMDb（CC BY-NC 4.0）与 TVmaze（CC BY-SA）数据来源合规署名。
- **冷门外语片兜底：内置文本轨提取 + AI 保留时间轴翻译**：
  - 支持无损提取内置文本字幕轨或开启外语字幕兜底搜索，按 20~30 条分批携带上文译文与影片简介交由 AI 翻译为纯目标语言或双语，严格校验 100% 条数与毫秒级时间轴零漂移（异常自动二分重试），并对 PGS/VobSub 位图轨给出明确替代指引。
- **启动更新内容说明（What's New）弹窗与常驻版本入口**：
  - 首次安装或升级到新版本后自动弹出结构化更新说明（含简体/繁体/英文三语、当前版本亮点卡片与可折叠历史版本）；仅在用户点击 **「知道了，开始使用」** 或显式关闭后写入 `lastSeenWhatsNewVersion`，并支持 **「每次启动都显示更新说明」**、一键检查线上新版本，以及左下角 **`CineVault v1.2.0 — 查看更新内容…`** 与设置页常驻重开入口。

## 功能一览

- **多级智能扫描**（默认开启「智能优先电影目录」）：第 1 级浅层（所选目录自身 + 1～2 层，忽略隐藏目录及 `System Volume Information / $RECYCLE.BIN / Windows / Program Files / Library / Applications / node_modules`）查找名为 `电影` 的目录（也识别 `Movies` / `Movie` / `Films` / `影视`，精确同名优先）。找到后**默认只扫描该电影目录**，并在界面提示条告知「检测到「电影」目录，本次仅扫描该目录（共 N 部）」，可一键切换「全盘扫描」；每个目录可单独配置 `scanMode: 'smart' | 'full'`。第 2 级：浅层未找到才逐层递归扫描整个目录，并自动跳过相机/手机媒体目录（`DCIM`、`Blackmagic cam`、`Camera`、`Screenshots`、`ScreenRecording`、`vivo x80` 等）与流水号文件名（`A123_20250101_C001`、`DSC01234`、`IMG_0001`、`VID_2025…`、`lv_0_…` 等，标记为疑似相机片段，不再向豆瓣发无效请求）。递归识别 `.mp4 .mkv .avi .mov .wmv .flv .ts .m2ts .webm .rmvb`，忽略 `< 50MB` 小文件与 SAMPLE / trailer / extras 目录；支持增量跳过、暂停/继续与 `scan-job.json` 断点续传。
- **一键全流程与两阶段字幕任务（双模式切换）**：主按钮 **「⟳ 一键扫描并匹配海报字幕」** 依次执行 `1/3 扫描目录 → 2/3 刮削海报 → 3/3 配字幕与对轴`，队列浮窗实时展示当前阶段，支持暂停/继续与断点续传（`pipeline-job.json`）；「✦ 补全海报资料」与「◎ 一键校准字幕 / 一键极速配字幕」仍可单独使用。字幕批量任务拆分为 **「阶段 1/2：极速批量配字幕（仅检索与下载落盘）→ 阶段 2/2：快速音轨对轴或时长比对」** 两阶段，并支持在侧边栏一键按钮旁与设置页双向同步切换两种模式（保存在 `config.json` 的 `alignMode`）：
  - **标准模式（`standard`，默认）**：配字幕 + 三段 Fast-Seek 快速音轨对轴，逐片输出 🟢/🟡/🔴 校验与自动校准结果；
  - **极速模式（`subtitle-only`）**：仅自动检索下载字幕并做轻量时长比对，跳过音轨提取，匹配通过后标为 🔵 **已配字幕**（海报墙独立筛选标签「🔵 已配字幕」）；日后切回标准模式并再次运行校准或一键全流程时，会自动把 🔵 影片补跑音轨对轴升级为 🟢/🟡。
- **文件名清洗**：剥离无括号的站点前缀（`阳光电影`、`66影视`、`电影天堂`、`最新电影`、`www.xxx.com/.cn/.co/.net` 等）与连写的画质+字幕标签（`BD中字`、`HD中字`、`日语中字`、`国语中字` 等）；方括号内含片名（如 `[爱在日落黄昏时]`）会提取为高优先检索词并保留外部英文名，双词一并进入检索队列；`isNonMovieMediaName()` 识别非影片媒体文件。
- **免代理元数据刮削（豆瓣加固 + IMDb 兜底）**：中文优先走 `movie.douban.com/j/subject_suggest`（串行节流 2200~3200ms 带抖动），为空或软限流自动降级 rexxar 搜索（随机 11 位 `bid` Cookie）；遇到 HTTP 403 `need_login (code 103)` / 429 时指数退避（首次 15s、二次 35s，换新 `bid` 重试 1 次），仍被风控则记录 `doubanBlockedUntil` 通知界面并用 IMDb 兜底。**IMDb 免代理直连** `v3.sg.media-imdb.com/suggestion/x/<query>.json`：豆瓣被挡或未命中且片名含英文时自动兜底，主进程下载 `m.media-amazon.com` 海报到本地缓存，来源标注「IMDb 兜底（豆瓣限流时可用补全更新中文资料）」，重新匹配与详情页均支持。可选 TMDB API Key 作为第二来源。低分候选不会自动接受，转入「待人工确认」。
- **重新匹配**：详情页可输入任意中英文关键词实时检索豆瓣（+ 可选 TMDB），一键替换元数据与海报。
- **中文字幕匹配（迅雷 CID + 分片字幕降权）**：按迅雷规则计算本地视频 CID，调用 `api-shoulei-ssl.xunlei.com/oracle/subtitle` 多词串行检索；按「CID 精确匹配 > 简体/双语 > 时长吻合 > 格式」排序并保存候选；当本地视频真实时长 `> 60 分钟` 且文件名不含 `CD1/CD2/Part1` 等分盘标识时，对名称含 `CD1/CD2` 的非 CID 精确命中分盘字幕自动扣 60 分降权，优先选用完整版字幕。详情页可查看候选并「换下一条并自动校准」。下载后自动识别 GBK / GB18030 / Big5 / UTF-16 / UTF-8 并转为 UTF-8；同目录已有同名旧字幕先备份 `.bak` 再写入；磁盘不可写时回退到应用数据目录 `subtitles/<id>/`。可另行配置 ASSRT Token，并提供 SubHD 外链搜索入口。
- **音轨-字幕自动对轴（长片三段 Fast-Seek 抽样）**：ffmpeg 提取 8000Hz 单声道 s16le 音轨并按 50ms 计算 20Hz RMS 语音包络；短片（`< 600s`）采用全片提取，长片（`≥ 600s`）启用 **三段 Fast-Seek 快速抽样**（`-ss` 置于 `-i` 之前秒级定位，仅抽取全片约 10% / 48% / 82% 三段、每段 210–240 秒），在 ±240s 搜索余量下进行纯 JS FFT 互相关，联合测试帧率比（`1.0`、`25/23.976`、`23.976/25`、`24/23.976` 等）与三段局部偏移一致性；若遇到无索引的特殊容器导致秒跳取不到音频，自动降级回全片提取并记录日志。对轴状态如下：
  - 🟢 **已对齐**：`|offset| ≤ 0.35s`、无漂移且分数达标，不改动字幕文件；
  - 🟡 **已校准**：高相关但存在整体偏移或帧率漂移 → 自动重写 `.srt` / `.ass` 时间戳（首次改写前保留 `.orig.bak`），并注明偏移量 / 帧率比；
  - 🔵 **已配字幕**：极速模式下已完成自动配字幕与快速时长比对，尚未做音轨对轴（切回标准模式可随时补跑）；
  - 🔴 **疑似不匹配**：低相关、分段撕裂或时长差过大 → 不改动文件，建议换源；
  - ⚪ **缺字幕**：无可用外挂字幕，自动检索无结果时提示到 SubHD 手动查找。
  详情页支持手动 `±0.1s / ±0.5s` 微调、「重新检查对齐」（同样按片长走三段 Fast-Seek）与一键还原原始字幕；海报墙支持按当前模式执行「一键校准字幕 / 一键极速配字幕」批量任务。
- **一键清空片库（绝不删硬盘文件）**：侧栏「🗑 一键清空片库」按钮，二次确认弹窗写明「仅清空软件内的影片索引与缓存海报，绝不会删除你硬盘里的任何电影或字幕文件」，可勾选「同时移除已添加的扫描目录」（默认不勾选）。确认后安全中止运行中/暂停的队列并清理断点任务文件（世代计数防在途任务回写 `library.json` 与 `covers/`），清空影片索引与缓存海报；**不触碰硬盘上任何原始视频、本地字幕或 `.bak` 文件**；默认保留扫描目录与已保存的密钥。
- **应用内更新推送与一键直连更新（`v1.1.0` 新增，零额外依赖）**：
  - **自动推送提醒**：启动约 4 秒后静默直连 GitHub Releases API（`Mollys819/CineVault/releases/latest`）进行 SemVer 版本比对；检测到新版时在侧边栏「设置与数据源」展示 `⬆ vX.Y.Z` 徽标并弹出轻量提示（离线或超时静默忽略，不打扰使用），可在设置页关闭自动检查；
  - **应用内下载与 SHA-256 校验**：设置页「软件更新」卡片展示新版本号、更新日志与下载进度，支持可选 GitHub 加速镜像前缀（`updateMirror`，仅接受 `http://`/`https://`）和取消下载；流式下载到 `<dataDir>/updates/<version>/` 的 `.part` 临时文件并自动比对 `SHA256SUMS.txt`（或 `asset.digest`），校验通过后原子改名，校验失败自动删包并报错；
  - **一键重启原子替换**：点击「立即重启并完成更新」后，macOS 自动以 `ditto -x -k` 解压并通过 `codesign --verify --deep --strict` 校验签名，由独立脚本等待旧进程退出后备份原 `.app`、原子替换、清理隔离属性（`xattr -cr`）并 `open -n` 重启（失败自动回滚；若从只读 `.dmg` 卷或 AppTranslocation 启动会提示先拖入「应用程序」）；Windows 区分便携版（校验 PE 文件头替换 `.exe`）与解压版（`Expand-Archive` 替换程序文件，保留 `CineVaultData/` 与 `%APPDATA%` 全部影库数据），失败自动回滚。
- **AI 智能助手（可选，双模式：本地小模型 / 云端 API）**：侧栏「🤖 AI 智能助手」独立面板，关闭时不影响任何经典流程。
  - **开与不开对比**：暂不开启（经典模式）照常多级扫盘、豆瓣/IMDb 刮削、迅雷配字幕与音轨对轴，零额外下载与内存占用；开启后多出 4 项能力：① 怪异/拼音/无规则文件名语义猜片名；② 英文简介自动译中文；③ 海报墙自然语言「✦ AI 语义找片」；④ 详情页「AI 字幕抽检」（机翻/错片/时间轴抽检）。
  - **配置分级评估**（不扫描硬盘）：手动选择档位（8GB 及以下轻薄本 / 16GB 主流电脑或 M 系 Mac / 32GB+ 高配主机），或点「一键检测本机配置」（主进程仅读取 `os.totalmem()`、`os.cpus()`、`process.arch/platform` 与是否已安装本机 Ollama）。<16GB 直接主推云端 API 并提示本地模型会卡顿发热；≥16GB 推荐本地小模型（1.5B 或 3B），随时可改用云端 API 或关闭。
  - **本地小模型**：模型商店内置 `Qwen2.5-1.5B-Instruct Q4_K_M`（约 1.04 GiB，推荐 8–16GB）与 `Qwen2.5-3B-Instruct Q4_K_M`（约 1.96 GiB，推荐 ≥16GB），从 ModelScope 国内免代理直连下载到 `data/ai/models/`，`.part` 临时文件支持断点续传、实时进度/速度显示、暂停与取消。推理运行时二选一：① 本机已运行 Ollama（`http://127.0.0.1:11434`）可直接拉取/使用；② 一键从 `ggml-org/llama.cpp` 官方 release 下载预编译包（macOS arm64 `llama-<tag>-bin-macos-arm64.tar.gz`、Windows x64 `llama-<tag>-bin-win-cpu-x64.zip`）到 `data/ai/runtime/`，支持自定义镜像前缀。按需拉起 `llama-server` 随机空闲端口 + `-c 4096`，闲置 3 分钟自动休眠释放内存，退出应用时清理子进程。**零原生 npm 模块**。
  - **云端 API（OpenAI 兼容协议）**：预设阿里云百炼 DashScope（`qwen-plus` / `qwen-turbo`）、DeepSeek（`deepseek-chat`）与自定义 Base URL + 模型名。API Key 只写入本地 `config.json`，界面输入框为密码类型、保存后清空且永不回显明文；支持「测试连通」。
- **深色影院风界面**：海报墙、类型/年份/字幕状态筛选、中英文实时搜索、侧边栏队列进度浮窗、设置页（含目录扫描模式、清空片库、AI 入口）、详情页、重新匹配弹窗、外部播放器一键播放（macOS 优先 IINA → VLC → mpv → 系统默认；Windows 优先 PotPlayer → VLC → mpv → 系统默认）与内置 HTML5 预览（MP4/H.264 + WebVTT）。

## 目录结构

```
electron/            主进程 main.js 与 preload.js（contextBridge，白名单 IPC）
renderer/            index.html / styles.css / app.js（纯前端渲染，无框架）
src/core/            纯 JS 核心：filename-parser, douban, imdb, tmdb, thunder-subtitle, assrt-client,
                     subtitle-hash, subtitle-codec, fft, audio-align, media, http-client,
                     ai-service, ai-runtime, library-service（任务队列、原子 JSON 存储）, util
resources/bin/       按平台放置的 ffmpeg 二进制（mac-arm64/ffmpeg、win-x64/ffmpeg.exe）
resources/licenses/  FFmpeg 许可与说明
build/               icon.icns / icon.ico / icon.png（由 scripts/gen-icons.js 绘制生成）
scripts/gen-icons.js 纯 Node 自绘应用图标
tests/               自动化测试（见下）与输出 tests/output/
```

## 数据存储

所有数据均以「写临时文件 + rename」方式原子写入 JSON，不依赖数据库或原生模块：

- 默认数据目录：macOS `~/Library/Application Support/CineVault/data`，Windows `%APPDATA%\CineVault\data`；
- 环境变量 `CINEVAULT_DATA_DIR` 可指定任意数据目录；Windows 便携版运行时自动使用 `<exe 所在目录>\CineVaultData`；
- 目录内包含 `library.json`（影片库）、`config.json`（扫描目录与 `scanMode`、字幕处理模式 `alignMode: 'standard' | 'subtitle-only'`、自动更新开关 `autoCheckUpdates` 与加速镜像 `updateMirror`、可选 TMDB Key / ASSRT Token、AI 模式与云端 API Key）、`scan-job.json` / `scrape-job.json` / `align-job.json` / `pipeline-job.json`（运行中任务断点）、`covers/`（海报缓存）、`cache/`（豆瓣/IMDb 详情缓存）、`subtitles/`（只读磁盘时的字幕回退目录）、`updates/`（应用内更新下载与暂存目录）、`ai/models/`（GGUF 模型）、`ai/runtime/`（llama.cpp 运行时）。
- 密钥（TMDB Key、ASSRT Token、云端 AI API Key）只写入本地 `config.json`，界面与接口仅回显「是否已配置」；「一键清空片库」不会删除密钥与扫描目录（除非勾选移除目录）。

## 开发运行

```bash
npm install          # 需清代理并使用镜像（见下）
npm start            # 开发模式启动 Electron
npm run icons        # 重新生成 build/icon.icns、icon.ico、icon.png
```

本机环境若存在代理变量，安装/构建应清除并使用国内镜像：

```bash
env -u http_proxy -u https_proxy -u HTTP_PROXY -u HTTPS_PROXY -u all_proxy -u ALL_PROXY \
  npm_config_registry=https://registry.npmmirror.com \
  ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/ \
  ELECTRON_BUILDER_BINARIES_MIRROR=https://npmmirror.com/mirrors/electron-builder-binaries/ \
  npm install
```

## 自动化测试

```bash
node tests/run-all.js          # 离线 8 个套件：filename / subtitle-codec / cid / audio-align / ai / service / updater / v12-features
node tests/run-all.js --live   # 追加 live-network（真实 IMDb / 豆瓣 / 迅雷 / 海报 / 字幕下载，必须清代理）
node tests/smoke-packaged.js   # 打包后 macOS 冒烟（先构建 dist/mac-arm64/CineVault.app；真实启动应用并驱动 UI 全流程含应用内更新）
```

- `tests/updater.test.js`：SemVer 解析与比较、GitHub 镜像前缀校验与安全拼接、跨平台产物筛选（macOS arm64/x64 zip、Windows portable.exe/zip）、本地模拟 Release Server 检查更新/流式下载/SHA-256 校验与损坏删包/取消下载、安装前置保护（源码开发模式、`/Volumes/`、`/AppTranslocation/`）、macOS `codesign` 校验与替换脚本、Windows Portable/Zip 替换脚本、`gen-checksums.js` 与配置持久化。
- `tests/ai.test.js`（别名 `tests/test-ai.js`）：AI 配置分级推荐、模型商店预设与 ModelScope URL、下载器 `.part` 断点续传/暂停/取消（本地 HTTP 模拟）、llama.cpp 运行时探测与镜像 URL、Ollama 检测、OpenAI 兼容协议、云端 Key 不回显、4 项能力（文件名猜名/翻译/语义找片/字幕抽检）的请求与解析（`--live` 下含真实网络检查）。
- `audio-align`：覆盖短片全片对轴与 1200s 合成长片三段 Fast-Seek 抽样对轴（准确 🟢、整体滞后 +4.5s 🟡、25→23.976fps 帧率漂移 🟡、假字幕 🔴、分段撕裂 🔴、无索引容器降级全片及提取耗时对比）。
- `filename` 覆盖真实异常文件名清洗（站点前缀、连写 `BD中字`、括号内片名）与相机流水号识别；`service` 覆盖多级扫描（检测「电影」目录仅扫该目录、浅层未找到回退全盘并跳过 DCIM/相机片段）、豆瓣 403/429 指数退避与 `doubanBlockedUntil`、IMDb 兜底、两阶段配字幕/对轴解耦、标准模式 vs 极速模式（🔵 已配字幕及切回标准自动升级）、CD1/CD2 分片字幕降权、1200s 长片 Fast-Seek 路由、三阶段一键流水线（含暂停/续传/断点文件）、`clearLibrary` 清空后片库归零、取消中队列不回写、磁盘原始视频与字幕字节不变、清空后海报不回写等。
- `live-network` 在无代理环境下实测：IMDb suggestion（`Babylon 2022` → tt10640346、`Scent of a Woman 1992` → tt0105323）与海报下载、豆瓣 `subject_suggest` / rexxar 检索与详情、迅雷字幕中文检索（`爱在黎明破晓前`、`花束般的恋爱`）。
- `smoke-packaged.js` 真实启动打包后的应用并通过远程调试协议点击/输入：空态 → 设置页加目录与字幕模式校验 → 多级扫描（提示条 + 电影目录命中 + DCIM 不入选）→ 真实豆瓣刮削 + 自动对轴 → 详情 🟢/🟡 → 内置预览 → 重新匹配 → 手动微调与还原 → 筛选搜索 → 批量对轴 → **AI 助手**（开/不开对比卡、档位评估与本机配置检测、本地/云端切换、Key 保存不回显且页面无泄漏、本地 mock OpenAI 兼容服务连通测试、语义找片、字幕抽检、本地模型商店与运行时入口）→ 设置页校验 → **一键清空片库**（二次确认文案、取消中队列、片库归零、磁盘原始视频与字幕逐文件逐字节比对完全一致）→ **模式切换与关闭 AI 后的一键全流程**（侧栏/设置页双向切换 `subtitle-only` 极速模式 → 🔵 已配字幕筛选验证 → 切回 `standard` 标准模式自动升级为 🟢/🟡 → 三阶段暂停/继续与断点文件清理）；结果写入 `tests/output/ui-smoke.json` 与 `ui-smoke-*.png` 截图。
- 每个套件把结果写入 `tests/output/<name>.json` 与 `<name>.log`，汇总写入 `tests/output/run-all.json`。

## 打包

从源码克隆后首次打包前，先执行 `npm run prepare:ffmpeg` 将当前平台的 FFmpeg 二进制从 `ffmpeg-static` 复制到 `resources/bin/<platform>/`（Git 仓库不提交大体积二进制文件）：

```bash
npm run prepare:ffmpeg    # 从 ffmpeg-static 复制当前平台二进制到 resources/bin/<platform>/

env -u http_proxy -u https_proxy -u HTTP_PROXY -u HTTPS_PROXY -u all_proxy -u ALL_PROXY \
  -u ELECTRON_RUN_AS_NODE \
  CSC_IDENTITY_AUTO_DISCOVERY=false \
  ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/ \
  ELECTRON_BUILDER_BINARIES_MIRROR=https://npmmirror.com/mirrors/electron-builder-binaries/ \
  npm run dist:mac        # dist/CineVault-1.4.0-mac-arm64.dmg（及 .zip）
npm run dist:win          # dist/CineVault-1.4.0-win-x64.zip 与 CineVault-1.4.0-win-x64-portable.exe
npm run checksums         # 扫描 dist/ 当前版本正式产物并生成 dist/SHA256SUMS.txt（发布 Release 时一并上传）
```

- macOS 包已在打包阶段通过 `scripts/after-pack-mac.js` 附带完整本地临时签名（ad-hoc signature，且经 `codesign --verify --deep --strict` 校验，不会误报「App 已被修改或者已损坏」）；因未做 Apple 开发者公证，首次从网络下载打开如遇「无法验证」提示，可在 **系统设置 → 隐私与安全性 → 仍要打开** 放行（或运行 `xattr -cr /Applications/CineVault.app`）；
- FFmpeg 二进制位于安装包 `resources/bin/<platform>/`（asar 之外），运行时按 `process.resourcesPath/bin/...` 定位；开发模式回退到 `resources/bin/`、`ffmpeg-static` 或系统 PATH；
- 许可文本位于 `resources/licenses/`，详见 `THIRD_PARTY_NOTICES.md`。

## 已知限制

- 内置 HTML5 预览仅覆盖 MP4/H.264（+ WebVTT 字幕）；MKV/AVI/RMVB 等请用外部播放器；
- 豆瓣对部分出口 IP 存在 403/429 风控，应用已内置指数退避、随机 `bid` 与 IMDb 免代理兜底；IMDb 结果简介为英文时可在开启 AI 后「翻译为中文」，或稍后用豆瓣重新匹配；
- TMDB、ASSRT 与云端 AI API Key 均为可选功能，需自备，未配置时不会发起请求；
- 本地 AI 模型（Qwen2.5 1.5B/3B GGUF，约 1.04/1.96 GiB）与 llama.cpp 运行时需在首次使用时在线下载（ModelScope / GitHub，可配镜像前缀）；下载与推理依赖网络与磁盘空间，8GB 内存机器建议直接使用云端 API；
- macOS 打包产物已附带完整本地临时签名（不会误报“已损坏”），未做 Apple 开发者公证，首次从网络下载打开如遇「无法验证」提示可在 **系统设置 → 隐私与安全性 → 仍要打开** 放行（或运行 `xattr -cr /Applications/CineVault.app`）；Windows 产物未签名且在 macOS 上交叉构建，仅做了结构与二进制校验，未在真实 Windows 机器上启动验证。
