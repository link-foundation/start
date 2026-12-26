import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { Linter } from 'eslint';
import config from '../eslint.config.mjs';

const lint = (text) =>
  new Linter()
    .verify(text, [...config, { rules: { 'prettier/prettier': 'off' } }])
    .filter((message) => message.ruleId === 'resources/ownership')
    .map((message) => message.messageId);

describe('resource ownership guards', () => {
  it('checks the actual binding, including shadowed names and cleanup outside finally', () => {
    expect(
      lint(
        'const fd = fs.openSync(path); try { work(); } finally { const fd = 1; fs.closeSync(fd); }'
      )
    ).toEqual(['openSync']);
    expect(lint('const fd = openSync(path); work(); closeSync(fd);')).toEqual([
      'openSync',
    ]);
    expect(
      lint(
        'const fd = openSync(path); try { work(); } finally { closeSync(fd); }'
      )
    ).toEqual([]);
    expect(lint('fs.closeSync(fs.openSync(file));')).toEqual([]);
    expect(
      lint(
        'function sink() { let fd = openSync(path); return { close(){ const owned = fd; fd = undefined; closeSync(owned); } }; }'
      )
    ).toEqual([]);
    expect(
      lint(
        'function sink() { const fd = openSync(path); return { close(){ closeSync(fd); } }; }'
      )
    ).toEqual([]);
  });

  it('rejects unowned intervals and children, including ones merely unreferenced', () => {
    expect(lint('setInterval(tick, 3); Bun.spawn(argv);')).toEqual([
      'setInterval',
      'spawn',
    ]);
    expect(lint('const child = spawn(cmd); child.unref();')).toEqual(['spawn']);
    expect(
      lint(
        'const timer = setInterval(tick, 3); try { work(); } finally { clearInterval(timer); }'
      )
    ).toEqual([]);
    expect(
      lint('const child = spawn(cmd); child.once("close", done);')
    ).toEqual([]);
    expect(lint('const child = Bun.spawn(argv); await child.exited;')).toEqual(
      []
    );
    expect(lint('function launch() { return spawn(cmd); }')).toEqual([]);
    expect(
      lint('const child = spawn(cmd, [], { detached: true }); child.unref();')
    ).toEqual([]);
  });

  it('requires cleanup for async files, aliased imports and abort handlers', () => {
    expect(
      lint(
        "import { openSync as acquire } from 'node:fs'; const fd = acquire(file);"
      )
    ).toEqual(['openSync']);
    expect(lint('const f = await fs.promises.open(file);')).toEqual(['open']);
    expect(
      lint(
        'const f = await fs.promises.open(file); try { work() } finally { await f.close() }'
      )
    ).toEqual([]);
    expect(lint("signal.addEventListener('abort', () => stop());")).toEqual([
      'addEventListener',
    ]);
    expect(
      lint(
        "function run(signal, stop) { signal.addEventListener('abort', stop); try { work() } finally { other.removeEventListener('abort', stop) } }"
      )
    ).toEqual(['addEventListener']);
    expect(
      lint(
        "function run(signal, stop) { signal.addEventListener('abort', stop); try { work() } finally { signal.removeEventListener('abort', stop) } }"
      )
    ).toEqual([]);
  });

  it('keeps Rust resource checks enabled in the Cargo package', () => {
    const read = (name) =>
      readFileSync(new URL(`../../rust/${name}`, import.meta.url), 'utf8');
    const lints = read('Cargo.toml').split('[lints.clippy]')[1]?.split('[')[0];
    for (const rule of [
      'zombie_processes',
      'mem_forget',
      'let_underscore_future',
      'disallowed_methods',
    ]) {
      expect(lints).toContain(`${rule} = "deny"`);
    }
    const methods = read('clippy.toml');
    for (const type of ['boxed::Box', 'vec::Vec', 'string::String']) {
      expect(methods).toContain(`"std::${type}::leak"`);
    }
  });
});
