import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const ffmpegStaticDir = path.join(rootDir, 'node_modules', 'ffmpeg-static');
const ffmpegCacheDir = path.join(rootDir, 'node_modules', '.cache', 'sorisoop-ffmpeg');

const KOREAN_APP_NAME = '소리숲 뮤직비디오 스튜디오';
const ASCII_APP_NAME = 'SoriSoop MV Studio';
const SIGN_IDENTITY = process.env.MAC_SIGN_IDENTITY || 'Developer ID Application: JOOWAN KIM (6G55J464M8)';
const NOTARY_PROFILE = process.env.MAC_NOTARY_PROFILE || 'MacDamNotary';
const ENTITLEMENTS_PATH = path.join(rootDir, 'build', 'mac', 'entitlements.mac.plist');
const SKIP_NOTARIZE = process.env.SKIP_NOTARIZE === '1';
const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));

const TARGETS = [
  {
    id: 'mac-arm64',
    platform: 'darwin',
    arch: 'arm64',
    binaryName: 'ffmpeg',
    macOutDir: 'mac-arm64',
    dmgName: `SoriSoop_MV_Studio_v${pkg.version}-Mac-arm64.dmg`,
    builderArgs: ['--mac', 'dir', '--arm64'],
  },
  {
    id: 'mac-intel',
    platform: 'darwin',
    arch: 'x64',
    binaryName: 'ffmpeg',
    macOutDir: 'mac',
    dmgName: `SoriSoop_MV_Studio_v${pkg.version}-Mac-intel.dmg`,
    builderArgs: ['--mac', 'dir', '--x64'],
  },
  {
    id: 'windows',
    platform: 'win32',
    arch: 'x64',
    binaryName: 'ffmpeg.exe',
    builderArgs: [
      '--win',
      'nsis',
      '--x64',
      '-c.win.artifactName=SoriSoop_MV_Studio_v${version}-Windows.${ext}',
    ],
  },
];

function signMacAppBundle(appPath) {
  console.log(`\n[sign] Signing macOS app bundle: ${path.basename(appPath)}...`);
  const contentsDir = path.join(appPath, 'Contents');

  // Remove non-macOS native binaries from onnxruntime-node inside the Mac app bundle
  const ortBinDir = path.join(contentsDir, 'Resources', 'app.asar.unpacked', 'node_modules', 'onnxruntime-node', 'bin', 'napi-v3');
  for (const nonMacPlatform of ['linux', 'win32']) {
    const p = path.join(ortBinDir, nonMacPlatform);
    if (fs.existsSync(p)) {
      fs.rmSync(p, { recursive: true, force: true });
    }
  }

  // Collect all nested Mach-O binaries (excluding symlinks and .onnx/.asar data) and nested bundles (.framework, .app, .xpc)
  const findFiles = spawnSync('find', [contentsDir, '-type', 'f', '!', '-name', '*.onnx', '!', '-name', '*.asar', '!', '-name', '*.png', '!', '-name', '*.jpg', '!', '-name', '*.json', '!', '-name', '*.js', '!', '-name', '*.ts', '!', '-name', '*.css', '!', '-name', '*.html', '!', '-name', '*.ttf', '!', '-name', '*.otf', '!', '-name', '*.woff', '!', '-name', '*.woff2', '!', '-name', '*.txt', '!', '-name', '*.md', '!', '-name', '*.icns', '!', '-name', '*.plist', '!', '-name', '*.strings', '!', '-name', '*.lproj', '!', '-name', '*.pak', '!', '-name', '*.bin', '!', '-name', '*.dat', '!', '-name', '*.wasm'], { cwd: rootDir, encoding: 'utf8' });
  if (findFiles.status !== 0) {
    throw new Error(`find files failed: ${findFiles.stderr}`);
  }

  const machOFiles = [];
  for (const filePath of findFiles.stdout.split('\n').filter(Boolean)) {
    const fileRes = spawnSync('file', ['-b', filePath], { cwd: rootDir, encoding: 'utf8' });
    if (fileRes.status === 0 && fileRes.stdout.includes('Mach-O')) {
      const isLibrary = filePath.endsWith('.dylib') || filePath.endsWith('.node') || filePath.endsWith('.so');
      machOFiles.push({ path: filePath, isLibrary });
    }
  }

  // Sort deepest first so inner binaries are signed before enclosing bundles
  machOFiles.sort((a, b) => b.path.split(path.sep).length - a.path.split(path.sep).length);

  for (const item of machOFiles) {
    const args = ['--force', '--options', 'runtime', '--timestamp', '--sign', SIGN_IDENTITY];
    if (!item.isLibrary) {
      args.push('--entitlements', ENTITLEMENTS_PATH);
    }
    args.push(item.path);
    run('codesign', args);
  }

  // Sign nested bundles (.framework, .app, .xpc) deepest first
  const findBundles = spawnSync('find', [contentsDir, '-type', 'd', '(', '-name', '*.framework', '-o', '-name', '*.app', '-o', '-name', '*.xpc', ')'], { cwd: rootDir, encoding: 'utf8' });
  if (findBundles.status !== 0) {
    throw new Error(`find bundles failed: ${findBundles.stderr}`);
  }
  const bundles = findBundles.stdout
    .split('\n')
    .filter(Boolean)
    .sort((a, b) => b.split(path.sep).length - a.split(path.sep).length);

  for (const bundlePath of bundles) {
    const args = ['--force', '--options', 'runtime', '--timestamp', '--sign', SIGN_IDENTITY];
    if (bundlePath.endsWith('.app') || bundlePath.endsWith('.xpc')) {
      args.push('--entitlements', ENTITLEMENTS_PATH);
    }
    args.push(bundlePath);
    run('codesign', args);
  }

  // Finally sign the top-level .app bundle
  run('codesign', [
    '--force',
    '--options',
    'runtime',
    '--timestamp',
    '--entitlements',
    ENTITLEMENTS_PATH,
    '--sign',
    SIGN_IDENTITY,
    appPath,
  ]);

  console.log(`[sign] Signed ${machOFiles.length} Mach-O binaries and ${bundles.length} nested bundles. Verifying...`);
  run('codesign', ['--verify', '--deep', '--strict', '--verbose=2', appPath]);
}

function notarizeAndStapleDmg(dmgPath) {
  console.log(`\n[sign] Signing DMG: ${path.basename(dmgPath)}...`);
  run('codesign', [
    '--force',
    '--timestamp',
    '--sign',
    SIGN_IDENTITY,
    dmgPath,
  ]);
  run('codesign', ['--verify', '--verbose=2', dmgPath]);

  if (SKIP_NOTARIZE) {
    console.log('[notary] SKIP_NOTARIZE=1, skipping notarization.');
    return;
  }

  console.log(`\n[notary] Submitting ${path.basename(dmgPath)} to Apple notary service (profile: ${NOTARY_PROFILE})...`);
  run('xcrun', [
    'notarytool',
    'submit',
    dmgPath,
    '--keychain-profile',
    NOTARY_PROFILE,
    '--wait',
  ]);

  console.log(`\n[notary] Stapling ticket to ${path.basename(dmgPath)}...`);
  run('xcrun', ['stapler', 'staple', dmgPath]);
  run('xcrun', ['stapler', 'validate', dmgPath]);
}

function buildKoreanMacDmg(target) {
  const releaseDir = path.join(rootDir, 'release');
  const appOutDir = path.join(releaseDir, target.macOutDir);
  const srcApp = path.join(appOutDir, `${ASCII_APP_NAME}.app`);
  const stageDir = path.join(releaseDir, `.dmg-stage-${target.id}`);
  const bgDir = path.join(stageDir, '.background');
  const bgSrc = path.join(rootDir, 'build', 'mac', 'dmg-background.png');
  const destApp = path.join(stageDir, `${KOREAN_APP_NAME}.app`);
  const rwDmgPath = path.join(releaseDir, `.rw-${target.dmgName}`);
  const dmgPath = path.join(releaseDir, target.dmgName);

  signMacAppBundle(srcApp);

  fs.rmSync(stageDir, { recursive: true, force: true });
  fs.rmSync(rwDmgPath, { force: true });
  fs.rmSync(dmgPath, { force: true });

  fs.mkdirSync(bgDir, { recursive: true });
  fs.copyFileSync(bgSrc, path.join(bgDir, 'background.png'));
  run('ditto', [srcApp, destApp]);
  fs.symlinkSync('/Applications', path.join(stageDir, 'Applications'));

  console.log(`\n[dmg] Creating styled ${target.dmgName} with ${KOREAN_APP_NAME}.app...`);
  run('hdiutil', [
    'create',
    '-volname',
    KOREAN_APP_NAME,
    '-srcfolder',
    stageDir,
    '-ov',
    '-format',
    'UDRW',
    rwDmgPath,
  ]);
  fs.rmSync(stageDir, { recursive: true, force: true });

  const attachResult = spawnSync(
    'hdiutil',
    ['attach', '-readwrite', '-noverify', '-noautoopen', rwDmgPath],
    { cwd: rootDir, encoding: 'utf8' }
  );
  if (attachResult.status !== 0) {
    throw new Error(`hdiutil attach failed: ${attachResult.stderr}`);
  }
  const mountMatch = attachResult.stdout.match(/(\/Volumes\/[^\n\r]+)/);
  const mountPoint = mountMatch ? mountMatch[1].trim() : `/Volumes/${KOREAN_APP_NAME}`;
  const diskName = path.basename(mountPoint);

  try {
    const appleScript = `
tell application "Finder"
  tell disk "${diskName}"
    open
    set current view of container window to icon view
    set toolbar visible of container window to false
    set statusbar visible of container window to false
    set the bounds of container window to {200, 120, 860, 548}
    set viewOptions to the icon view options of container window
    set arrangement of viewOptions to not arranged
    set icon size of viewOptions to 112
    set text size of viewOptions to 12
    set background picture of viewOptions to file ".background:background.png"
    set position of item "${KOREAN_APP_NAME}.app" of container window to {185, 170}
    set position of item "Applications" of container window to {475, 170}
    close
    open
    update without registering applications
    delay 2
    close
  end tell
end tell
`;
    const osa = spawnSync('osascript', ['-e', appleScript], { cwd: rootDir, encoding: 'utf8' });
    if (osa.status !== 0) {
      console.warn(`[dmg] osascript layout warning: ${osa.stderr}`);
    }
    run('sync', []);
  } finally {
    spawnSync('hdiutil', ['detach', mountPoint, '-force'], { cwd: rootDir });
  }

  run('hdiutil', [
    'convert',
    rwDmgPath,
    '-format',
    'UDZO',
    '-imagekey',
    'zlib-level=9',
    '-o',
    dmgPath,
  ]);
  fs.rmSync(rwDmgPath, { force: true });

  notarizeAndStapleDmg(dmgPath);
}

function run(cmd, args, extraEnv = {}) {
  const result = spawnSync(cmd, args, {
    cwd: rootDir,
    stdio: 'inherit',
    env: { ...process.env, ...extraEnv },
  });
  if (result.status !== 0) {
    throw new Error(`Command failed (${result.status}): ${cmd} ${args.join(' ')}`);
  }
}

function clearFfmpegBinaries() {
  for (const name of ['ffmpeg', 'ffmpeg.exe']) {
    const p = path.join(ffmpegStaticDir, name);
    if (fs.existsSync(p)) {
      fs.rmSync(p, { force: true });
    }
  }
}

function getCachedBinaryPath(platform, arch, binaryName) {
  return path.join(ffmpegCacheDir, `${platform}-${arch}`, binaryName);
}

function seedHostBinaryToCache() {
  const hostBinaryName = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
  const existing = path.join(ffmpegStaticDir, hostBinaryName);
  const cached = getCachedBinaryPath(process.platform, process.arch, hostBinaryName);
  if (fs.existsSync(existing) && !fs.existsSync(cached)) {
    fs.mkdirSync(path.dirname(cached), { recursive: true });
    fs.copyFileSync(existing, cached);
  }
}

function ensureFfmpegCached(platform, arch, binaryName) {
  const cached = getCachedBinaryPath(platform, arch, binaryName);
  if (fs.existsSync(cached)) {
    return cached;
  }

  console.log(`\n[ffmpeg] Downloading ${platform}-${arch} (${binaryName})...`);
  clearFfmpegBinaries();
  run(process.execPath, [path.join(ffmpegStaticDir, 'install.js')], {
    npm_config_platform: platform,
    npm_config_arch: arch,
  });

  const downloaded = path.join(ffmpegStaticDir, binaryName);
  if (!fs.existsSync(downloaded)) {
    throw new Error(`Expected ffmpeg binary not found at ${downloaded}`);
  }

  fs.mkdirSync(path.dirname(cached), { recursive: true });
  fs.copyFileSync(downloaded, cached);
  return cached;
}

function activateFfmpegBinary(platform, arch, binaryName) {
  const cached = getCachedBinaryPath(platform, arch, binaryName);
  clearFfmpegBinaries();
  const dest = path.join(ffmpegStaticDir, binaryName);
  fs.copyFileSync(cached, dest);
  if (platform !== 'win32') {
    fs.chmodSync(dest, 0o755);
  }
}

function resolveSelectedTargets(argv) {
  const flags = new Set(argv);
  if (flags.has('--mac-arm64')) {
    return TARGETS.filter((t) => t.id === 'mac-arm64');
  }
  if (flags.has('--mac')) {
    return TARGETS.filter((t) => t.platform === 'darwin');
  }
  if (flags.has('--win')) {
    return TARGETS.filter((t) => t.platform === 'win32');
  }
  return TARGETS;
}

function main() {
  if (!fs.existsSync(ffmpegStaticDir)) {
    throw new Error('node_modules/ffmpeg-static is missing. Run npm install first.');
  }

  const selectedTargets = resolveSelectedTargets(process.argv.slice(2));
  const totalSteps = selectedTargets.length + 1;

  console.log(`[1/${totalSteps}] Building app (TypeScript + Vite + Electron)...`);
  run('npm', ['run', 'build']);

  seedHostBinaryToCache();
  for (const target of selectedTargets) {
    ensureFfmpegCached(target.platform, target.arch, target.binaryName);
  }

  const npxCmd = process.platform === 'win32' ? 'npx.cmd' : 'npx';
  const electronBuilderBin = path.join(
    rootDir,
    'node_modules',
    '.bin',
    process.platform === 'win32' ? 'electron-builder.cmd' : 'electron-builder'
  );
  const builderCmd = fs.existsSync(electronBuilderBin) ? electronBuilderBin : npxCmd;

  try {
    selectedTargets.forEach((target, idx) => {
      console.log(`\n[${idx + 2}/${totalSteps}] Packaging ${target.id} (${target.platform}-${target.arch})...`);
      activateFfmpegBinary(target.platform, target.arch, target.binaryName);
      const args = builderCmd === npxCmd ? ['electron-builder', ...target.builderArgs] : target.builderArgs;
      run(builderCmd, args);
      if (target.platform === 'darwin') {
        buildKoreanMacDmg(target);
      }
    });
  } finally {
    const hostBinaryName = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
    const hostCached = getCachedBinaryPath(process.platform, process.arch, hostBinaryName);
    if (fs.existsSync(hostCached)) {
      activateFfmpegBinary(process.platform, process.arch, hostBinaryName);
    }
  }

  const releaseDir = path.join(rootDir, 'release');
  console.log(`\nDone! Build artifacts in ${releaseDir}:`);
  for (const file of fs.readdirSync(releaseDir)) {
    if (file.endsWith('.dmg') || file.endsWith('.exe')) {
      console.log(` - ${file}`);
    }
  }
}

main();
