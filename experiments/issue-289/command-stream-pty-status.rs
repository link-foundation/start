use command_stream::terminal::{
    capture_terminal, TerminalCapture, TerminalCaptureError, TerminalCaptureOptions,
};
use std::os::unix::process::ExitStatusExt;
use std::process::Command;
use std::time::Duration;

fn capture(script: &str) -> Result<TerminalCapture, TerminalCaptureError> {
    capture_terminal(TerminalCaptureOptions {
        file: "/bin/sh".into(),
        args: vec!["-c".into(), script.into()],
        recording: false,
        timeout: Some(Duration::from_secs(2)),
        ..Default::default()
    })
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let script = "kill -TERM $$";
    let native = Command::new("/bin/sh").args(["-c", script]).status()?;
    let terminated = capture(script)?;
    let exited = capture("exit 1")?;
    assert_eq!(native.signal(), Some(15));
    assert_eq!(terminated.signal_number, native.signal());
    assert_eq!(terminated.exit_code, 1);
    assert_eq!(exited.exit_code, 1);
    assert_eq!(exited.signal_number, None);
    println!("native signal: {:?}", native.signal());
    println!(
        "capture exit: {}, numeric signal: {:?}, signal description: {:?}",
        terminated.exit_code, terminated.signal_number, terminated.signal
    );
    println!(
        "ordinary exit: {}, numeric signal: {:?}",
        exited.exit_code, exited.signal_number
    );
    Ok(())
}
