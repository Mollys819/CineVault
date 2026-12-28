'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const MACHO_MAGICS = new Set([
  0xfeedface, // MH_MAGIC
  0xcefaedfe, // MH_CIGAM
  0xfeedfacf, // MH_MAGIC_64
  0xcffaedfe, // MH_CIGAM_64
  0xcafebabe, // FAT_MAGIC
  0xbebafeca, // FAT_CIGAM
]);

function isMachOBinary(filePath) {
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(4);
    const bytesRead = fs.readSync(fd, buf, 0, 4, 0);
    if (bytesRead < 4) return false;
    const magic = buf.readUInt32BE(0);
    return MACHO_MAGICS.has(magic);
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

function runCmd(cmd, args, label) {
  try {
    const output = execFileSync(cmd, args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return output || '';
  } catch (err) {
    const stdout = err.stdout ? String(err.stdout).trim() : '';
    const stderr = err.stderr ? String(err.stderr).trim() : '';
    const detail = [stdout, stderr].filter(Boolean).join('\n');
    throw new Error(`[after-pack-mac] ${label} failed: ${cmd} ${args.join(' ')}\n${detail || err.message}`);
  }
}

function codesignAdhoc(targetPath, { deep = false } = {}) {
  const args = ['--force'];
  if (deep) args.push('--deep');
  args.push('--sign', '-', targetPath);
  runCmd('codesign', args, `codesign ${path.basename(targetPath)}`);
}

function depthOf(p) {
  return p.split(path.sep).length;
}

function walkNoFollow(rootDir, visitor) {
  if (!fs.existsSync(rootDir)) return;
  const entries = fs.readdirSync(rootDir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const fullPath = path.join(rootDir, entry.name);
    visitor(fullPath, entry);
    if (entry.isDirectory()) {
      walkNoFollow(fullPath, visitor);
    }
  }
}

async function afterPackMac(context) {
  if (!context || context.electronPlatformName !== 'darwin') {
    return;
  }

  const productFilename =
    (context.packager && context.packager.appInfo && context.packager.appInfo.productFilename) || 'CineVault';
  const appPath = path.join(context.appOutDir, `${productFilename}.app`);

  if (!fs.existsSync(appPath)) {
    throw new Error(`[after-pack-mac] Packaged app not found: ${appPath}`);
  }

  console.log(`[after-pack-mac] Ad-hoc signing macOS bundle: ${appPath}`);

  // Strip extended attributes / Finder detritus before signing.
  try {
    execFileSync('xattr', ['-cr', appPath], { stdio: 'pipe' });
  } catch {
    // Ignore if filesystem does not support xattrs
  }

  // 1. Sign extraResources binaries under Contents/Resources/bin/ (e.g. ffmpeg)
  const binRoot = path.join(appPath, 'Contents', 'Resources', 'bin');
  const binTargets = [];
  walkNoFollow(binRoot, (fullPath, entry) => {
    if (entry.isFile() && isMachOBinary(fullPath)) {
      binTargets.push(fullPath);
    }
  });
  binTargets.sort((a, b) => depthOf(b) - depthOf(a));
  for (const target of binTargets) {
    codesignAdhoc(target);
  }

  // 2. Collect and sign Contents/Frameworks/ targets from inside out:
  //    dylibs -> nested Mach-O helpers -> .framework bundles -> Helper .app bundles
  const frameworksRoot = path.join(appPath, 'Contents', 'Frameworks');
  const dylibTargets = [];
  const nestedHelperBinaries = [];
  const frameworkBundles = [];
  const helperAppBundles = [];

  walkNoFollow(frameworksRoot, (fullPath, entry) => {
    if (entry.isDirectory()) {
      if (entry.name.endsWith('.framework')) {
        frameworkBundles.push(fullPath);
      } else if (entry.name.endsWith('.app')) {
        helperAppBundles.push(fullPath);
      }
      return;
    }
    if (!entry.isFile()) return;
    if (entry.name.endsWith('.dylib') || entry.name.endsWith('.so') || entry.name.endsWith('.node')) {
      dylibTargets.push(fullPath);
      return;
    }
    if (!isMachOBinary(fullPath)) return;

    // Skip main bundle executables that will be signed together with their enclosing .framework / .app
    const parentName = path.basename(path.dirname(fullPath));
    const grandParentName = path.basename(path.dirname(path.dirname(fullPath)));
    const isAppMainExec = parentName === 'MacOS' && grandParentName === 'Contents';
    const isFrameworkMainExec =
      grandParentName === 'Versions' &&
      path.basename(path.dirname(path.dirname(path.dirname(fullPath)))) === `${entry.name}.framework`;
    if (!isAppMainExec && !isFrameworkMainExec) {
      nestedHelperBinaries.push(fullPath);
    }
  });

  dylibTargets.sort((a, b) => depthOf(b) - depthOf(a));
  nestedHelperBinaries.sort((a, b) => depthOf(b) - depthOf(a));
  frameworkBundles.sort((a, b) => depthOf(b) - depthOf(a));
  helperAppBundles.sort((a, b) => depthOf(b) - depthOf(a));

  for (const target of dylibTargets) {
    codesignAdhoc(target);
  }
  for (const target of nestedHelperBinaries) {
    codesignAdhoc(target);
  }
  for (const target of frameworkBundles) {
    codesignAdhoc(target);
  }
  for (const target of helperAppBundles) {
    codesignAdhoc(target);
  }

  // 3. Sign the main .app bundle deeply
  codesignAdhoc(appPath, { deep: true });

  // 4. Strictly verify the signed bundle; abort packaging on any failure
  const verifyArgs = ['--verify', '--deep', '--strict', '--verbose=2', appPath];
  try {
    execFileSync('codesign', verifyArgs, { stdio: 'inherit' });
  } catch (err) {
    throw new Error(`[after-pack-mac] codesign verification failed for ${appPath}: ${err.message}`);
  }

  console.log(
    `[after-pack-mac] Verified ad-hoc signature OK (bin=${binTargets.length}, dylib=${dylibTargets.length}, helperBin=${nestedHelperBinaries.length}, framework=${frameworkBundles.length}, helperApp=${helperAppBundles.length})`
  );
}

module.exports = afterPackMac;
module.exports.default = afterPackMac;
