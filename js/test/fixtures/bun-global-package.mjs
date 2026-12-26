import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export function installGlobalPackage(directory) {
  const packageDir = path.join(directory, 'package');
  const bunDir = path.join(directory, 'bun');
  const binDir = path.join(bunDir, 'bin');
  fs.mkdirSync(packageDir, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(
    path.join(packageDir, 'package.json'),
    JSON.stringify({
      name: '@start-fixture/lino-discovery',
      version: '1.0.0',
      repository: 'https://github.com/example/tool.js',
      bin: { 'start-package-probe': 'cli.js' },
    })
  );
  fs.writeFileSync(
    path.join(packageDir, 'cli.js'),
    '#!/usr/bin/env bun\nprocess.exitCode = 17;\n',
    { mode: 0o700 }
  );
  const env = {
    ...process.env,
    HOME: directory,
    USERPROFILE: directory,
    PATH: [binDir, process.env.PATH].join(path.delimiter),
    BUN_INSTALL: bunDir,
    BUN_INSTALL_BIN: binDir,
    BUN_INSTALL_CACHE_DIR: path.join(bunDir, 'cache'),
    BUN_INSTALL_GLOBAL_DIR: path.join(bunDir, 'install', 'global'),
    BUN_INSTALL_GLOBAL_STORE: '0',
  };
  const run = (args) => {
    const result = spawnSync(process.execPath, args, {
      cwd: directory,
      env,
      encoding: 'utf8',
    });
    if (result.error) {
      throw result.error;
    }
    if (
      result.status !== 0 ||
      result.stderr.includes('add the global bin folder')
    ) {
      throw new Error(`Bun fixture setup failed: ${result.stderr}`);
    }
    process.stderr.write(result.stderr);
  };
  run([
    'pm',
    'pack',
    '--cwd',
    packageDir,
    '--destination',
    directory,
    '--ignore-scripts',
  ]);
  run([
    'add',
    '--global',
    '--ignore-scripts',
    path.join(directory, 'start-fixture-lino-discovery-1.0.0.tgz'),
  ]);

  if (process.platform !== 'win32') {
    // On Unix, mirror Bun's Windows relative target encoding to cover the
    // sidecar reader locally. Windows uses the files installed by Bun above.
    const alias = path.join(binDir, 'start-package-probe.exe');
    const command = path.relative(
      fs.realpathSync(bunDir),
      fs.realpathSync(path.join(binDir, 'start-package-probe'))
    );
    fs.writeFileSync(alias, '', { mode: 0o700 });
    const target = Buffer.from(`${command}"\0`, 'utf16le');
    const launcher = Buffer.from('bun ', 'utf16le');
    const trailer = Buffer.alloc(10);
    trailer.writeUInt32LE(target.length - 4, 0);
    trailer.writeUInt32LE(launcher.length, 4);
    trailer.writeUInt16LE((2739 << 4) | 5, 8);
    fs.writeFileSync(
      path.join(binDir, 'start-package-probe.bunx'),
      Buffer.concat([target, launcher, trailer])
    );
  }
  return binDir;
}

if (import.meta.main) {
  process.stdout.write(installGlobalPackage(process.argv[2]));
}
