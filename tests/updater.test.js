'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { suite } = require('./helpers');
const {
  AppUpdater,
  DEFAULT_UPDATE_URL,
  UPDATER_UA,
  parseSemver,
  compareSemver,
  normalizeUpdateMirror,
  applyDownloadMirror,
  selectPlatformAsset,
  findChecksumAsset,
  parseChecksums,
  parseAssetDigest,
  resolveMacAppBundle,
  checkMacBundleLocation,
  buildMacInstallScript,
  buildWinPortableInstallScript,
  buildWinZipInstallScript,
  computeFileSha256,
  isValidPeExecutable,
} = require('../src/core/updater');
const { LibraryService } = require('../src/core/library-service');

const t = suite('updater');

function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function startServer(handler) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(handler);
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, port: server.address().port, url: `http://127.0.0.1:${server.address().port}` });
    });
  });
}

function closeServer(server) {
  return new Promise((resolve) => server.close(() => resolve()));
}

(async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cv-updater-test-'));

  try {
    // =========================================================================
    t.section('1. SemVer 解析与比较');
    // =========================================================================
    const v1 = parseSemver('v1.1.0');
    t.ok(v1 && v1.major === 1 && v1.minor === 1 && v1.patch === 0 && v1.normalized === '1.1.0', 'parseSemver 解析 v1.1.0');
    const vPre = parseSemver('v1.2.0-beta.2+build42');
    t.ok(vPre && vPre.major === 1 && vPre.minor === 2 && vPre.patch === 0 && vPre.prerelease[0] === 'beta' && vPre.prerelease[1] === 2, 'parseSemver 解析预发布版本与 build 元数据');
    t.eq(parseSemver('not-a-version'), null, 'parseSemver 拒绝非法版本号');
    t.eq(parseSemver(''), null, 'parseSemver 拒绝空字符串');

    t.eq(compareSemver('1.1.0', '1.0.0'), 1, '1.1.0 > 1.0.0');
    t.eq(compareSemver('v1.1.0', '1.1.0'), 0, 'v1.1.0 == 1.1.0');
    t.eq(compareSemver('1.2.0', '1.10.0'), -1, '1.2.0 < 1.10.0（数字段比较非字典序）');
    t.eq(compareSemver('1.1.0', '1.1.0-beta.1'), 1, '正式版 > 预发布版');
    t.eq(compareSemver('1.1.0-beta.1', '1.1.0'), -1, '预发布版 < 正式版');
    t.eq(compareSemver('1.1.0-alpha.2', '1.1.0-alpha.10'), -1, 'alpha.2 < alpha.10');
    t.eq(compareSemver('1.1.0-beta.1', '1.1.0-alpha.9'), 1, 'beta.1 > alpha.9');
    t.eq(compareSemver('2.0.0', '1.99.99'), 1, '主版本号优先比较');

    // =========================================================================
    t.section('2. 镜像前缀校验与安全拼接');
    // =========================================================================
    t.eq(normalizeUpdateMirror(''), '', '空镜像前缀返回空串');
    t.eq(normalizeUpdateMirror('   '), '', '空白镜像前缀返回空串');
    t.eq(normalizeUpdateMirror('https://gh-proxy.com'), 'https://gh-proxy.com/', '无尾斜杠镜像自动补 /');
    t.eq(normalizeUpdateMirror('https://gh-proxy.com/'), 'https://gh-proxy.com/', '已有尾斜杠镜像保持不变');
    t.eq(normalizeUpdateMirror('http://127.0.0.1:8080/mirror'), 'http://127.0.0.1:8080/mirror/', '支持 http 镜像前缀');

    let badMirrorErr = null;
    try { normalizeUpdateMirror('javascript:alert(1)'); } catch (e) { badMirrorErr = e; }
    t.ok(badMirrorErr && /http:\/\/ 或 https:\/\//.test(badMirrorErr.message), '拒绝 javascript: 协议镜像前缀');

    badMirrorErr = null;
    try { normalizeUpdateMirror('file:///etc/passwd'); } catch (e) { badMirrorErr = e; }
    t.ok(badMirrorErr !== null, '拒绝 file:// 协议镜像前缀');

    const ghUrl = 'https://github.com/Mollys819/CineVault/releases/download/v1.2.0/CineVault-1.2.0-mac-arm64.zip';
    t.eq(
      applyDownloadMirror(ghUrl, 'https://gh-proxy.com'),
      `https://gh-proxy.com/${ghUrl}`,
      'GitHub 下载地址正确拼接镜像前缀'
    );
    t.eq(
      applyDownloadMirror(`https://gh-proxy.com/${ghUrl}`, 'https://gh-proxy.com/'),
      `https://gh-proxy.com/${ghUrl}`,
      '已有相同镜像前缀时不重复拼接'
    );
    const localUrl = 'http://127.0.0.1:9999/assets/CineVault-1.2.0-mac-arm64.zip';
    t.eq(
      applyDownloadMirror(localUrl, 'https://gh-proxy.com/'),
      localUrl,
      '非 GitHub 地址（如本地 mock）不强行加 GitHub 镜像前缀'
    );
    t.eq(applyDownloadMirror(ghUrl, ''), ghUrl, '无镜像时保持原始地址');

    // =========================================================================
    t.section('3. 平台产物筛选与校验和解析');
    // =========================================================================
    const mockAssets = [
      { name: 'CineVault-1.2.0-mac-arm64.dmg', browser_download_url: 'https://github.com/Mollys819/CineVault/releases/download/v1.2.0/CineVault-1.2.0-mac-arm64.dmg' },
      { name: 'CineVault-1.2.0-mac-arm64.zip.blockmap', browser_download_url: 'https://github.com/Mollys819/CineVault/releases/download/v1.2.0/CineVault-1.2.0-mac-arm64.zip.blockmap' },
      { name: 'CineVault-1.2.0-mac-arm64.zip', browser_download_url: 'https://github.com/Mollys819/CineVault/releases/download/v1.2.0/CineVault-1.2.0-mac-arm64.zip', size: 1000 },
      { name: 'CineVault-1.2.0-mac-x64.zip', browser_download_url: 'https://github.com/Mollys819/CineVault/releases/download/v1.2.0/CineVault-1.2.0-mac-x64.zip', size: 1000 },
      { name: 'CineVault-1.2.0-win-x64.zip', browser_download_url: 'https://github.com/Mollys819/CineVault/releases/download/v1.2.0/CineVault-1.2.0-win-x64.zip', size: 2000 },
      { name: 'CineVault-1.2.0-win-x64-portable.exe', browser_download_url: 'https://github.com/Mollys819/CineVault/releases/download/v1.2.0/CineVault-1.2.0-win-x64-portable.exe', size: 2500 },
      { name: 'SHA256SUMS.txt', browser_download_url: 'https://github.com/Mollys819/CineVault/releases/download/v1.2.0/SHA256SUMS.txt' },
    ];
    t.eq(selectPlatformAsset(mockAssets, { platform: 'darwin', arch: 'arm64' }).name, 'CineVault-1.2.0-mac-arm64.zip', 'macOS arm64 选中 mac-arm64.zip（忽略 .dmg / .blockmap）');
    t.eq(selectPlatformAsset(mockAssets, { platform: 'darwin', arch: 'x64' }).name, 'CineVault-1.2.0-mac-x64.zip', 'macOS x64 选中 mac-x64.zip');
    t.eq(selectPlatformAsset(mockAssets, { platform: 'win32', arch: 'x64', isPortable: true }).name, 'CineVault-1.2.0-win-x64-portable.exe', 'Windows 便携版选中 portable.exe');
    t.eq(selectPlatformAsset(mockAssets, { platform: 'win32', arch: 'x64', isPortable: false }).name, 'CineVault-1.2.0-win-x64.zip', 'Windows 解压版选中 win-x64.zip');
    t.eq(findChecksumAsset(mockAssets).name, 'SHA256SUMS.txt', '识别 SHA256SUMS.txt 附件');

    const hA = 'a'.repeat(64);
    const hB = 'b'.repeat(64);
    const parsedSums = parseChecksums(`# comment\n${hA}  CineVault-1.2.0-mac-arm64.zip\n${hB.toUpperCase()} *dist/CineVault-1.2.0-win-x64.zip\ninvalid line\n`);
    t.eq(parsedSums['CineVault-1.2.0-mac-arm64.zip'], hA, 'parseChecksums 解析标准两空格格式');
    t.eq(parsedSums['CineVault-1.2.0-win-x64.zip'], hB, 'parseChecksums 解析星号前缀与路径基名并转小写');
    t.eq(parseAssetDigest(`sha256:${hA.toUpperCase()}`), hA, 'parseAssetDigest 解析 GitHub asset.digest');
    t.eq(parseAssetDigest('md5:12345'), '', 'parseAssetDigest 忽略非 sha256 摘要');
    t.ok(DEFAULT_UPDATE_URL.includes('Mollys819/CineVault/releases/latest'), '默认更新地址指向 Mollys819/CineVault/releases/latest');

    // =========================================================================
    t.section('4. 本地模拟 Release Server：检查更新、流式下载、SHA-256 校验与取消');
    // =========================================================================
    const goodPayload = Buffer.concat([Buffer.from('PK\x03\x04'), crypto.randomBytes(96 * 1024)]);
    const goodSha = sha256Hex(goodPayload);
    const badPayload = Buffer.from('corrupted-zip-bytes');

    let serverMode = 'v1.2.0';
    let lastReleaseHeaders = {};
    const slowControllers = [];
    const srv = await startServer((req, res) => {
      if (req.url === '/releases/latest') {
        lastReleaseHeaders = { ...req.headers };
        if (serverMode === 'http500') {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ message: 'Internal Error' }));
          return;
        }
        const tag = serverMode === 'up-to-date' ? 'v1.1.0' : 'v1.2.0';
        const assets = [
          {
            name: `CineVault-${tag.slice(1)}-mac-arm64.zip`,
            size: serverMode === 'bad-sha' ? badPayload.length : goodPayload.length,
            browser_download_url: `${srv.url}/download/${serverMode === 'bad-sha' ? 'bad.zip' : (serverMode === 'slow' ? 'slow.zip' : 'good.zip')}`,
            ...(serverMode === 'digest-only' ? { digest: `sha256:${goodSha}` } : {}),
          },
        ];
        if (serverMode !== 'digest-only') {
          assets.push({
            name: 'SHA256SUMS.txt',
            browser_download_url: `${srv.url}/download/SHA256SUMS.txt`,
          });
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          tag_name: tag,
          name: `CineVault ${tag}`,
          body: '## 本次更新\n- 支持应用内一键更新\n- 自动校验 SHA-256',
          html_url: `https://github.com/Mollys819/CineVault/releases/tag/${tag}`,
          published_at: '2026-12-29T00:00:00Z',
          assets,
        }));
        return;
      }
      if (req.url === '/download/SHA256SUMS.txt') {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end(`${goodSha}  CineVault-1.2.0-mac-arm64.zip\n${goodSha}  CineVault-1.1.0-mac-arm64.zip\n`);
        return;
      }
      if (req.url === '/download/good.zip') {
        res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Length': String(goodPayload.length) });
        // Send in 4 chunks to exercise streaming progress
        const step = Math.ceil(goodPayload.length / 4);
        let offset = 0;
        const sendNext = () => {
          if (offset >= goodPayload.length) { res.end(); return; }
          res.write(goodPayload.subarray(offset, Math.min(offset + step, goodPayload.length)));
          offset += step;
          setTimeout(sendNext, 15);
        };
        sendNext();
        return;
      }
      if (req.url === '/download/bad.zip') {
        res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Length': String(badPayload.length) });
        res.end(badPayload);
        return;
      }
      if (req.url === '/download/slow.zip') {
        res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Length': String(2 * 1024 * 1024) });
        res.write(Buffer.alloc(16 * 1024, 0x41));
        const timer = setInterval(() => {
          if (res.writableEnded || res.destroyed) { clearInterval(timer); return; }
          try { res.write(Buffer.alloc(4096, 0x42)); } catch (_) { clearInterval(timer); }
        }, 120);
        slowControllers.push({ res, timer });
        req.on('close', () => clearInterval(timer));
        return;
      }
      res.writeHead(404);
      res.end('Not found');
    });

    try {
      const dataDir1 = path.join(tmpRoot, 'data-1');
      const events1 = [];
      const updater1 = new AppUpdater({
        currentVersion: '1.1.0',
        dataDir: dataDir1,
        isPackaged: true,
        execPath: '/Applications/CineVault.app/Contents/MacOS/CineVault',
        platform: 'darwin',
        arch: 'arm64',
        updateUrl: `${srv.url}/releases/latest`,
        progressIntervalMs: 10,
        emit: (st) => events1.push({ status: st.status, percent: st.percent, latestVersion: st.latestVersion }),
      });

      const chkNew = await updater1.checkForUpdates({ silent: false });
      t.eq(chkNew.status, 'available', '检测到新版 v1.2.0，状态为 available');
      t.eq(chkNew.updateAvailable, true, 'updateAvailable = true');
      t.eq(chkNew.latestVersion, '1.2.0', 'latestVersion = 1.2.0');
      t.eq(chkNew.assetName, 'CineVault-1.2.0-mac-arm64.zip', '自动匹配 mac-arm64.zip 产物');
      t.eq(chkNew.expectedSha256, goodSha, '从 SHA256SUMS.txt 解析出预期 SHA-256');
      t.ok(chkNew.releaseNotes.includes('应用内一键更新'), '包含 releaseNotes 更新日志');
      t.eq(lastReleaseHeaders['user-agent'], UPDATER_UA, '请求头带 User-Agent: CineVault-Updater');
      t.eq(lastReleaseHeaders.accept, 'application/vnd.github+json', '请求头带 Accept: application/vnd.github+json');

      const dlDone = await updater1.downloadUpdate();
      t.eq(dlDone.status, 'downloaded', '流式下载并校验完成后状态为 downloaded');
      t.eq(dlDone.checksumVerified, true, 'checksumVerified = true');
      t.eq(dlDone.actualSha256, goodSha, 'actualSha256 与预期一致');
      t.eq(dlDone.percent, 100, '下载进度 100%');
      t.ok(dlDone.downloadedPath && fs.existsSync(dlDone.downloadedPath), '落盘文件存在');
      t.ok(!fs.existsSync(`${dlDone.downloadedPath}.part`), '原子改名后无 .part 残留');
      t.ok(events1.some((e) => e.status === 'downloading'), '下载过程中推送了 downloading 进度事件');

      // Re-downloading when verified file already exists reuses it immediately
      const dlReuse = await updater1.downloadUpdate();
      t.eq(dlReuse.status, 'downloaded', '已校验更新包支持秒级复用');
      t.eq(dlReuse.downloadedPath, dlDone.downloadedPath, '复用同一落盘文件路径');

      // Up-to-date check
      serverMode = 'up-to-date';
      const chkSame = await updater1.checkForUpdates({ silent: false });
      t.eq(chkSame.status, 'up-to-date', '远端同版本 v1.1.0 时状态为 up-to-date');
      t.eq(chkSame.updateAvailable, false, '同版本时 updateAvailable = false');

      // Fallback to asset.digest when SHA256SUMS.txt is absent
      serverMode = 'digest-only';
      const updaterDigest = new AppUpdater({
        currentVersion: '1.1.0',
        dataDir: path.join(tmpRoot, 'data-digest'),
        isPackaged: true,
        execPath: '/Applications/CineVault.app/Contents/MacOS/CineVault',
        platform: 'darwin',
        arch: 'arm64',
        updateUrl: `${srv.url}/releases/latest`,
      });
      const chkDigest = await updaterDigest.checkForUpdates({ silent: false });
      t.eq(chkDigest.expectedSha256, goodSha, '无 SHA256SUMS.txt 时回退读取 asset.digest');

      // Silent vs manual error handling
      serverMode = 'http500';
      const silentEvents = [];
      const updaterErr = new AppUpdater({
        currentVersion: '1.1.0',
        dataDir: path.join(tmpRoot, 'data-err'),
        isPackaged: true,
        execPath: '/Applications/CineVault.app/Contents/MacOS/CineVault',
        platform: 'darwin',
        arch: 'arm64',
        updateUrl: `${srv.url}/releases/latest`,
        emit: (st) => silentEvents.push(st.status),
      });
      const silentRes = await updaterErr.checkForUpdates({ silent: true });
      t.ok(silentRes.status !== 'error' && !silentEvents.includes('error'), '静默检查遇到 HTTP 500 不弹错误态');
      let manualErr = null;
      try { await updaterErr.checkForUpdates({ silent: false }); } catch (e) { manualErr = e; }
      const manualState = updaterErr.getState();
      t.ok(manualErr && /500/.test(manualErr.message), '手动检查遇到 HTTP 500 抛出含 500 的错误');
      t.eq(manualState.status, 'error', '手动检查失败后状态置为 error');
      t.ok(String(manualState.error || '').includes('500'), '错误状态信息包含 HTTP 500');

      // SHA-256 mismatch -> deletes file and throws
      serverMode = 'bad-sha';
      const dataBad = path.join(tmpRoot, 'data-bad');
      const updaterBad = new AppUpdater({
        currentVersion: '1.1.0',
        dataDir: dataBad,
        isPackaged: true,
        execPath: '/Applications/CineVault.app/Contents/MacOS/CineVault',
        platform: 'darwin',
        arch: 'arm64',
        updateUrl: `${srv.url}/releases/latest`,
      });
      await updaterBad.checkForUpdates({ silent: false });
      let shaErr = null;
      try { await updaterBad.downloadUpdate(); } catch (e) { shaErr = e; }
      t.ok(shaErr && /SHA-256 校验失败/.test(shaErr.message), 'SHA-256 不匹配时抛出校验失败错误');
      t.eq(updaterBad.getState().status, 'error', 'SHA-256 失败后状态置为 error');
      const badDir = path.join(dataBad, 'updates', '1.2.0');
      const leftover = fs.existsSync(badDir) ? fs.readdirSync(badDir) : [];
      t.eq(leftover.length, 0, 'SHA-256 校验失败后自动删除损坏文件及 .part，无残留');

      // Cancel in-flight download
      serverMode = 'slow';
      const dataCancel = path.join(tmpRoot, 'data-cancel');
      const updaterCancel = new AppUpdater({
        currentVersion: '1.1.0',
        dataDir: dataCancel,
        isPackaged: true,
        execPath: '/Applications/CineVault.app/Contents/MacOS/CineVault',
        platform: 'darwin',
        arch: 'arm64',
        updateUrl: `${srv.url}/releases/latest`,
        progressIntervalMs: 10,
      });
      await updaterCancel.checkForUpdates({ silent: false });
      const dlPromise = updaterCancel.downloadUpdate();
      await new Promise((r) => setTimeout(r, 80));
      const cancelState = await updaterCancel.cancelDownload();
      await dlPromise.catch(() => {});
      t.eq(cancelState.status, 'available', '取消下载后状态恢复为 available');
      const cancelDir = path.join(dataCancel, 'updates', '1.2.0');
      const cancelLeftover = fs.existsSync(cancelDir) ? fs.readdirSync(cancelDir) : [];
      t.eq(cancelLeftover.length, 0, '取消下载后清理 .part 临时文件');
    } finally {
      for (const c of slowControllers) {
        clearInterval(c.timer);
        try { c.res.destroy(); } catch (_) { /* ignore */ }
      }
      await closeServer(srv.server);
    }

    // =========================================================================
    t.section('5. 安装前置保护（开发模式 / DMG / AppTranslocation）与平台替换脚本');
    // =========================================================================
    const fakeZip = path.join(tmpRoot, 'fake-update.zip');
    fs.writeFileSync(fakeZip, Buffer.from('PK\x03\x04dummy'));

    // Dev mode rejection
    const devUpdater = new AppUpdater({
      currentVersion: '1.1.0',
      dataDir: path.join(tmpRoot, 'data-dev'),
      isPackaged: false,
      execPath: process.execPath,
      platform: 'darwin',
      arch: 'arm64',
    });
    devUpdater.state.downloadedPath = fakeZip;
    let devErr = null;
    try { await devUpdater.quitAndInstall(); } catch (e) { devErr = e; }
    t.ok(devErr && devErr.message.includes('源码开发模式') && devErr.message.includes('git pull'), '开发模式拒绝覆盖安装并提示 git pull');
    t.eq(devUpdater.getState().canAutoInstall, false, '开发模式 canAutoInstall = false');

    // macOS /Volumes/ and /AppTranslocation/ rejection
    t.eq(resolveMacAppBundle('/Applications/CineVault.app/Contents/MacOS/CineVault'), '/Applications/CineVault.app', 'resolveMacAppBundle 解析标准 .app 路径');
    t.ok(/拖入「应用程序」/.test(checkMacBundleLocation('/Volumes/CineVault 1.1.0/CineVault.app') || ''), '拦截 /Volumes/ DMG 只读卷运行');
    t.ok(/拖入「应用程序」/.test(checkMacBundleLocation('/private/var/folders/xx/T/AppTranslocation/ABC/d/CineVault.app') || ''), '拦截 AppTranslocation 只读沙盒运行');
    t.eq(checkMacBundleLocation('/Applications/CineVault.app'), null, '放行 /Applications/CineVault.app');

    const dmgUpdater = new AppUpdater({
      currentVersion: '1.1.0',
      dataDir: path.join(tmpRoot, 'data-dmg'),
      isPackaged: true,
      execPath: '/Volumes/CineVault/CineVault.app/Contents/MacOS/CineVault',
      platform: 'darwin',
      arch: 'arm64',
    });
    dmgUpdater.state.downloadedPath = fakeZip;
    let dmgErr = null;
    try { await dmgUpdater.quitAndInstall(); } catch (e) { dmgErr = e; }
    t.ok(dmgErr && dmgErr.message.includes('拖入「应用程序」'), 'macOS 从 /Volumes/ 启动时 quitAndInstall 拦截');

    // macOS happy path with mocked ditto / codesign / spawn / quit
    const fakeAppsDir = path.join(tmpRoot, 'MacApps');
    const fakeTargetApp = path.join(fakeAppsDir, 'CineVault.app');
    fs.mkdirSync(path.join(fakeTargetApp, 'Contents', 'MacOS'), { recursive: true });
    const macCalls = [];
    let macSpawned = null;
    let macQuitCalled = false;
    const macUpdater = new AppUpdater({
      currentVersion: '1.1.0',
      dataDir: path.join(tmpRoot, 'data-mac-ok'),
      isPackaged: true,
      execPath: path.join(fakeTargetApp, 'Contents', 'MacOS', 'CineVault'),
      platform: 'darwin',
      arch: 'arm64',
      pid: 42424,
      execFileFn: async (cmd, args) => {
        macCalls.push({ cmd, args });
        if (cmd === 'ditto') {
          const stagingDir = args[3];
          fs.mkdirSync(path.join(stagingDir, 'CineVault.app', 'Contents', 'MacOS'), { recursive: true });
        }
        return { stdout: '', stderr: '' };
      },
      spawnFn: (cmd, args, opts) => {
        macSpawned = { cmd, args, opts };
        return { unref() {} };
      },
      quitAppFn: () => { macQuitCalled = true; },
    });
    macUpdater.state.latestVersion = '1.2.0';
    macUpdater.state.downloadedPath = fakeZip;
    const macInstallRes = await macUpdater.quitAndInstall();
    t.eq(macInstallRes.ok, true, 'macOS 正常安装流程返回 ok');
    t.ok(macCalls.some((c) => c.cmd === 'ditto' && c.args[0] === '-x' && c.args[1] === '-k'), 'macOS 调用 ditto -x -k 解压更新包');
    t.ok(macCalls.some((c) => c.cmd === 'codesign' && c.args.includes('--verify') && c.args.includes('--deep') && c.args.includes('--strict')), 'macOS 替换前调用 codesign --verify --deep --strict 校验签名');
    t.ok(macSpawned && macSpawned.cmd === '/bin/sh' && macSpawned.opts.detached === true, 'macOS detached 启动替换脚本');
    t.eq(macQuitCalled, true, 'macOS 启动替换脚本后调用 app.quit()');
    const macScript = fs.readFileSync(macInstallRes.scriptPath, 'utf8');
    t.ok(macScript.includes('kill -0 "$PID"') && macScript.includes('xattr -cr') && macScript.includes('codesign --verify --deep --strict') && macScript.includes('rolling back') && macScript.includes('open -n'), 'macOS 替换脚本包含等待退出、备份回滚、xattr -cr、codesign 校验与 open -n 重启');

    // macOS codesign failure aborts install and does not quit
    let badSigQuit = false;
    let badSigSpawned = false;
    const badSigUpdater = new AppUpdater({
      currentVersion: '1.1.0',
      dataDir: path.join(tmpRoot, 'data-mac-badsig'),
      isPackaged: true,
      execPath: path.join(fakeTargetApp, 'Contents', 'MacOS', 'CineVault'),
      platform: 'darwin',
      arch: 'arm64',
      execFileFn: async (cmd, args) => {
        if (cmd === 'ditto') {
          fs.mkdirSync(path.join(args[3], 'CineVault.app'), { recursive: true });
          return { stdout: '', stderr: '' };
        }
        if (cmd === 'codesign') {
          const e = new Error('code object is not signed at all');
          e.stderr = 'code object is not signed at all';
          throw e;
        }
        return { stdout: '', stderr: '' };
      },
      spawnFn: () => { badSigSpawned = true; return { unref() {} }; },
      quitAppFn: () => { badSigQuit = true; },
    });
    badSigUpdater.state.latestVersion = '1.2.0';
    badSigUpdater.state.downloadedPath = fakeZip;
    let sigErr = null;
    try { await badSigUpdater.quitAndInstall(); } catch (e) { sigErr = e; }
    t.ok(sigErr && /签名校验失败/.test(sigErr.message), 'macOS 签名校验失败中止替换');
    t.eq(badSigSpawned, false, '签名失败时不拉起替换脚本');
    t.eq(badSigQuit, false, '签名失败时不退出当前应用');

    // Windows Portable PE check & script generation
    const fakeWinDir = path.join(tmpRoot, 'WinPortable');
    fs.mkdirSync(fakeWinDir, { recursive: true });
    const fakePortableExe = path.join(tmpRoot, 'CineVault-1.2.0-win-x64-portable.exe');
    const peBuf = Buffer.alloc(256, 0);
    peBuf[0] = 0x4d; peBuf[1] = 0x5a; // 'MZ'
    fs.writeFileSync(fakePortableExe, peBuf);
    t.eq(await isValidPeExecutable(fakePortableExe, 64), true, 'isValidPeExecutable 识别有效 MZ PE 文件');
    const badPe = path.join(tmpRoot, 'not-pe.exe');
    fs.writeFileSync(badPe, Buffer.from('not an exe file at all, just text'));
    t.eq(await isValidPeExecutable(badPe, 10), false, 'isValidPeExecutable 拒绝非 MZ 文件');

    let winPortSpawned = null;
    let winPortQuit = false;
    const winPortUpdater = new AppUpdater({
      currentVersion: '1.1.0',
      dataDir: path.join(tmpRoot, 'data-win-port'),
      isPackaged: true,
      execPath: path.join(fakeWinDir, 'CineVault.exe'),
      portableExecutableFile: path.join(fakeWinDir, 'CineVault-1.1.0-win-x64-portable.exe'),
      platform: 'win32',
      arch: 'x64',
      pid: 5555,
      minPortableBytes: 64,
      spawnFn: (cmd, args, opts) => { winPortSpawned = { cmd, args, opts }; return { unref() {} }; },
      quitAppFn: () => { winPortQuit = true; },
    });
    winPortUpdater.state.latestVersion = '1.2.0';
    winPortUpdater.state.downloadedPath = fakePortableExe;
    const winPortRes = await winPortUpdater.quitAndInstall();
    t.eq(winPortRes.ok, true, 'Windows Portable 安装流程返回 ok');
    t.ok(winPortSpawned && /powershell/i.test(winPortSpawned.cmd) && winPortSpawned.opts.detached === true, 'Windows Portable detached 启动 PowerShell 脚本');
    t.eq(winPortQuit, true, 'Windows Portable 拉起脚本后退出');
    const winPortScript = fs.readFileSync(winPortRes.scriptPath, 'utf8');
    t.ok(winPortScript.includes('Get-Process -Id $targetPid') && winPortScript.includes('Start-Process') && winPortScript.includes('$backupExe'), 'Windows Portable 脚本含等待退出、备份回滚与重启');

    // Windows Zip mode staging & script generation (preserves CineVaultData/)
    const fakeWinZipDir = path.join(tmpRoot, 'WinZipApp');
    fs.mkdirSync(fakeWinZipDir, { recursive: true });
    let winZipSpawned = null;
    let winZipQuit = false;
    const winZipUpdater = new AppUpdater({
      currentVersion: '1.1.0',
      dataDir: path.join(tmpRoot, 'data-win-zip'),
      isPackaged: true,
      execPath: path.join(fakeWinZipDir, 'CineVault.exe'),
      platform: 'win32',
      arch: 'x64',
      pid: 6666,
      execFileFn: async (cmd, args) => {
        // Mock Expand-Archive creating CineVault.exe inside staging dir
        const psCmd = args[args.length - 1] || '';
        const m = /DestinationPath '([^']+)'/.exec(psCmd);
        if (m) {
          const dest = m[1].replace(/''/g, "'");
          fs.mkdirSync(dest, { recursive: true });
          fs.writeFileSync(path.join(dest, 'CineVault.exe'), peBuf);
        }
        return { stdout: '', stderr: '' };
      },
      spawnFn: (cmd, args, opts) => { winZipSpawned = { cmd, args, opts }; return { unref() {} }; },
      quitAppFn: () => { winZipQuit = true; },
    });
    winZipUpdater.state.latestVersion = '1.2.0';
    winZipUpdater.state.downloadedPath = fakeZip;
    const winZipRes = await winZipUpdater.quitAndInstall();
    t.eq(winZipRes.ok, true, 'Windows Zip 安装流程返回 ok');
    t.eq(winZipQuit, true, 'Windows Zip 拉起脚本后退出');
    t.ok(winZipSpawned && /powershell/i.test(winZipSpawned.cmd), 'Windows Zip 启动 PowerShell 替换脚本');
    const winZipScript = fs.readFileSync(winZipRes.scriptPath, 'utf8');
    t.ok(winZipScript.includes('CineVaultData') && winZipScript.includes('electron-profile') && winZipScript.includes('CineVault.exe'), 'Windows Zip 脚本显式保留 CineVaultData/ 与用户数据并重启 CineVault.exe');

    // Also test direct script builders
    const directMacScript = buildMacInstallScript({ pid: 1, targetApp: '/Applications/CineVault.app', stagedApp: '/tmp/s/CineVault.app', stagingDir: '/tmp/s', backupApp: '/Applications/CineVault.app.bak.1', logFile: '/tmp/u.log' });
    t.ok(directMacScript.startsWith('#!/bin/sh'), 'buildMacInstallScript 输出合法 POSIX sh 脚本');
    const directWinPort = buildWinPortableInstallScript({ pid: 1, targetExe: 'C:\\CV\\CineVault.exe', newExe: 'C:\\CV\\new.exe', backupExe: 'C:\\CV\\CineVault.exe.bak', logFile: 'C:\\CV\\u.log' });
    t.ok(directWinPort.includes('$ErrorActionPreference'), 'buildWinPortableInstallScript 输出 PowerShell 脚本');
    const directWinZip = buildWinZipInstallScript({ pid: 1, targetDir: 'C:\\CV', stagedRoot: 'C:\\tmp\\s', stagingDir: 'C:\\tmp\\s', backupDir: 'C:\\tmp\\b', logFile: 'C:\\tmp\\u.log' });
    t.ok(directWinZip.includes('$preserveNames = @('), 'buildWinZipInstallScript 输出保留目录列表');

    // =========================================================================
    t.section('6. scripts/gen-checksums.js 产物校验文件生成');
    // =========================================================================
    const mockDist = path.join(tmpRoot, 'mock-dist');
    fs.mkdirSync(mockDist, { recursive: true });
    const f1 = Buffer.from('mac-dmg-bytes');
    const f2 = Buffer.from('mac-zip-bytes');
    const f3 = Buffer.from('win-zip-bytes');
    const f4 = Buffer.from('win-portable-bytes');
    fs.writeFileSync(path.join(mockDist, 'CineVault-1.1.0-mac-arm64.dmg'), f1);
    fs.writeFileSync(path.join(mockDist, 'CineVault-1.1.0-mac-arm64.zip'), f2);
    fs.writeFileSync(path.join(mockDist, 'CineVault-1.1.0-mac-arm64.dmg.blockmap'), Buffer.from('ignore-me'));
    fs.writeFileSync(path.join(mockDist, 'CineVault-1.1.0-win-x64.zip'), f3);
    fs.writeFileSync(path.join(mockDist, 'CineVault-1.1.0-win-x64-portable.exe'), f4);
    fs.writeFileSync(path.join(mockDist, 'CineVault-1.0.0-mac-arm64.zip'), Buffer.from('old-version'));

    const genRun = spawnSync(process.execPath, [
      path.join(__dirname, '..', 'scripts', 'gen-checksums.js'),
      '--version=1.1.0',
      `--dist=${mockDist}`,
    ], { encoding: 'utf8' });
    t.eq(genRun.status, 0, 'gen-checksums.js 退出码为 0', genRun.stderr);
    const sumsPath = path.join(mockDist, 'SHA256SUMS.txt');
    t.ok(fs.existsSync(sumsPath), '生成 SHA256SUMS.txt');
    const sumsMap = parseChecksums(fs.readFileSync(sumsPath, 'utf8'));
    t.eq(Object.keys(sumsMap).length, 4, '仅包含 4 个 1.1.0 正式产物（排除 .blockmap 与旧 1.0.0）');
    t.eq(sumsMap['CineVault-1.1.0-mac-arm64.dmg'], sha256Hex(f1), 'mac-arm64.dmg SHA-256 精确匹配');
    t.eq(sumsMap['CineVault-1.1.0-mac-arm64.zip'], sha256Hex(f2), 'mac-arm64.zip SHA-256 精确匹配');
    t.eq(sumsMap['CineVault-1.1.0-win-x64.zip'], sha256Hex(f3), 'win-x64.zip SHA-256 精确匹配');
    t.eq(sumsMap['CineVault-1.1.0-win-x64-portable.exe'], sha256Hex(f4), 'win-x64-portable.exe SHA-256 精确匹配');
    t.eq(await computeFileSha256(path.join(mockDist, 'CineVault-1.1.0-mac-arm64.zip')), sha256Hex(f2), 'computeFileSha256 流式计算与内存哈希一致');

    // =========================================================================
    t.section('7. LibraryService 更新配置项持久化与校验');
    // =========================================================================
    const svcDir = path.join(tmpRoot, 'svc-data');
    const svc = new LibraryService({ dataDir: svcDir, ffmpegPath: null }).init();
    const cfg0 = svc.getConfig();
    t.eq(cfg0.autoCheckUpdates, true, '默认开启 autoCheckUpdates = true');
    t.eq(cfg0.updateMirror, '', '默认 updateMirror 为空串');

    const cfgUpdated = svc.updateSettings({ autoCheckUpdates: false, updateMirror: 'https://gh-proxy.com' });
    t.eq(cfgUpdated.autoCheckUpdates, false, 'updateSettings 可关闭 autoCheckUpdates');
    t.eq(cfgUpdated.updateMirror, 'https://gh-proxy.com/', 'updateSettings 规范化并保存 updateMirror');

    // Reload from disk to verify persistence
    const svc2 = new LibraryService({ dataDir: svcDir, ffmpegPath: null }).init();
    const cfgReload = svc2.getConfig();
    t.eq(cfgReload.autoCheckUpdates, false, '重启后 autoCheckUpdates 持久化生效');
    t.eq(cfgReload.updateMirror, 'https://gh-proxy.com/', '重启后 updateMirror 持久化生效');

    let mirrorBadSvc = null;
    try { svc2.updateSettings({ updateMirror: 'ftp://evil.example/' }); } catch (e) { mirrorBadSvc = e; }
    t.ok(mirrorBadSvc !== null, 'LibraryService 拒绝非法协议的 updateMirror');
    svc.shutdown();
    svc2.shutdown();

    // =========================================================================
    t.section('8. 自定义 fetchImpl（Electron net.fetch 系统代理路径）流式下载、状态码与取消');
    // =========================================================================
    const mainJsSrc = fs.readFileSync(path.join(__dirname, '..', 'electron', 'main.js'), 'utf8');
    t.ok(
      mainJsSrc.includes('net.fetch') && /new AppUpdater\(\{[\s\S]*?fetchImpl:\s*updaterFetch/.test(mainJsSrc),
      'electron/main.js 注入基于 net.fetch 的 fetchImpl 到 AppUpdater（保留 globalThis.fetch 兜底）'
    );

    const payloadChunk1 = Buffer.from('PROXY-STREAM-CHUNK-1-'.repeat(400));
    const payloadChunk2 = Buffer.from('PROXY-STREAM-CHUNK-2-'.repeat(400));
    const fullPayload = Buffer.concat([payloadChunk1, payloadChunk2]);
    const fullHash = sha256Hex(fullPayload);
    const proxyCalls = [];
    const progressEvents = [];

    const mockNetFetch = async (url, init = {}) => {
      proxyCalls.push({ url, method: init.method, redirect: init.redirect, hasSignal: Boolean(init.signal) });
      if (url.endsWith('/releases/latest')) {
        const body = JSON.stringify({
          tag_name: 'v1.4.0',
          html_url: 'https://github.com/Mollys819/CineVault/releases/tag/v1.4.0',
          published_at: '2026-12-31T00:00:00Z',
          body: 'Proxy fetch test release',
          assets: [
            {
              name: 'CineVault-1.4.0-mac-arm64.zip',
              browser_download_url: 'https://proxy.example/releases/CineVault-1.4.0-mac-arm64.zip',
              size: fullPayload.length,
              digest: `sha256:${fullHash}`,
            },
          ],
        });
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          async text() { return body; },
          async json() { return JSON.parse(body); },
        };
      }
      if (url.endsWith('CineVault-1.4.0-mac-arm64.zip')) {
        const chunks = [payloadChunk1, payloadChunk2];
        let idx = 0;
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-length': String(fullPayload.length) }),
          body: {
            getReader() {
              return {
                async read() {
                  if (init.signal && init.signal.aborted) {
                    throw new Error('net::ERR_ABORTED');
                  }
                  if (idx < chunks.length) {
                    return { done: false, value: new Uint8Array(chunks[idx++]) };
                  }
                  return { done: true, value: undefined };
                },
                async cancel() {},
              };
            },
          },
        };
      }
      return {
        ok: false,
        status: 502,
        headers: new Headers(),
        async text() { return 'Bad Gateway'; },
      };
    };

    const proxyUpdater = new AppUpdater({
      dataDir: path.join(tmpRoot, 'proxy-updater'),
      currentVersion: '1.3.0',
      platform: 'darwin',
      arch: 'arm64',
      updateUrl: 'https://proxy.example/releases/latest',
      fetchImpl: mockNetFetch,
      progressIntervalMs: 0,
      emit: (st) => { if (st.status === 'downloading') progressEvents.push(st.receivedBytes); },
    });

    const proxyCheck = await proxyUpdater.checkForUpdates();
    t.eq(proxyCheck.status, 'available', '通过自定义 fetchImpl 检查更新成功');
    t.eq(proxyCheck.latestVersion, '1.4.0', '通过自定义 fetchImpl 解析到最新版本 1.4.0');
    const proxyDl = await proxyUpdater.downloadUpdate();
    t.eq(proxyDl.status, 'downloaded', '通过自定义 fetchImpl 流式下载完成');
    t.eq(proxyDl.checksumVerified, true, '通过自定义 fetchImpl 下载并通过 SHA-256 校验');
    t.ok(progressEvents.length >= 2 && progressEvents[progressEvents.length - 1] === fullPayload.length, '流式 getReader() 正确推送进度');
    t.ok(proxyCalls.length >= 2 && proxyCalls.every((c) => c.method === 'GET' && c.redirect === 'follow' && c.hasSignal), 'fetchImpl 收到完整 method/redirect/signal 参数');

    // Verify HTTP error status handling via custom fetchImpl
    const errUpdater = new AppUpdater({
      dataDir: path.join(tmpRoot, 'proxy-updater-err'),
      currentVersion: '1.3.0',
      platform: 'darwin',
      arch: 'arm64',
      updateUrl: 'https://proxy.example/error-endpoint',
      fetchImpl: mockNetFetch,
    });
    let errThrown = null;
    try { await errUpdater.checkForUpdates(); } catch (e) { errThrown = e; }
    t.ok(errThrown && String(errThrown.message).includes('502'), '自定义 fetchImpl 返回 HTTP 502 时抛出含 502 的错误');
    t.eq(errUpdater.getState().status, 'error', '自定义 fetchImpl 返回 HTTP 502 后进入 error 状态');
    t.ok(String(errUpdater.getState().error || '').includes('502'), '错误状态信息包含 HTTP 状态码 502');

    // Verify AbortSignal propagation during active body streaming (simulating Electron net::ERR_ABORTED)
    let streamSignalAborted = false;
    let readerCancelled = false;
    let releaseFirstChunk = null;
    const firstChunkSent = new Promise((r) => { releaseFirstChunk = r; });
    const abortMockFetch = async (url, init = {}) => {
      if (url.endsWith('/releases/latest')) {
        const body = JSON.stringify({
          tag_name: 'v1.4.0',
          assets: [{
            name: 'CineVault-1.4.0-mac-arm64.zip',
            browser_download_url: 'https://proxy.example/slow-stream.zip',
            size: 1024 * 1024,
          }],
        });
        return { ok: true, status: 200, headers: new Headers(), async text() { return body; }, async json() { return JSON.parse(body); } };
      }
      if (init.signal) {
        init.signal.addEventListener('abort', () => { streamSignalAborted = true; }, { once: true });
      }
      let reads = 0;
      let cancelPendingRead = null;
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-length': String(1024 * 1024) }),
        body: {
          getReader() {
            return {
              read() {
                reads += 1;
                if (reads === 1) {
                  releaseFirstChunk();
                  return Promise.resolve({ done: false, value: new Uint8Array(1024) });
                }
                return new Promise((resolve, reject) => {
                  cancelPendingRead = () => reject(new Error('net::ERR_ABORTED'));
                  if (init.signal && init.signal.aborted) cancelPendingRead();
                  else if (init.signal) init.signal.addEventListener('abort', cancelPendingRead, { once: true });
                });
              },
              async cancel() {
                readerCancelled = true;
                if (cancelPendingRead) cancelPendingRead();
              },
            };
          },
        },
      };
    };

    const abortUpdater = new AppUpdater({
      dataDir: path.join(tmpRoot, 'proxy-updater-abort'),
      currentVersion: '1.3.0',
      platform: 'darwin',
      arch: 'arm64',
      updateUrl: 'https://proxy.example/releases/latest',
      fetchImpl: abortMockFetch,
    });
    await abortUpdater.checkForUpdates();
    const dlPromise = abortUpdater.downloadUpdate();
    await firstChunkSent;
    const cancelRes = await abortUpdater.cancelDownload();
    await dlPromise.catch(() => {});
    t.eq(cancelRes.status, 'available', '流式下载中被取消后回退到 available 状态');
    t.eq(streamSignalAborted, true, '取消下载时 AbortSignal 正确传播到正在流式读取的 fetchImpl');
    t.eq(readerCancelled, true, '取消下载时立即 cancel 正在等待的 reader');

    // Verify stallTimer abort with AbortError is treated as error (NOT user cancel -> available)
    const stallAbortMockFetch = async (url, init = {}) => {
      if (url.endsWith('/releases/latest')) {
        const body = JSON.stringify({
          tag_name: 'v1.4.0',
          assets: [{
            name: 'CineVault-1.4.0-mac-arm64.zip',
            browser_download_url: 'https://proxy.example/stalled-stream.zip',
            size: 1024 * 1024,
          }],
        });
        return { ok: true, status: 200, headers: new Headers(), async text() { return body; }, async json() { return JSON.parse(body); } };
      }
      let reads = 0;
      let rejectRead = null;
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-length': String(1024 * 1024) }),
        body: {
          getReader() {
            return {
              read() {
                reads += 1;
                if (reads === 1) {
                  return Promise.resolve({ done: false, value: new Uint8Array(512) });
                }
                return new Promise((resolve, reject) => {
                  rejectRead = () => {
                    const abortErr = new Error('The operation was aborted');
                    abortErr.name = 'AbortError';
                    abortErr.code = 'ABORT_ERR';
                    reject(abortErr);
                  };
                  if (init.signal && init.signal.aborted) rejectRead();
                  else if (init.signal) init.signal.addEventListener('abort', rejectRead, { once: true });
                });
              },
              async cancel() {
                if (rejectRead) rejectRead();
              },
            };
          },
        },
      };
    };

    const stallUpdater = new AppUpdater({
      dataDir: path.join(tmpRoot, 'proxy-updater-stall'),
      currentVersion: '1.3.0',
      platform: 'darwin',
      arch: 'arm64',
      updateUrl: 'https://proxy.example/releases/latest',
      fetchImpl: stallAbortMockFetch,
      downloadStallTimeoutMs: 60,
    });
    await stallUpdater.checkForUpdates();
    let stallThrown = null;
    try { await stallUpdater.downloadUpdate(); } catch (e) { stallThrown = e; }
    t.ok(stallThrown !== null, '流式下载停滞超时触发 AbortError 时抛出错误而非静默吞掉');
    t.eq(stallUpdater.getState().status, 'error', '停滞超时触发 AbortError 后进入 error 状态（不误判为用户取消 available）');
    t.ok(String(stallUpdater.getState().error || '').includes('下载超时'), '停滞超时错误状态保留明确的下载超时原因', stallUpdater.getState().error);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }

  t.finish();
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
