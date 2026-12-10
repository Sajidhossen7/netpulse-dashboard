const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const projectRoot = path.resolve(__dirname, '..');
const outputExe = path.join(projectRoot, 'NetPulse.exe');

/**
 * Patch a Windows PE32+ executable's Subsystem field from Console (3) to Windows GUI (2)
 * so double-clicking NetPulse.exe launches silently without a black cmd window.
 */
function patchWindowsGuiSubsystem(exePath) {
  const buf = fs.readFileSync(exePath);

  if (buf.readUInt16LE(0) !== 0x5a4d) {
    throw new Error('Output file is not a valid Windows PE executable (missing MZ header).');
  }

  const peOffset = buf.readUInt32LE(0x3c);
  if (buf.toString('ascii', peOffset, peOffset + 4) !== 'PE\0\0') {
    throw new Error('Invalid PE header signature.');
  }

  const optionalHeaderOffset = peOffset + 24;
  const magic = buf.readUInt16LE(optionalHeaderOffset);
  if (magic !== 0x020b && magic !== 0x010b) {
    throw new Error(`Unsupported PE Optional Header magic: 0x${magic.toString(16)}`);
  }

  // Subsystem field is at OptionalHeader + 68 (0x44) for both PE32 and PE32+
  const subsystemOffset = optionalHeaderOffset + 68;
  const currentSubsystem = buf.readUInt16LE(subsystemOffset);

  if (currentSubsystem === 2) {
    console.log('PE Subsystem is already Windows GUI (2).');
    return;
  }

  if (currentSubsystem !== 3) {
    throw new Error(`Unexpected PE Subsystem value: ${currentSubsystem}`);
  }

  buf.writeUInt16LE(2, subsystemOffset);
  fs.writeFileSync(exePath, buf);
  console.log('Patched NetPulse.exe PE Subsystem: Console (3) -> Windows GUI (2) [no console window].');
}

function main() {
  const pkgCli = path.join(projectRoot, 'node_modules', '@yao-pkg', 'pkg', 'lib-es5', 'bin.js');

  console.log('Building NetPulse.exe via @yao-pkg/pkg...');
  execFileSync(
    process.execPath,
    [pkgCli, '.', '--targets', 'node18-win-x64', '--output', 'NetPulse.exe'],
    {
      cwd: projectRoot,
      stdio: 'inherit',
    }
  );

  patchWindowsGuiSubsystem(outputExe);

  const stats = fs.statSync(outputExe);
  const sizeMB = (stats.size / (1024 * 1024)).toFixed(2);
  console.log(`\nBuild complete: ${outputExe} (${sizeMB} MB)`);
}

main();
