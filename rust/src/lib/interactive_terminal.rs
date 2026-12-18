//! Relay an attached Unix terminal while retaining an alternate-screen frame.
use std::path::PathBuf;

#[cfg_attr(not(unix), allow(dead_code))]
pub struct FrameLog {
    pub(crate) path: PathBuf,
    pub(crate) offset: u64,
    pub(crate) pipe_completion: Option<PipeCompletion>,
}

#[cfg_attr(not(unix), allow(dead_code))]
pub(crate) struct PipeCompletion {
    pub(crate) exit_file: PathBuf,
    pub(crate) drained_file: PathBuf,
}

#[cfg(unix)]
mod unix {
    use super::{FrameLog, PipeCompletion};
    use std::fs::{File, OpenOptions};
    use std::io::{self, Read, Seek, SeekFrom, Write};
    use std::num::NonZeroU16;
    use std::os::fd::{AsRawFd, FromRawFd};
    use std::os::unix::process::CommandExt;
    use std::path::Path;
    use std::process::{Child, Command, ExitStatus, Stdio};
    use std::sync::atomic::{AtomicPtr, Ordering};
    use std::time::{Duration, Instant};

    const LEAVE_ALTERNATE: &[u8] = b"\x1b[?47;1047;1049l";
    const RESET: &[u8] = b"\x1b[?1;9;1000;1002;1003;1004;1005;1006;1015;1016;2004;2026l\x1b[?25h\x1b>\x1b[0m\x1b[>4;0m\x1b[=0u";
    const DOCKER_RESIZE_RETRIES: [Duration; 2] =
        [Duration::from_millis(250), Duration::from_secs(1)];
    static SAVED_MODE: AtomicPtr<libc::termios> = AtomicPtr::new(std::ptr::null_mut());

    pub(super) struct TerminalMode;

    impl TerminalMode {
        pub(super) fn save(raw: bool) -> io::Result<Self> {
            // SAFETY: tcgetattr initializes the supplied terminal attributes on success.
            let mut original = std::mem::MaybeUninit::uninit();
            if unsafe { libc::tcgetattr(libc::STDIN_FILENO, original.as_mut_ptr()) } == -1 {
                return Err(io::Error::last_os_error());
            }
            let original = unsafe { original.assume_init() };
            SAVED_MODE.store(Box::into_raw(Box::new(original)), Ordering::SeqCst);
            let saved = Self;
            if raw {
                let mut mode = original;
                // Retain output post-processing on the caller's terminal.
                unsafe { libc::cfmakeraw(&mut mode) };
                mode.c_oflag = original.c_oflag;
                if unsafe { libc::tcsetattr(libc::STDIN_FILENO, libc::TCSANOW, &mode) } == -1 {
                    return Err(io::Error::last_os_error());
                }
            }
            Ok(saved)
        }
    }

    impl Drop for TerminalMode {
        fn drop(&mut self) {
            restore_mode(false);
        }
    }

    fn restore_mode(signal: bool) {
        let saved = SAVED_MODE.swap(std::ptr::null_mut(), Ordering::SeqCst);
        if !saved.is_null() {
            // SAFETY: swapping the pointer grants sole access to the saved mode.
            unsafe {
                libc::tcsetattr(libc::STDIN_FILENO, libc::TCSANOW, saved);
                if signal {
                    libc::write(
                        libc::STDOUT_FILENO,
                        LEAVE_ALTERNATE.as_ptr().cast(),
                        LEAVE_ALTERNATE.len(),
                    );
                    libc::write(libc::STDOUT_FILENO, RESET.as_ptr().cast(), RESET.len());
                } else {
                    drop(Box::from_raw(saved));
                }
            }
        }
    }

    pub fn restore_on_signal() {
        restore_mode(true);
    }

    fn terminal_size() -> (u16, u16) {
        let mut size = libc::winsize {
            ws_row: 0,
            ws_col: 0,
            ws_xpixel: 0,
            ws_ypixel: 0,
        };
        // SAFETY: ioctl fills a correctly sized terminal-data structure.
        unsafe { libc::ioctl(libc::STDOUT_FILENO, libc::TIOCGWINSZ, &mut size) };
        (
            if size.ws_row > 0 { size.ws_row } else { 24 },
            if size.ws_col > 0 { size.ws_col } else { 80 },
        )
    }

    fn size_arg((rows, columns): (u16, u16)) -> libc::winsize {
        libc::winsize {
            ws_row: rows,
            ws_col: columns,
            ws_xpixel: 0,
            ws_ypixel: 0,
        }
    }

    pub struct TerminalChild {
        child: Child,
        master: File,
        log: Option<File>,
        frame_log: Option<FrameLog>,
        size: (u16, u16),
        retry_resize: bool,
    }

    impl TerminalChild {
        pub fn spawn(
            command: &mut Command,
            log: Option<&Path>,
            frame_log: Option<FrameLog>,
        ) -> io::Result<Self> {
            let log = log
                .map(|path| OpenOptions::new().create(true).append(true).open(path))
                .transpose()?;
            let size = terminal_size();
            let mut master = -1;
            let mut slave = -1;
            let mut dimensions = size_arg(size);
            // SAFETY: openpty returns independent, owned descriptors on success.
            if unsafe {
                libc::openpty(
                    &mut master,
                    &mut slave,
                    std::ptr::null_mut(),
                    std::ptr::null_mut(),
                    std::ptr::addr_of_mut!(dimensions),
                )
            } == -1
            {
                return Err(io::Error::last_os_error());
            }
            let (master, slave) = unsafe { (File::from_raw_fd(master), File::from_raw_fd(slave)) };
            // The master must close in the spawned command to deliver HUP/EOF.
            if unsafe { libc::fcntl(master.as_raw_fd(), libc::F_SETFD, libc::FD_CLOEXEC) } == -1 {
                return Err(io::Error::last_os_error());
            }
            command
                .stdin(slave.try_clone()?)
                .stdout(slave.try_clone()?)
                .stderr(slave);
            // SAFETY: the pre-exec hook only performs OS calls and uses fd 0,
            // which already points to the slave when this hook runs.
            unsafe {
                command.pre_exec(|| {
                    if libc::setsid() == -1
                        || libc::ioctl(libc::STDIN_FILENO, libc::TIOCSCTTY as _, 0) == -1
                    {
                        return Err(io::Error::last_os_error());
                    }
                    Ok(())
                });
            }
            let child = command.spawn();
            // Command retains its Stdio handles for subsequent spawns.
            command
                .stdin(Stdio::inherit())
                .stdout(Stdio::inherit())
                .stderr(Stdio::inherit());
            Ok(Self {
                child: child?,
                master,
                log,
                frame_log,
                size,
                retry_resize: false,
            })
        }

        pub(crate) fn with_resize_retry(mut self) -> Self {
            self.retry_resize = true;
            self
        }

        pub fn wait(mut self) -> io::Result<ExitStatus> {
            let raw = match TerminalMode::save(true) {
                Ok(raw) => raw,
                Err(error) => {
                    let _ = self.child.kill();
                    let _ = self.child.wait();
                    return Err(error);
                }
            };
            let mut terminal = io::stdout();
            let mut screen = Screen::new(self.size);
            let relay = self.relay(&mut terminal, &mut screen);
            if relay.is_err() {
                let _ = self.child.kill();
            }
            let status = self.child.wait();
            let alternate = screen.parser.screen().alternate_screen();
            if alternate {
                record_frame(&mut screen);
            }
            let reset = if alternate {
                terminal.write_all(LEAVE_ALTERNATE)
            } else {
                Ok(())
            };
            drop(raw);
            reset?;
            terminal.write_all(RESET)?;
            terminal.flush()?;
            if let Some(log) = &self.frame_log {
                if let Some(completion) = &log.pipe_completion {
                    wait_for_pane_log(completion);
                }
                let mut logged_screen = Screen::new(self.size);
                if logged_screen.read_log(&log.path, log.offset).is_ok()
                    && !logged_screen.frame.is_empty()
                {
                    screen.frame = logged_screen.frame;
                }
            }
            if !screen.frame.is_empty() {
                writeln!(terminal, "\n{}", screen.frame)?;
                terminal.flush()?;
            }
            relay.and(status)
        }

        fn relay(&mut self, terminal: &mut impl Write, screen: &mut Screen) -> io::Result<()> {
            let mut fds = [
                libc::pollfd {
                    fd: self.master.as_raw_fd(),
                    events: libc::POLLIN,
                    revents: 0,
                },
                libc::pollfd {
                    fd: libc::STDIN_FILENO,
                    events: libc::POLLIN,
                    revents: 0,
                },
            ];
            let mut bytes = [0; 8192];
            let mut resize_retry: Option<(Instant, usize)> = None;
            loop {
                let size = terminal_size();
                if size != self.size {
                    self.size = size;
                    screen.parser.set_size(nonzero(size.0), nonzero(size.1));
                    // SAFETY: the PTY master accepts the current terminal size.
                    unsafe {
                        libc::ioctl(self.master.as_raw_fd(), libc::TIOCSWINSZ, &size_arg(size))
                    };
                    if self.retry_resize {
                        resize_retry = Some((Instant::now(), 0));
                    }
                }
                if let Some((changed, attempt)) = resize_retry.filter(|(changed, attempt)| {
                    changed.elapsed() >= DOCKER_RESIZE_RETRIES[*attempt]
                }) {
                    // Docker registers for SIGWINCH after its initial resize request.
                    // The child has not been reaped while this loop is running.
                    unsafe { libc::kill(self.child.id() as libc::pid_t, libc::SIGWINCH) };
                    let next = attempt + 1;
                    resize_retry = (next < DOCKER_RESIZE_RETRIES.len()).then_some((changed, next));
                }
                // A short poll interval also handles resize across threads.
                if unsafe { libc::poll(fds.as_mut_ptr(), fds.len() as _, 100) } < 0 {
                    let error = io::Error::last_os_error();
                    if error.kind() == io::ErrorKind::Interrupted {
                        continue;
                    }
                    return Err(error);
                }
                if fds[0].revents != 0 {
                    let length = match self.master.read(&mut bytes) {
                        Ok(0) => break,
                        Ok(length) => length,
                        Err(error) if error.raw_os_error() == Some(libc::EIO) => break,
                        Err(error) => return Err(error),
                    };
                    let chunk = &bytes[..length];
                    terminal.write_all(chunk)?;
                    terminal.flush()?;
                    screen.process(chunk);
                    if let Some(Err(error)) = self.log.as_mut().map(|file| file.write_all(chunk)) {
                        eprintln!("Warning: Could not write terminal log: {error}");
                        self.log = None;
                    }
                } else if self.child.try_wait()?.is_some() {
                    break;
                }
                if fds[1].revents & libc::POLLIN != 0 {
                    // SAFETY: read writes at most the length of the live byte buffer.
                    let length =
                        unsafe { libc::read(fds[1].fd, bytes.as_mut_ptr().cast(), bytes.len()) };
                    if length > 0 {
                        self.master.write_all(&bytes[..length as usize])?;
                    } else {
                        fds[1].fd = -1;
                    }
                }
            }
            Ok(())
        }
    }

    fn wait_for_pane_log(completion: &PipeCompletion) {
        // tmux can exit with its final output still pending in the logger.
        // A detached client skips this wait because the pane may still be open.
        if completion.exit_file.exists() {
            let deadline = Instant::now() + Duration::from_secs(1);
            while !completion.drained_file.exists() && Instant::now() < deadline {
                std::thread::sleep(Duration::from_millis(10));
            }
        }
    }

    #[derive(Default)]
    struct AlternateMode {
        action: Option<char>,
        legacy: bool,
    }

    impl vte::Perform for AlternateMode {
        fn csi_dispatch(
            &mut self,
            params: &vte::Params,
            intermediates: &[u8],
            ignore: bool,
            action: char,
        ) {
            if !ignore && intermediates == b"?" && matches!(action, 'h' | 'l') {
                let standard = params.iter().any(|param| matches!(param, [1049]));
                self.legacy = !standard && params.iter().any(|param| matches!(param, [47 | 1047]));
                if standard || self.legacy {
                    self.action = Some(action);
                }
            }
        }
        fn terminated(&self) -> bool {
            self.action.is_some()
        }
    }

    struct Screen {
        parser: vt100::Parser,
        scanner: vte::Parser,
        frame: String,
    }

    impl Screen {
        fn new((rows, columns): (u16, u16)) -> Self {
            Self {
                parser: vt100::Parser::new(nonzero(rows), nonzero(columns), 0),
                scanner: vte::Parser::new(),
                frame: String::new(),
            }
        }
        fn process(&mut self, mut bytes: &[u8]) {
            while !bytes.is_empty() {
                let mut mode = AlternateMode::default();
                let count = self.scanner.advance_until_terminated(&mut mode, bytes);
                if mode.action == Some('l') {
                    self.parser.process(&bytes[..count - 1]);
                    if self.parser.screen().alternate_screen() {
                        record_frame(self);
                    }
                    self.parser.process(&bytes[count - 1..count]);
                } else {
                    self.parser.process(&bytes[..count]);
                }
                // vt100 only implements 1049. Map DEC's older alternate modes
                // in the shadow parser while forwarding the original bytes.
                if mode.legacy {
                    self.parser.process(if mode.action == Some('h') {
                        b"\x1b[?1049h"
                    } else {
                        b"\x1b[?1049l"
                    });
                }
                bytes = &bytes[count..];
            }
        }
        fn read_log(&mut self, path: &Path, offset: u64) -> io::Result<()> {
            let mut file = File::open(path)?;
            file.seek(SeekFrom::Start(offset))?;
            let mut bytes = [0; 8192];
            loop {
                let length = file.read(&mut bytes)?;
                if length == 0 {
                    break;
                }
                self.process(&bytes[..length]);
            }
            if self.parser.screen().alternate_screen() {
                record_frame(self);
            }
            Ok(())
        }
    }

    fn record_frame(screen: &mut Screen) {
        let rendered = screen.parser.screen();
        let contents = rendered.contents();
        if contents.trim().is_empty() {
            return;
        }
        let rows = contents.trim_end_matches('\n').lines().count();
        screen.frame = rendered
            .rows_formatted(0, rendered.size().1.get())
            .take(rows)
            .map(|row| format!("{}\x1b[0m", row))
            .collect::<Vec<_>>()
            .join("\n");
    }

    fn nonzero(dimension: u16) -> NonZeroU16 {
        NonZeroU16::new(dimension).unwrap_or(NonZeroU16::MIN)
    }
}

#[cfg(unix)]
pub use unix::{restore_on_signal, TerminalChild};

pub fn available() -> bool {
    use std::io::IsTerminal;
    cfg!(unix)
        && std::io::stdin().is_terminal()
        && std::io::stdout().is_terminal()
        && std::env::var("TERM").as_deref() != Ok("dumb")
}

pub(crate) fn run_with_saved_settings(
    command: &mut std::process::Command,
) -> std::io::Result<std::process::ExitStatus> {
    #[cfg(unix)]
    let _mode = if available() {
        unix::TerminalMode::save(false).ok()
    } else {
        None
    };
    command.status()
}

pub fn run(
    command: &mut std::process::Command,
    log: Option<&std::path::Path>,
    frame_log: Option<FrameLog>,
) -> std::io::Result<std::process::ExitStatus> {
    #[cfg(unix)]
    if available() {
        return TerminalChild::spawn(command, log, frame_log)?.wait();
    }
    let _ = (log, frame_log);
    command.status()
}

pub const MULTIPLEXER_CLIENT_FLAG: &str = "__start-multiplexer-client";

/// Keep the native PTY byte relay, with command-stream inheriting its slave.
pub fn run_multiplexer(
    command: &mut std::process::Command,
    frame_log: FrameLog,
    launcher: Option<&std::path::Path>,
) -> std::io::Result<std::process::ExitStatus> {
    let Some(launcher) = launcher else {
        return run(command, None, Some(frame_log));
    };
    // The helper's stderr belongs to the private PTY, not the caller.
    if crate::isolation::is_debug() {
        crate::eprintln!(
            "[command-stream] Launching {}",
            command.get_program().to_string_lossy()
        );
    }
    let mut client = std::process::Command::new(launcher);
    client
        .arg(MULTIPLEXER_CLIENT_FLAG)
        .arg(command.get_program())
        .args(command.get_args());
    for (name, value) in command.get_envs() {
        match value {
            Some(value) => client.env(name, value),
            None => client.env_remove(name),
        };
    }
    if let Some(dir) = command.get_current_dir() {
        client.current_dir(dir);
    }
    run(&mut client, None, Some(frame_log))
}

/// Invoke the real multiplexer inside a PTY already established by Start.
pub fn multiplexer_client(mut args: impl Iterator<Item = std::ffi::OsString>) -> i32 {
    use command_stream::{CommandBuilder, CommandStdio, StdinOption};

    let Some(file) = args.next() else {
        return 2;
    };
    match CommandBuilder::new(file)
        .args(args)
        .stdin(StdinOption::Inherit)
        .stdout(CommandStdio::Inherit)
        .stderr(CommandStdio::Inherit)
        .run_sync()
    {
        Ok(result) => result.code,
        Err(error) => {
            crate::eprintln!("Failed to start multiplexer: {}", error);
            1
        }
    }
}
