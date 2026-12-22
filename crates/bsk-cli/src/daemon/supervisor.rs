//! Optional Windows logon supervisor for the local daemon.
//!
//! `bsk` never registers a logon task implicitly. Users opt in with
//! `bsk daemon supervisor install`, which registers a per-user Scheduled Task
//! that launches a hidden `wscript.exe` wrapper (`supervisor.vbs`). Because
//! `wscript.exe` is a GUI-subsystem program and the wrapper starts the
//! supervisor with window style `0`, no console window is created even when
//! Windows Terminal is the default terminal application. The supervisor loop
//! starts the daemon in detached background mode with `--daemon-idle never`
//! and restarts it if it disappears.

#[cfg(any(windows, test))]
use std::path::Path;
use std::path::PathBuf;
use std::time::Duration;

#[cfg(any(windows, test))]
use anyhow::Context;
use anyhow::{Result, bail};
use serde::Serialize;

use crate::daemon::paths;

/// Per-user Scheduled Task name used for the logon supervisor.
pub const TASK_NAME: &str = "BrowserSkill Daemon";
/// Hidden launcher script stored in the bsk home.
pub const LAUNCHER_FILE_NAME: &str = "supervisor.vbs";
/// Marker written by an explicit `bsk daemon stop`; the supervisor leaves the
/// daemon stopped until the next sign-in or `bsk daemon start`.
pub const STOP_MARKER_FILE_NAME: &str = "daemon.stopped";
/// How often the hidden supervisor checks that the daemon is still running.
pub const SUPERVISOR_POLL_INTERVAL: Duration = Duration::from_secs(30);

/// State of the Windows logon supervisor task.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum TaskState {
    /// The platform has no Windows logon supervisor.
    NotSupported,
    /// No supervisor task is registered.
    Missing,
    /// A hidden `wscript` launcher managed by `bsk` is registered.
    HiddenSupervisor,
    /// A legacy task launches a console/foreground process and may show a window.
    LegacyVisible,
    /// A task exists but is not one of the forms above.
    Unknown,
}

/// Inspected Scheduled Task configuration, without contacting the daemon.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct TaskStatus {
    pub task_name: String,
    pub state: TaskState,
    pub enabled: bool,
    pub launcher_path: Option<PathBuf>,
    pub launcher_exists: bool,
}

impl TaskStatus {
    fn not_supported() -> Self {
        Self {
            task_name: TASK_NAME.to_string(),
            state: TaskState::NotSupported,
            enabled: false,
            launcher_path: None,
            launcher_exists: false,
        }
    }
}

/// Full supervisor status, including whether the daemon is currently reachable.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct SupervisorStatus {
    pub task_name: String,
    pub state: TaskState,
    pub enabled: bool,
    pub launcher_path: Option<PathBuf>,
    pub launcher_exists: bool,
    pub daemon_running: bool,
    pub daemon_pid: Option<u32>,
}

/// Return the path of the hidden launcher script for the current bsk home.
pub fn launcher_path() -> Result<PathBuf> {
    Ok(paths::bsk_home()?.join(LAUNCHER_FILE_NAME))
}

/// Record an explicit `bsk daemon stop` for the current bsk home.
#[cfg(windows)]
pub(crate) fn request_daemon_stop() -> Result<()> {
    request_daemon_stop_in(&paths::ensure_bsk_home()?)
}

#[cfg(any(windows, test))]
fn request_daemon_stop_in(home: &Path) -> Result<()> {
    std::fs::write(home.join(STOP_MARKER_FILE_NAME), b"stopped\r\n")
        .with_context(|| format!("record daemon stop in {}", home.display()))
}

/// Forget a recorded stop when the daemon is started again explicitly or on demand.
#[cfg(windows)]
pub(crate) fn clear_daemon_stop_request() -> Result<()> {
    clear_daemon_stop_in(&paths::bsk_home()?)
}

#[cfg(any(windows, test))]
fn clear_daemon_stop_in(home: &Path) -> Result<()> {
    match std::fs::remove_file(home.join(STOP_MARKER_FILE_NAME)) {
        Ok(()) => Ok(()),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(err) => Err(err).with_context(|| {
            format!(
                "clear recorded daemon stop in {}",
                home.join(STOP_MARKER_FILE_NAME).display()
            )
        }),
    }
}

#[cfg(any(windows, test))]
fn daemon_stop_requested_in(home: &Path) -> bool {
    home.join(STOP_MARKER_FILE_NAME).is_file()
}

/// Whether the installed supervisor task manages the current bsk home.
#[cfg(windows)]
pub(crate) fn manages_current_home() -> bool {
    let Ok(home) = paths::bsk_home() else {
        return false;
    };
    let Ok(task) = inspect_task() else {
        return false;
    };
    task.state == TaskState::HiddenSupervisor
        && task.launcher_path.as_deref().and_then(Path::parent) == Some(home.as_path())
}

/// Inspect the logon supervisor task without contacting the daemon.
pub fn inspect_task() -> Result<TaskStatus> {
    #[cfg(not(windows))]
    {
        Ok(TaskStatus::not_supported())
    }

    #[cfg(windows)]
    {
        let xml = query_task_xml()?;
        let current_launcher = paths::bsk_home()
            .ok()
            .map(|home| home.join(LAUNCHER_FILE_NAME));
        let enabled = xml.as_deref().is_some_and(task_enabled);
        let (state, launcher_path) = match xml.as_deref() {
            Some(xml) => (
                classify_task_xml(xml),
                task_launcher_path(xml).or(current_launcher),
            ),
            None => (TaskState::Missing, current_launcher),
        };
        let launcher_exists = launcher_path.as_ref().is_some_and(|path| path.is_file());
        Ok(TaskStatus {
            task_name: TASK_NAME.to_string(),
            state,
            enabled,
            launcher_path,
            launcher_exists,
        })
    }
}

/// Inspect the supervisor task and probe whether the daemon is reachable.
pub fn status() -> Result<SupervisorStatus> {
    let task = inspect_task()?;
    let (daemon_running, daemon_pid) = if task.state == TaskState::NotSupported {
        (false, None)
    } else {
        match crate::daemon::probe::probe(Duration::from_millis(500)) {
            Ok(crate::daemon::probe::Probe::Ready(daemon)) => (true, Some(daemon.status.pid)),
            _ => (false, None),
        }
    };
    Ok(SupervisorStatus {
        task_name: task.task_name,
        state: task.state,
        enabled: task.enabled,
        launcher_path: task.launcher_path,
        launcher_exists: task.launcher_exists,
        daemon_running,
        daemon_pid,
    })
}

/// Register the hidden per-user logon supervisor task.
pub fn install() -> Result<()> {
    #[cfg(not(windows))]
    {
        bail!("the daemon logon supervisor is only supported on Windows");
    }

    #[cfg(windows)]
    {
        install_windows()
    }
}

/// Remove the logon supervisor task, its launcher, and any daemon it left running.
pub fn uninstall() -> Result<()> {
    #[cfg(not(windows))]
    {
        bail!("the daemon logon supervisor is only supported on Windows");
    }

    #[cfg(windows)]
    {
        uninstall_windows()
    }
}

/// Internal hidden supervisor loop launched by the logon task.
pub fn run_supervisor() -> Result<()> {
    #[cfg(not(windows))]
    {
        bail!("the daemon logon supervisor is only supported on Windows");
    }

    #[cfg(windows)]
    {
        loop {
            let Ok(home) = paths::bsk_home() else {
                return Ok(());
            };
            // `uninstall` deletes the launcher; a surviving supervisor process
            // then exits instead of starting the daemon again.
            if !home.join(LAUNCHER_FILE_NAME).is_file() {
                return Ok(());
            }
            if !daemon_stop_requested_in(&home) {
                ensure_daemon_once();
            }
            std::thread::sleep(SUPERVISOR_POLL_INTERVAL);
        }
    }
}

/// Render the hidden VBS launcher used by the Scheduled Task.
#[cfg(any(windows, test))]
pub(crate) fn render_launcher_vbs(exe: &Path, bsk_home: &Path) -> Result<String> {
    let exe = exe.to_string_lossy();
    let home = bsk_home.to_string_lossy();
    let stop_file_path = bsk_home.join(STOP_MARKER_FILE_NAME);
    let stop_file = stop_file_path.to_string_lossy();
    let command_line = format!("\"{exe}\" daemon supervisor run");
    let lines = [
        "' BrowserSkill daemon logon supervisor.".to_string(),
        "' Generated by `bsk daemon supervisor install`; remove with `bsk daemon supervisor uninstall`.".to_string(),
        "Option Explicit".to_string(),
        "Dim shell, fso, env, command, stopFile".to_string(),
        "Set shell = CreateObject(\"WScript.Shell\")".to_string(),
        "Set fso = CreateObject(\"Scripting.FileSystemObject\")".to_string(),
        format!("env(\"BSK_HOME\") = {}", vbs_string(&home)?),
        format!("command = {}", vbs_string(&command_line)?),
        format!("stopFile = {}", vbs_string(&stop_file)?),
        "' A new logon clears an explicit stop from the previous session.".to_string(),
        "If fso.FileExists(stopFile) Then fso.DeleteFile stopFile, True".to_string(),
        "Do".to_string(),
        "    If Not fso.FileExists(WScript.ScriptFullName) Then WScript.Quit".to_string(),
        "    shell.Run command, 0, True".to_string(),
        "    WScript.Sleep 5000".to_string(),
        "Loop".to_string(),
    ];
    Ok(format!("{}\r\n", lines.join("\r\n")))
}

/// Render the Scheduled Task XML for the hidden logon supervisor.
#[cfg(any(windows, test))]
pub(crate) fn render_task_xml(launcher: &Path, user: &str) -> String {
    let arguments = format!("//B //Nologo \"{}\"", launcher.display());
    format!(
        "<?xml version=\"1.0\" encoding=\"UTF-16\"?>\r\n\
<Task version=\"1.2\" xmlns=\"http://schemas.microsoft.com/windows/2004/02/mit/task\">\r\n\
  <RegistrationInfo>\r\n\
    <Description>BrowserSkill daemon logon supervisor (hidden; managed by `bsk daemon supervisor`).</Description>\r\n\
    <URI>\\{task_name}</URI>\r\n\
  </RegistrationInfo>\r\n\
  <Triggers>\r\n\
    <LogonTrigger>\r\n\
      <Enabled>true</Enabled>\r\n\
      <UserId>{user}</UserId>\r\n\
    </LogonTrigger>\r\n\
  </Triggers>\r\n\
  <Principals>\r\n\
    <Principal id=\"Author\">\r\n\
      <UserId>{user}</UserId>\r\n\
      <LogonType>InteractiveToken</LogonType>\r\n\
      <RunLevel>LeastPrivilege</RunLevel>\r\n\
    </Principal>\r\n\
  </Principals>\r\n\
  <Settings>\r\n\
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>\r\n\
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>\r\n\
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>\r\n\
    <AllowHardTerminate>true</AllowHardTerminate>\r\n\
    <StartWhenAvailable>false</StartWhenAvailable>\r\n\
    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>\r\n\
    <IdleSettings>\r\n\
      <StopOnIdleEnd>false</StopOnIdleEnd>\r\n\
      <RestartOnIdle>false</RestartOnIdle>\r\n\
    </IdleSettings>\r\n\
    <AllowStartOnDemand>true</AllowStartOnDemand>\r\n\
    <Enabled>true</Enabled>\r\n\
    <Hidden>false</Hidden>\r\n\
    <RunOnlyIfIdle>false</RunOnlyIfIdle>\r\n\
    <WakeToRun>false</WakeToRun>\r\n\
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>\r\n\
    <Priority>7</Priority>\r\n\
  </Settings>\r\n\
  <Actions Context=\"Author\">\r\n\
    <Exec>\r\n\
      <Command>wscript.exe</Command>\r\n\
      <Arguments>{arguments}</Arguments>\r\n\
    </Exec>\r\n\
  </Actions>\r\n\
</Task>\r\n",
        task_name = xml_escape(TASK_NAME),
        user = xml_escape(user),
        arguments = xml_escape(&arguments),
    )
}

/// Classify a task XML document without requiring an XML parser dependency.
#[cfg(any(windows, test))]
pub(crate) fn classify_task_xml(xml: &str) -> TaskState {
    let lower = xml.to_ascii_lowercase();
    if lower.trim().is_empty() {
        return TaskState::Missing;
    }
    if lower.contains("wscript.exe") && lower.contains("supervisor.vbs") {
        return TaskState::HiddenSupervisor;
    }
    if lower.contains("powershell")
        || lower.contains("pwsh")
        || lower.contains("cmd.exe")
        || lower.contains("--foreground")
        || lower.contains("-windowstyle")
        || lower.contains("bsk.exe")
    {
        return TaskState::LegacyVisible;
    }
    TaskState::Unknown
}

/// Whether every `<Enabled>` element in the task XML is true.
#[cfg(any(windows, test))]
pub(crate) fn task_enabled(xml: &str) -> bool {
    !xml.to_ascii_lowercase()
        .contains("<enabled>false</enabled>")
}

/// Read the hidden launcher path back from a task XML document.
///
/// The task action is `wscript.exe //B //Nologo "<launcher>"`; reading it back
/// keeps `status`, `doctor`, and `uninstall` on the bsk home the task was
/// installed with, even when `BSK_HOME` in the current shell differs.
#[cfg(any(windows, test))]
pub(crate) fn task_launcher_path(xml: &str) -> Option<PathBuf> {
    let lower = xml.to_ascii_lowercase();
    let start = lower.find("<arguments>")? + "<arguments>".len();
    let end = lower[start..].find("</arguments>")? + start;
    let arguments = xml_unescape(&xml[start..end]);
    let lower_arguments = arguments.to_ascii_lowercase();
    let name = lower_arguments.find(LAUNCHER_FILE_NAME)?;
    let open = arguments[..name].rfind('"')?;
    let close = arguments[name..].find('"')? + name;
    Some(PathBuf::from(&arguments[open + 1..close]))
}

#[cfg(any(windows, test))]
fn xml_unescape(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    let mut rest = value;
    while let Some(index) = rest.find('&') {
        out.push_str(&rest[..index]);
        rest = &rest[index..];
        let Some(end) = rest.find(';') else {
            out.push('&');
            rest = &rest[1..];
            continue;
        };
        let decoded = match &rest[1..end] {
            "amp" => Some('&'),
            "lt" => Some('<'),
            "gt" => Some('>'),
            "quot" => Some('"'),
            "apos" => Some('\''),
            _ => None,
        };
        if let Some(ch) = decoded {
            out.push(ch);
            rest = &rest[end + 1..];
        } else {
            out.push('&');
            rest = &rest[1..];
        }
    }
    out.push_str(rest);
    out
}

/// Encode text as UTF-16LE with a BOM, the encoding Windows Task Scheduler XML and WSH accept.
#[cfg(any(windows, test))]
pub(crate) fn encode_utf16le_bom(text: &str) -> Vec<u8> {
    let mut bytes = Vec::with_capacity(2 + text.len() * 2);
    bytes.extend_from_slice(&[0xFF, 0xFE]);
    for unit in text.encode_utf16() {
        bytes.extend_from_slice(&unit.to_le_bytes());
    }
    bytes
}

/// Decode `schtasks` output, which may be UTF-16LE on Windows even without a BOM.
#[cfg(any(windows, test))]
pub(crate) fn decode_schtasks_output(bytes: &[u8]) -> String {
    if let Some(rest) = bytes.strip_prefix(&[0xFF, 0xFE]) {
        return decode_utf16le(rest);
    }
    if let Some(rest) = bytes.strip_prefix(&[0xFE, 0xFF]) {
        let units: Vec<u16> = rest
            .as_chunks::<2>()
            .0
            .iter()
            .map(|pair| u16::from_be_bytes(*pair))
            .collect();
        return String::from_utf16_lossy(&units);
    }
    // Windows console tools may emit UTF-16LE without a BOM when redirected.
    let odd_nuls = bytes
        .iter()
        .skip(1)
        .step_by(2)
        .filter(|&&byte| byte == 0)
        .count();
    if bytes.len() >= 4 && odd_nuls > bytes.len() / 4 {
        return decode_utf16le(bytes);
    }
    String::from_utf8_lossy(bytes).into_owned()
}

#[cfg(any(windows, test))]
fn decode_utf16le(bytes: &[u8]) -> String {
    let units: Vec<u16> = bytes
        .as_chunks::<2>()
        .0
        .iter()
        .map(|pair| u16::from_le_bytes(*pair))
        .collect();
    String::from_utf16_lossy(&units)
}

#[cfg(any(windows, test))]
fn vbs_string(value: &str) -> Result<String> {
    anyhow::ensure!(
        !value.contains(['\r', '\n']),
        "path or command contains a newline"
    );
    Ok(format!("\"{}\"", value.replace('"', "\"\"")))
}

#[cfg(any(windows, test))]
fn xml_escape(value: &str) -> String {
    let mut escaped = String::with_capacity(value.len());
    for ch in value.chars() {
        match ch {
            '&' => escaped.push_str("&amp;"),
            '<' => escaped.push_str("&lt;"),
            '>' => escaped.push_str("&gt;"),
            '"' => escaped.push_str("&quot;"),
            '\'' => escaped.push_str("&apos;"),
            _ => escaped.push(ch),
        }
    }
    escaped
}

#[cfg(windows)]
fn install_windows() -> Result<()> {
    use std::ffi::OsStr;
    use std::io::Write;

    let exe = std::env::current_exe().context("locate bsk executable")?;
    let home = paths::ensure_bsk_home()?;
    let launcher = home.join(LAUNCHER_FILE_NAME);
    let previous = query_task_xml()
        .ok()
        .flatten()
        .map(|xml| classify_task_xml(&xml));

    let launcher_text = render_launcher_vbs(&exe, &home)?;
    std::fs::write(&launcher, encode_utf16le_bom(&launcher_text))
        .with_context(|| format!("write hidden supervisor launcher {}", launcher.display()))?;

    let xml = render_task_xml(&launcher, &current_user()?);
    let mut temp = tempfile::Builder::new()
        .prefix("bsk-supervisor-")
        .suffix(".xml")
        .tempfile()
        .context("create temporary Scheduled Task XML")?;
    temp.write_all(&encode_utf16le_bom(&xml))
        .context("write Scheduled Task XML")?;
    temp.flush().context("flush Scheduled Task XML")?;
    let xml_path = temp.into_temp_path();

    // Replacing a legacy task that is currently running would leave its
    // visible console window behind; end it before installing the replacement.
    let _ = run_schtasks(&[OsStr::new("/End"), OsStr::new("/TN"), OsStr::new(TASK_NAME)]);

    let create = run_schtasks(&[
        OsStr::new("/Create"),
        OsStr::new("/TN"),
        OsStr::new(TASK_NAME),
        OsStr::new("/XML"),
        xml_path.as_os_str(),
        OsStr::new("/F"),
    ])?;
    ensure_schtasks_success(create, "register logon supervisor task")?;

    println!("Registered hidden logon supervisor task `{TASK_NAME}` for the current user.");
    if previous == Some(TaskState::LegacyVisible) {
        println!("Replaced the previous visible-console task.");
    }
    println!("  launcher: {}", launcher.display());
    println!(
        "  The task starts the daemon in the background at sign-in and keeps it running without a console window."
    );
    println!("  Disable it with `bsk daemon supervisor uninstall`.");

    match run_schtasks(&[OsStr::new("/Run"), OsStr::new("/TN"), OsStr::new(TASK_NAME)]) {
        Ok(output) if output.status.success() => {}
        Ok(output) => eprintln!(
            "warning: the task was registered but could not be started now: {}",
            schtasks_error(&output)
        ),
        Err(err) => {
            eprintln!("warning: the task was registered but could not be started now: {err:#}")
        }
    }
    Ok(())
}

#[cfg(windows)]
fn uninstall_windows() -> Result<()> {
    use std::ffi::OsStr;

    let task_xml = query_task_xml()?;
    let had_task = task_xml.is_some();
    let state = task_xml.as_deref().map(classify_task_xml);
    let task_launcher = task_xml.as_deref().and_then(task_launcher_path);
    let launcher = task_launcher.clone().or_else(|| launcher_path().ok());
    let home = launcher
        .as_deref()
        .and_then(Path::parent)
        .map(Path::to_path_buf);

    if had_task {
        // A surviving `bsk daemon supervisor run` child must not start the
        // daemon again after this command stops it, and a hidden launcher that
        // is still present must be told about the stop before the task ends.
        if task_launcher.is_some() || state == Some(TaskState::HiddenSupervisor) {
            if let Some(home) = &home {
                request_daemon_stop_in(home)?;
            }
        }
        match run_schtasks(&[OsStr::new("/End"), OsStr::new("/TN"), OsStr::new(TASK_NAME)]) {
            Ok(output) if output.status.success() => {}
            Ok(output) => eprintln!(
                "warning: could not end logon supervisor task `{TASK_NAME}`: {}; removing it anyway",
                schtasks_error(&output)
            ),
            Err(err) => eprintln!(
                "warning: could not run schtasks /End for `{TASK_NAME}`: {err:#}; removing it anyway"
            ),
        }
        let delete = run_schtasks(&[
            OsStr::new("/Delete"),
            OsStr::new("/TN"),
            OsStr::new(TASK_NAME),
            OsStr::new("/F"),
        ])?;
        ensure_schtasks_success(delete, "remove logon supervisor task")?;
        println!("Removed logon supervisor task `{TASK_NAME}`.");
    } else {
        println!("Logon supervisor task `{TASK_NAME}` was not installed.");
    }

    if let Some(launcher) = &launcher {
        if launcher.exists() {
            match std::fs::remove_file(launcher) {
                Ok(()) => println!("Removed hidden launcher {}.", launcher.display()),
                Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
                Err(err) => {
                    eprintln!(
                        "warning: could not remove hidden launcher {}: {err}",
                        launcher.display()
                    );
                }
            }
        }
    }

    if had_task && let Some(home) = &home {
        match stop_daemon_in_home(home) {
            Ok(true) => println!("Stopped the daemon in {}.", home.display()),
            Ok(false) => {}
            Err(err) => eprintln!(
                "warning: could not stop the daemon in {}: {err:#}; run `bsk daemon stop` with BSK_HOME set to that directory manually",
                home.display()
            ),
        }
    }
    Ok(())
}

/// Stop the daemon belonging to a bsk home other than the current shell's.
#[cfg(windows)]
fn stop_daemon_in_home(home: &Path) -> Result<bool> {
    /// Set `BSK_HOME` for the duration of one stop command.
    struct HomeEnvGuard {
        previous: Option<std::ffi::OsString>,
    }

    impl HomeEnvGuard {
        fn set(home: &Path) -> Self {
            let previous = std::env::var_os(paths::BSK_HOME_ENV);
            // SAFETY: `bsk daemon supervisor uninstall` is a single-threaded
            // CLI command; no other thread reads the environment here.
            unsafe {
                std::env::set_var(paths::BSK_HOME_ENV, home);
            }
            Self { previous }
        }
    }

    impl Drop for HomeEnvGuard {
        fn drop(&mut self) {
            // SAFETY: same single-threaded command as `set` above.
            unsafe {
                match self.previous.take() {
                    Some(value) => std::env::set_var(paths::BSK_HOME_ENV, value),
                    None => std::env::remove_var(paths::BSK_HOME_ENV),
                }
            }
        }
    }

    let _guard = HomeEnvGuard::set(home);
    crate::daemon::start::stop_if_running()
}

#[cfg(windows)]
fn current_user() -> Result<String> {
    let user = std::env::var("USERNAME").context("USERNAME is not set")?;
    anyhow::ensure!(!user.trim().is_empty(), "USERNAME is empty");
    Ok(match std::env::var("USERDOMAIN") {
        Ok(domain) if !domain.trim().is_empty() => format!("{domain}\\{user}"),
        _ => user,
    })
}

#[cfg(windows)]
fn query_task_xml() -> Result<Option<String>> {
    use std::ffi::OsStr;

    let output = run_schtasks(&[
        OsStr::new("/Query"),
        OsStr::new("/TN"),
        OsStr::new(TASK_NAME),
        OsStr::new("/XML"),
    ])?;
    if !output.status.success() {
        let message = schtasks_error(&output);
        if task_not_found_message(&message) {
            return Ok(None);
        }
        let message = if message.trim().is_empty() {
            format!("schtasks exited with {}", output.status)
        } else {
            message
        };
        bail!("could not query logon supervisor task `{TASK_NAME}`: {message}");
    }
    let xml = decode_schtasks_output(&output.stdout);
    Ok((!xml.trim().is_empty()).then_some(xml))
}

/// Distinguish a missing task from an access or scheduler failure.
///
/// `schtasks` reports a missing task as "cannot find" / "does not exist" and
/// otherwise leaves an actionable message; never treat every failure as absent,
/// because uninstall would then delete a launcher that a still-registered task
/// points at.
#[cfg(any(windows, test))]
fn task_not_found_message(message: &str) -> bool {
    let lower = message.to_lowercase();
    [
        "cannot find",
        "does not exist",
        "not exist",
        "no such",
        "nicht finden",
        "ne trouve pas",
        "no puede encontrar",
        "не удается найти",
        "找不到",
        "不存在",
        "見つかりません",
        "찾을 수 없습니다",
    ]
    .iter()
    .any(|needle| lower.contains(needle))
}

#[cfg(windows)]
fn run_schtasks(args: &[&std::ffi::OsStr]) -> Result<std::process::Output> {
    std::process::Command::new("schtasks.exe")
        .args(args)
        .output()
        .context("run schtasks.exe")
}

#[cfg(windows)]
fn ensure_schtasks_success(output: std::process::Output, action: &str) -> Result<()> {
    if output.status.success() {
        return Ok(());
    }
    bail!("failed to {action}: {}", schtasks_error(&output))
}

#[cfg(windows)]
fn schtasks_error(output: &std::process::Output) -> String {
    let stderr = decode_schtasks_output(&output.stderr);
    let stdout = decode_schtasks_output(&output.stdout);
    let message = if !stderr.trim().is_empty() {
        stderr
    } else {
        stdout
    };
    message.trim().to_string()
}

#[cfg(windows)]
fn ensure_daemon_once() {
    use crate::cli::daemon::{DISABLED_DAEMON_IDLE, StartArgs};
    use crate::cli::ensure_daemon::SPAWN_DEADLINE;
    use crate::daemon::probe::{PROBE_TIMEOUT, Probe};
    use std::time::Instant;

    match crate::daemon::probe::probe(PROBE_TIMEOUT) {
        Ok(Probe::Ready(_)) => {}
        Ok(Probe::Absent(_)) => {
            let args = StartArgs {
                daemon_idle: Some(DISABLED_DAEMON_IDLE),
                ..StartArgs::default()
            };
            let deadline = Instant::now() + SPAWN_DEADLINE;
            if let Err(err) = crate::daemon::start::start_background(&args, deadline) {
                log_supervisor_error(&format!("daemon start failed: {err:#}"));
            }
        }
        Err(err) => log_supervisor_error(&format!("daemon probe failed: {err:#}")),
    }
}

#[cfg(windows)]
fn log_supervisor_error(message: &str) {
    use std::io::Write;

    let Ok(home) = paths::ensure_bsk_home() else {
        return;
    };
    let path = home.join("supervisor.log");
    if std::fs::metadata(&path).is_ok_and(|meta| meta.len() > 512 * 1024) {
        return;
    }
    if let Ok(mut file) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&path)
    {
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|duration| duration.as_secs())
            .unwrap_or_default();
        let _ = writeln!(file, "{now} {message}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn launcher_uses_hidden_wscript_friendly_window_style_and_preserves_home() {
        let home = Path::new(r"C:\Users\a&b\.bsk");
        let vbs = render_launcher_vbs(Path::new(r"C:\Program Files\bsk\bsk.exe"), home).unwrap();

        assert!(vbs.contains("Set shell = CreateObject(\"WScript.Shell\")"));
        assert!(vbs.contains("env(\"BSK_HOME\") = \"C:\\Users\\a&b\\.bsk\""));
        assert!(vbs.contains(
            "command = \"\"\"C:\\Program Files\\bsk\\bsk.exe\"\" daemon supervisor run\""
        ));
        assert!(vbs.contains(&format!(
            "stopFile = \"{}\"",
            home.join(STOP_MARKER_FILE_NAME).display()
        )));
        assert!(vbs.contains("If fso.FileExists(stopFile) Then fso.DeleteFile stopFile, True"));
        assert!(vbs.contains("If Not fso.FileExists(WScript.ScriptFullName) Then WScript.Quit"));
        assert!(vbs.contains("shell.Run command, 0, True"));
        assert!(vbs.contains("WScript.Sleep 5000"));
        assert!(!vbs.to_ascii_lowercase().contains("powershell"));
        assert!(!vbs.contains("-WindowStyle"));
    }

    #[test]
    fn task_xml_launcher_path_is_read_back_from_the_action() {
        let launcher = Path::new(r"C:\Users\a&b\bsk home\supervisor.vbs");
        let xml = render_task_xml(launcher, r"DOMAIN\a&b");

        assert_eq!(task_launcher_path(&xml).as_deref(), Some(launcher));
        assert_eq!(
            task_launcher_path(
                "<Task><Actions><Exec><Command>other.exe</Command><Arguments>--flag</Arguments></Exec></Actions></Task>"
            ),
            None
        );
        assert_eq!(
            xml_unescape("a&amp;b &lt;x&gt; &quot;y&quot; &apos;z&apos;"),
            "a&b <x> \"y\" 'z'"
        );
    }

    #[test]
    fn explicit_stop_marker_round_trips() {
        let tmp = tempfile::TempDir::new().unwrap();
        let home = tmp.path().join("bsk");
        std::fs::create_dir_all(&home).unwrap();

        assert!(!daemon_stop_requested_in(&home));
        request_daemon_stop_in(&home).unwrap();
        assert!(daemon_stop_requested_in(&home));
        clear_daemon_stop_in(&home).unwrap();
        assert!(!daemon_stop_requested_in(&home));
        clear_daemon_stop_in(&home).unwrap();
    }

    #[test]
    fn only_missing_task_messages_are_treated_as_not_installed() {
        assert!(task_not_found_message(
            "ERROR: The system cannot find the file specified."
        ));
        assert!(task_not_found_message("任务不存在"));
        assert!(!task_not_found_message("ERROR: Access is denied."));
        assert!(!task_not_found_message("错误: 拒绝访问。"));
    }

    #[test]
    fn launcher_rejects_newlines_and_escapes_quotes() {
        assert!(render_launcher_vbs(Path::new("a\nb"), Path::new("c")).is_err());
        let vbs = render_launcher_vbs(Path::new(r#"C:\odd"name\bsk.exe"#), Path::new("c")).unwrap();
        assert!(vbs.contains(r#""C:\odd""name\bsk.exe""#), "{vbs}");
    }

    #[test]
    fn task_xml_uses_gui_wscript_action_and_escapes_paths() {
        let xml = render_task_xml(
            Path::new(r"C:\Users\a&b\.bsk\supervisor.vbs"),
            r"DOMAIN\a&b",
        );

        assert!(xml.contains("<Command>wscript.exe</Command>"));
        assert!(xml.contains("supervisor.vbs"));
        assert!(xml.contains("<LogonTrigger>"));
        assert!(xml.contains("<LogonType>InteractiveToken</LogonType>"));
        assert!(xml.contains("C:\\Users\\a&amp;b\\.bsk\\supervisor.vbs"));
        assert!(xml.contains("DOMAIN\\a&amp;b"));
        assert!(xml.contains("<ExecutionTimeLimit>PT0S</ExecutionTimeLimit>"));
        assert!(!xml.to_ascii_lowercase().contains("powershell"));
        assert!(!xml.contains("-WindowStyle"));
        assert!(!xml.contains("--foreground"));
        assert_eq!(classify_task_xml(&xml), TaskState::HiddenSupervisor);
        assert!(task_enabled(&xml));
    }

    #[test]
    fn legacy_foreground_task_is_recognized_as_visible() {
        let legacy = r#"<Task><Triggers><LogonTrigger><UserId>PC\user</UserId></LogonTrigger></Triggers>
<Actions><Exec><Command>powershell.exe</Command><Arguments>-NoProfile -NonInteractive -WindowStyle Hidden -Command "$env:BSK_HOME='x'; while ($true) { &amp; 'bsk.exe' daemon start --foreground --daemon-idle 8760h; Start-Sleep -Seconds 5 }"</Arguments></Exec></Actions></Task>"#;
        assert_eq!(classify_task_xml(legacy), TaskState::LegacyVisible);

        let direct = r#"<Task><Actions><Exec><Command>C:\bin\bsk.exe</Command><Arguments>daemon start</Arguments></Exec></Actions></Task>"#;
        assert_eq!(classify_task_xml(direct), TaskState::LegacyVisible);
    }

    #[test]
    fn task_classification_handles_missing_and_unknown_tasks() {
        assert_eq!(classify_task_xml(""), TaskState::Missing);
        assert_eq!(classify_task_xml("   "), TaskState::Missing);
        assert_eq!(
            classify_task_xml(
                "<Task><Actions><Exec><Command>other.exe</Command></Exec></Actions></Task>"
            ),
            TaskState::Unknown
        );
        assert!(!task_enabled(
            "<Settings><Enabled>false</Enabled></Settings>"
        ));
        assert!(task_enabled("<Settings><Enabled>true</Enabled></Settings>"));
    }

    #[test]
    fn utf16_encoding_round_trips_and_schtasks_output_decodes() {
        let text = "任务 BrowserSkill";
        let encoded = encode_utf16le_bom(text);
        assert_eq!(&encoded[..2], &[0xFF, 0xFE]);
        assert_eq!(decode_schtasks_output(&encoded), text);

        let no_bom = encode_utf16le_bom(text)[2..].to_vec();
        assert_eq!(decode_schtasks_output(&no_bom), text);
        assert_eq!(decode_schtasks_output(b"plain ascii"), "plain ascii");
    }

    #[cfg(not(windows))]
    #[test]
    fn non_windows_reports_not_supported_and_refuses_install() {
        let status = inspect_task().unwrap();
        assert_eq!(status.state, TaskState::NotSupported);
        assert!(!status.enabled);
        assert!(status.launcher_path.is_none());
        let install = install().unwrap_err();
        assert!(install.to_string().contains("only supported on Windows"));
        let uninstall = uninstall().unwrap_err();
        assert!(uninstall.to_string().contains("only supported on Windows"));
        let run = run_supervisor().unwrap_err();
        assert!(run.to_string().contains("only supported on Windows"));
    }
}
