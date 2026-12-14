#!/usr/bin/env bash
# Observe the released Rust library with synthetic configuration in a temp dir.
set -euo pipefail

root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)"
probe="$(mktemp -d)"
trap 'rm -rf -- "$probe"' EXIT

mkdir "$probe/src" "$probe/empty" "$probe/configured"
cat > "$probe/Cargo.toml" <<'TOML'
[package]
name = "start-lino-env-probe"
version = "0.0.0"
edition = "2021"

[dependencies]
lino-arguments = "=0.5.0"
TOML

cat > "$probe/src/main.rs" <<'RUST'
use std::{env, process::Command};

fn main() {
    let before = env::var("START_LINO_ENV_PROBE").ok();
    let config = lino_arguments::make_config_from(["probe"], |builder| {
        builder.option("unrelated", "Option unrelated to the probe value", "default")
    });
    assert_eq!(config.get("unrelated"), "default");
    let output = Command::new("sh")
        .args(["-c", r#"printf '%s\n' "${START_LINO_ENV_PROBE-unset}""#])
        .output()
        .unwrap();
    assert!(output.status.success());
    let child = String::from_utf8_lossy(&output.stdout);
    println!("before config: {}; inherited by child: {}", before.as_deref().unwrap_or("unset"), child.trim());
}
RUST

printf 'START_LINO_ENV_PROBE: from-lenv\n' > "$probe/configured/.lenv"
printf 'START_LINO_ENV_PROBE=from-dotenv\n' > "$probe/configured/.env"

CARGO_BUILD_JOBS=1 CARGO_PROFILE_DEV_DEBUG=0 START_CARGO_MAX_GIB=2 \
  START_CARGO_MEMORY_GIB=2 bun "$root/scripts/bounded-cargo.mjs" build \
  --manifest-path "$probe/Cargo.toml"

binary="$root/.cargo-target/debug/start-lino-env-probe"
for directory in empty configured; do
  printf '%s: ' "$directory"
  (
    cd -- "$probe/$directory"
    env -u START_LINO_ENV_PROBE "$binary"
  )
done
