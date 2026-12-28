'use strict';

const fs = require('node:fs');
const path = require('node:path');

function platformBinDir(platform = process.platform, arch = process.arch) {
  if (platform === 'win32') return 'win-x64';
  if (platform === 'darwin') return arch === 'x64' ? 'mac-x64' : 'mac-arm64';
  return `linux-${arch === 'x64' ? 'x64' : 'arm64'}`;
}

function main() {
  let sourcePath;
  try {
    sourcePath = require('ffmpeg-static');
  } catch (err) {
    console.error('[prepare-ffmpeg] 未找到 ffmpeg-static 依赖，请先执行 npm install。');
    console.error(err.message);
    process.exit(1);
  }

  if (!sourcePath || !fs.existsSync(sourcePath)) {
    console.error(`[prepare-ffmpeg] ffmpeg-static 二进制不存在: ${sourcePath || '(empty)'}`);
    console.error('请确认 npm install 时 ffmpeg-static 已正常下载，或手动放置二进制到 resources/bin/<platform>/。');
    process.exit(1);
  }

  const repoRoot = path.resolve(__dirname, '..');
  const platDir = platformBinDir(process.platform, process.arch);
  const binName = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
  const targetDir = path.join(repoRoot, 'resources', 'bin', platDir);
  const targetPath = path.join(targetDir, binName);

  fs.mkdirSync(targetDir, { recursive: true });
  fs.copyFileSync(sourcePath, targetPath);
  if (process.platform !== 'win32') {
    fs.chmodSync(targetPath, 0o755);
  }

  const stat = fs.statSync(targetPath);
  const sizeMB = (stat.size / (1024 * 1024)).toFixed(2);
  console.log(`[prepare-ffmpeg] 已复制当前平台 FFmpeg (${platDir}):`);
  console.log(`  来源: ${sourcePath}`);
  console.log(`  目标: ${targetPath} (${sizeMB} MB)`);
}

if (require.main === module) {
  main();
}

module.exports = { platformBinDir, main };
