use command_stream::terminal::{capture_terminal, TerminalCaptureOptions};
use std::os::unix::process::ExitStatusExt;
use std::process::Command;
use std::time::Duration;

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let script = "kill -TERM $$";
    let native = Command::new("/bin/sh").args(["-c", script]).status()?;
    let capture = capture_terminal(TerminalCaptureOptions {
        file: "/bin/sh".into(),
        args: vec!["-c".into(), script.into()],
        recording: false,
        timeout: Some(Duration::from_secs(2)),
        ..Default::default()
    })?;
    assert_eq!(native.signal(), Some(15));
    assert_eq!(capture.exit_code, 1);
    assert!(capture.signal.is_some());
    println!("native signal: {:?}", native.signal());
    println!(
        "capture exit: {}, signal description: {:?}",
        capture.exit_code, capture.signal
    );
    Ok(())
}
