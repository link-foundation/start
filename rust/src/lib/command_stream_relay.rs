//! Relay a direct command's output while Start keeps its native exit status.

use std::io;
use std::path::Path;
use std::process::ExitStatus;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};

use crate::execution_env::ExecutionEnv;

/// Run `shell` with `shell_args` through command-stream, relaying both pipes
/// to the terminal and appending them to `log_path`.
pub fn run_command_stream(
    shell: &str,
    shell_args: Vec<&str>,
    env: ExecutionEnv,
    log_path: &Path,
) -> io::Result<ExitStatus> {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_io()
        .build()?;
    runtime.block_on(async {
        // Request pipes from command-stream while Start owns the output relay
        // and keeps the child's native exit status and foreground process group.
        let options = command_stream::RunOptions {
            mirror: false,
            capture: true,
            env: Some(env.into_iter().collect()),
            interactive: true,
            trace: false,
            ..Default::default()
        };
        let mut runner = command_stream::ProcessRunner::from_argv(shell, shell_args, options);
        runner.start().await.map_err(io::Error::other)?;
        let mut process = runner
            .child()
            .ok_or_else(|| io::Error::other("command-stream did not start a child"))?;
        let child = process.native_mut();
        let stdout = child.stdout.take();
        let stderr = child.stderr.take();
        let (status, (), ()) = tokio::join!(
            child.wait(),
            relay_command_stream_output(stdout, tokio::io::stdout(), log_path),
            relay_command_stream_output(stderr, tokio::io::stderr(), log_path),
        );
        status
    })
}

async fn relay_command_stream_output(
    pipe: Option<impl AsyncRead + Unpin>,
    mut terminal: impl AsyncWrite + Unpin,
    log_path: &Path,
) {
    let Some(mut pipe) = pipe else { return };
    let mut log = tokio::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(log_path)
        .await
        .ok();
    let mut buffer = [0; 8192];
    while let Ok(size) = pipe.read(&mut buffer).await {
        if size == 0 {
            break;
        }
        let bytes = &buffer[..size];
        let _ = terminal.write_all(bytes).await;
        let _ = terminal.flush().await;
        if let Some(log) = &mut log {
            let _ = log.write_all(bytes).await;
        }
    }
    if let Some(log) = &mut log {
        let _ = log.flush().await;
    }
}
