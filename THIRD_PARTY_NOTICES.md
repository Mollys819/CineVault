# 第三方组件与许可说明 / Third-Party Notices

影库管家 CineVault 自身代码以 MIT 许可发布（见 `LICENSE`）。应用内打包或依赖的第三方组件如下：

| 组件 | 用途 | 许可 | 说明 |
| --- | --- | --- | --- |
| Electron 45.8.2 | 桌面运行时（Chromium + Node.js） | MIT | 运行时本身及其 Chromium/Node 的许可文本随应用包内 `LICENSES.chromium.html` 一起分发 |
| FFmpeg（ffmpeg-static 5.3.0 提供的静态构建） | 读取视频时长/编码信息、提取音轨包络 | GPL v3（静态构建启用了 GPL 组件） | 可执行文件位于安装包 `resources/bin/mac-arm64/ffmpeg` 与 `resources/bin/win-x64/ffmpeg.exe`，不在 asar 内；许可与说明见 `resources/licenses/`（`ffmpeg-static-LICENSE`、`ffmpeg-mac-arm64.LICENSE`、`ffmpeg-win-x64.LICENSE`、`ffmpeg-README.md`），并随打包产物复制到 `resources/licenses/` |
| electron-builder 26.18.0 | 仅开发期打包工具 | MIT | 不随应用分发 |
| ffmpeg-static 5.3.0 | 仅开发期下载/定位 FFmpeg 二进制 | MIT（安装脚本），二进制为 GPL v3 | 不随应用以 npm 依赖形式分发 |

在线数据来源（应用仅发起只读 HTTP 请求，不附带任何账号凭据）：
豆瓣电影公开页面接口（subject_suggest / rexxar API）、迅雷字幕检索接口（api-shoulei-ssl.xunlei.com）、可选 TMDB API、可选 ASSRT API、SubHD 搜索页（仅以外部链接方式在浏览器打开）。
