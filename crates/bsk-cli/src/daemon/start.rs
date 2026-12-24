//! Daemon entrypoints (`bsk daemon start|stop|restart`).
//!
//! The "start" path comes in two flavours:
//! * `--foreground` — run the daemon loop in the current process and
//!   inherit stdio. Used by tests and `--foreground` users.
//! * default — fork-and-detach a child copy of the same binary, wait
//!   for verified IPC readiness within the startup deadline, then return success.
//!
//! Detachment uses a hidden `BSK_DAEMONIZED=1` env handoff: when the
//! parent spawns the child it sets the env var; the child sees it on
//! startup, redirects stdio to `/dev/null`, calls `setsid` (Unix), and
//! falls through to `run_foreground`.

use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::path::Path;
use std::sync::Arc;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use anyhow::{Context, Result};
use bsk_protocol::StatusResult;
use tracing::{debug, error, info, warn};

use crate::cli::daemon::{DISABLED_DAEMON_IDLE, StartArgs};
use crate::cli::ensure_daemon::SPAWN_DEADLINE;
use crate::cli::update::state::UpdateRecord;
use crate::daemon::{
    browsers::{BROWSER_LIVENESS_TICK, BROWSER_LIVENESS_TIMEOUT, EXTENSION_CONNECT_WAIT},
    info as daemon_info, ipc, lockfile, paths,
    probe::{self, PROBE_TIMEOUT, Probe},
    sessions::StopSessionError,
    state::{DaemonState, PROTOCOL_VERSION},
    ws,
};

mod handover;
#[cfg(windows)]
mod windows;

#[cfg(windows)]
type DaemonChild = crate::windows_process::Process;
#[cfg(not(windows))]
type DaemonChild = std::process::Child;

/// Internal env-var contract: the parent sets this on the spawned child
/// to indicate "you are the daemon, detach yourself and run".
pub(crate) const DAEMONIZED_ENV: &str = "BSK_DAEMONIZED";

/// Internal env-var contract for daemon self-restart after an
/// auto-update: the outgoing daemon spawns its replacement with this set
/// to its own pid; the child waits for that pid to exit — releasing the
/// daemon lock, IPC socket, and WS port — before taking over.
pub(crate) const DAEMON_REPLACEMENT_WAIT_ENV: &str = "BSK_DAEMON_REPLACES_PID";

/// Global console verbosity forwarded from the CLI for this daemon process.
///
/// `RUST_LOG`, when set, still selects the tracing filter. Otherwise the
/// rotated daemon log keeps its `info` default and the stderr mirror follows
/// the `--quiet` / `--verbose` flags: `--quiet` silences info output, while
/// `-v` / `-vv` raise only the `bsk` target so dependency logs keep their
/// existing level.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct DaemonLogging {
    pub quiet: bool,
    pub verbose: u8,
}

impl DaemonLogging {
    /// `EnvFilter` directive for the stderr mirror when `RUST_LOG` is unset.
    ///
    /// Mirrors the `bsk`-target levels of `init_cli_tracing` while keeping
    /// the daemon's existing `info` default for dependencies.
    fn stderr_filter(self) -> &'static str {
        if self.quiet {
            "warn"
        } else {
            match self.verbose {
                0 => "info",
                1 => "info,bsk=debug",
                _ => "info,bsk=trace",
            }
        }
    }
}

/// Concrete daemon configuration resolved from CLI flags / defaults.
#[derive(Debug, Clone)]
pub struct DaemonConfig {
    pub server: Option<super::remote::ServerConfig>,
    pub local_auth: super::local_auth::LocalAuthMode,
    pub ws_port: u16,
    pub session_idle: Duration,
    pub daemon_idle: Duration,
    /// How long `session.start` polls for an extension handshake before
    /// returning `no_browser_connected`.
    pub extension_connect_wait: Duration,
    /// A heartbeat-capable browser silent for at least this long is
    /// reaped by the liveness task. Defaults to [`BROWSER_LIVENESS_TIMEOUT`].
    pub browser_liveness_timeout: Duration,
    /// How often the liveness task scans the registry. Defaults to
    /// [`BROWSER_LIVENESS_TICK`].
    pub browser_liveness_tick: Duration,
    /// Started by `bsk` as an independent background process, rather than
    /// owned by a terminal or supervisor. Only such a daemon replaces
    /// itself after installing an update.
    pub detached: bool,
    /// The daemon this one takes over from after an auto-update. It waits
    /// for that daemon to release the lock before starting to serve.
    pub replaces: Option<u32>,
}

impl DaemonConfig {
    /// Test/embed helper: a minimal config locked to `port` with
    /// generous idle timeouts. Used by integration tests that spin up
    /// a daemon via [`super::run`].
    pub fn new(port: u16) -> Self {
        Self {
            server: None,
            local_auth: Default::default(),
            ws_port: port,
            session_idle: Duration::from_secs(60 * 5),
            daemon_idle: Duration::from_secs(60 * 30),
            extension_connect_wait: EXTENSION_CONNECT_WAIT,
            browser_liveness_timeout: BROWSER_LIVENESS_TIMEOUT,
            browser_liveness_tick: BROWSER_LIVENESS_TICK,
            detached: false,
            replaces: None,
        }
    }

    pub fn with_local_auth(mut self, mode: super::local_auth::LocalAuthMode) -> Self {
        self.local_auth = mode;
        self
    }

    pub fn with_extension_connect_wait(mut self, wait: Duration) -> Self {
        self.extension_connect_wait = wait;
        self
    }

    pub fn listen_ip(&self) -> IpAddr {
        self.server
            .as_ref()
            .map_or(IpAddr::V4(Ipv4Addr::LOCALHOST), |server| server.listen)
    }

    /// Override the liveness reaper's silence threshold and scan cadence.
    /// Primarily for tests that need the reaper to act within
    /// sub-second windows instead of the production 60s/15s defaults.
    pub fn with_browser_liveness(mut self, timeout: Duration, tick: Duration) -> Self {
        self.browser_liveness_timeout = timeout;
        self.browser_liveness_tick = tick;
        self
    }
}

impl From<&StartArgs> for DaemonConfig {
    fn from(args: &StartArgs) -> Self {
        Self {
            server: None,
            local_auth: Default::default(),
            ws_port: args.resolved_port(),
            session_idle: args.resolved_session_idle(),
            daemon_idle: args.resolved_daemon_idle(),
            extension_connect_wait: EXTENSION_CONNECT_WAIT,
            browser_liveness_timeout: BROWSER_LIVENESS_TIMEOUT,
            browser_liveness_tick: BROWSER_LIVENESS_TICK,
            detached: false,
            replaces: None,
        }
    }
}

/// `bsk daemon start` entrypoint.
pub fn run_start(args: StartArgs, logging: DaemonLogging) -> Result<()> {
    let server = args.server_config()?;

    if args.foreground || server.is_some() {
        let effective = args.with_env_idle()?;
        let mut cfg = DaemonConfig::from(&effective);
        cfg.server = server;
        return run_foreground(cfg, logging);
    }

    // Detached child mode (set by parent before spawn).
    if is_daemonized_child() {
        let effective = args.with_env_idle()?;
        let mut cfg = DaemonConfig::from(&effective);
        detach_stdio()?;
        cfg.detached = true;
        cfg.replaces = replaced_daemon();
        return run_foreground(cfg, logging);
    }

    let exe = std::env::current_exe().context("locate daemon executable")?;
    start_detached(&exe, &args).map(drop)
}

/// Reuse the running daemon, or start one from `exe` and wait until it is ready.
pub(crate) fn start_detached(exe: &Path, args: &StartArgs) -> Result<daemon_info::DaemonInfo> {
    let deadline = Instant::now() + SPAWN_DEADLINE;
    if let Probe::Ready(daemon) = probe::probe(PROBE_TIMEOUT)? {
        validate_existing_start(args, &daemon.status)?;
        info!(
            pid = daemon.status.pid,
            ws_port = daemon.status.ws_port,
            "daemon already running"
        );
        return Ok(daemon.info);
    }

    start_background_at(exe, args, deadline).map(|(info, _)| info)
}

/// Whether this process can start a daemon that outlives it, as
/// [`start_owned`] does. On Windows a host Job that forbids breakaway
/// prevents that; the check starts nothing that runs. Elsewhere a daemon can
/// always detach into its own session.
pub(crate) fn check_independent_start(exe: &Path) -> Result<()> {
    #[cfg(windows)]
    {
        windows::check_breakaway(exe)
    }

    #[cfg(not(windows))]
    {
        let _ = exe;
        Ok(())
    }
}

/// Start a daemon from `exe` for `bsk update`, and wait until a daemon of
/// `version` serves `args`' port. Unlike [`start_detached`], the process is
/// this caller's: one that is not ready in time is stopped and reaped, so a
/// restart of the previous version never meets it holding the daemon lock.
pub(crate) fn start_owned(
    exe: &Path,
    args: &StartArgs,
    version: &str,
) -> Result<daemon_info::DaemonInfo> {
    let effective = args.with_env_idle()?;
    let mut child = spawn_detached_at(exe, &effective, None)?;
    let pid = child.id();
    let expected = handover::Expected {
        port: Some(effective.resolved_port()).filter(|port| *port != 0),
        version,
    };
    let daemon = handover::wait_until_serving(&mut child, pid, handover::HANDOVER_TIMEOUT, || {
        handover::observe(None, &expected)
    })?;
    disown_daemon(child);
    Ok(daemon)
}

/// Shared explicit/automatic startup, without an intermediate launcher or
/// captured pipe. The deadline limits this caller's wait, not daemon lifetime.
pub(crate) fn start_background(
    args: &StartArgs,
    deadline: Instant,
) -> Result<(daemon_info::DaemonInfo, String)> {
    let exe = std::env::current_exe().context("locate daemon executable")?;
    start_background_at(&exe, args, deadline)
}

fn start_background_at(
    exe: &Path,
    args: &StartArgs,
    deadline: Instant,
) -> Result<(daemon_info::DaemonInfo, String)> {
    let effective = args.with_env_idle()?;
    anyhow::ensure!(
        Instant::now() < deadline,
        "daemon startup deadline exceeded"
    );
    let child = spawn_detached_at(exe, &effective, None)?;
    wait_for_background(child, &effective, deadline)
}

fn wait_for_background(
    mut child: DaemonChild,
    args: &StartArgs,
    deadline: Instant,
) -> Result<(daemon_info::DaemonInfo, String)> {
    let result = probe::wait_for_ready(deadline.saturating_duration_since(Instant::now()));
    let daemon = match result {
        Ok(daemon) => daemon,
        Err(err) => {
            let exit = child.try_wait().ok().flatten();
            // A paused or delayed launcher can time out after another client
            // has already reused its daemon. Even absent discovery is not safe
            // cancellation authority: publication can race any final probe.
            disown_daemon(child);
            return Err(err.context(match exit {
                Some(status) => format!("daemon child exited during startup: {status}"),
                None => "daemon child failed to become ready".into(),
            }));
        }
    };
    // A concurrent starter may have won the daemon lock. Losing children
    // exit on that lock themselves; neither a caller error nor a snapshot of
    // another daemon authorizes killing a child that can become shared.
    disown_daemon(child);
    if let Some(port) = args.port.filter(|port| *port != 0) {
        anyhow::ensure!(
            daemon.status.ws_port == port,
            "daemon started on ws port {}, expected {port}",
            daemon.status.ws_port
        );
    }
    Ok((daemon.info, daemon.status.protocol_version))
}

// Automatic startup now makes the daemon a direct child of a business CLI.
// That CLI may keep running after an idle exit or update, so reap exited Unix
// children without making the command wait for the daemon's lifetime.
#[cfg(unix)]
fn disown_daemon(mut child: DaemonChild) {
    std::thread::spawn(move || {
        let _ = child.wait();
    });
}

#[cfg(not(unix))]
fn disown_daemon(child: DaemonChild) {
    drop(child);
}

/// `bsk daemon stop` entrypoint.
pub fn run_stop() -> Result<()> {
    stop_if_running().map(|_| ())
}

/// `bsk daemon restart` entrypoint.
///
/// Preserves the running daemon's bound WebSocket port when `--port` is not
/// explicitly specified on the restart command, so daemons started on a custom
/// or ephemeral port restart on the same port instead of falling back to the
/// default `52800`.
pub fn run_restart(args: StartArgs, logging: DaemonLogging) -> Result<()> {
    args.server_config()?;
    args.with_env_idle()?;
    let stopped_port = stop_running_and_port().context("restart failed during stop phase")?;
    let restart_args = resolve_cli_restart_args(args, stopped_port);
    run_start(restart_args, logging)
}

fn resolve_cli_restart_args(mut args: StartArgs, previous_ws_port: Option<u16>) -> StartArgs {
    if args.port.is_none() {
        args.port = previous_ws_port.filter(|&port| port != 0);
    }
    args
}

/// Stop with the same checks for explicit management and CLI self-update.
/// The return value tells the updater whether it should restart a daemon.
/// Observed replacement instances are errors, so update/restart must abort.
pub(crate) fn stop_if_running() -> Result<bool> {
    stop_running_and_port().map(|port| port.is_some())
}

fn stop_running_and_port() -> Result<Option<u16>> {
    let daemon = match probe::probe(Duration::from_secs(2))? {
        Probe::Ready(daemon) => daemon,
        Probe::Absent(None) => return Ok(None),
        Probe::Absent(Some(expected)) => {
            // A missing PID cannot authorize cleanup across namespaces. The
            // lock excludes a live daemon, including one still starting up.
            let _lock =
                lockfile::acquire().context("verify daemon is not running before cleanup")?;
            anyhow::ensure!(
                daemon_info::read()?.as_ref() == Some(&expected),
                "daemon discovery changed during stop; retry"
            );
            anyhow::ensure!(
                !lockfile::pid_alive(expected.pid),
                "could not verify daemon identity for pid {}; refusing to stop",
                expected.pid
            );
            match probe::probe(PROBE_TIMEOUT)? {
                Probe::Absent(Some(current)) if current == expected => daemon_info::remove()?,
                _ => anyhow::bail!("daemon became reachable during cleanup; retry stop"),
            }
            return Ok(None);
        }
    };
    let ws_port = daemon.status.ws_port;
    let pid = daemon.require_local_pid()?;
    send_term(pid)?;
    if wait_for_stopped(&daemon.info, Duration::from_secs(5))? {
        info!(pid, "daemon stopped");
        return Ok(Some(ws_port));
    }

    // Revalidate before escalation: a PID may have been reused, or a
    // replacement daemon may already own the endpoint.
    match probe::probe(Duration::from_secs(2))? {
        Probe::Ready(current) if current.info == daemon.info => {
            let pid = current.require_local_pid()?;
            warn!(pid, "daemon did not exit within 5s; sending KILL");
            send_kill(pid)?;
        }
        _ => anyhow::bail!("daemon identity changed while stopping; refusing to send KILL"),
    }
    anyhow::ensure!(
        wait_for_stopped(&daemon.info, Duration::from_secs(5))?,
        "daemon did not release its lock after KILL"
    );
    Ok(Some(ws_port))
}

fn wait_for_stopped(expected: &daemon_info::DaemonInfo, timeout: Duration) -> Result<bool> {
    let deadline = Instant::now() + timeout;
    loop {
        match lockfile::acquire() {
            Ok(_lock) => {
                // Normal shutdown removes its own metadata. A forced exit
                // leaves it behind; only remove that exact instance's record.
                if let Some(current) = daemon_info::read()? {
                    anyhow::ensure!(
                        &current == expected,
                        "daemon instance changed while stopping; aborting stop to preserve the replacement"
                    );
                    match probe::probe(PROBE_TIMEOUT)? {
                        Probe::Absent(Some(info)) if &info == expected => daemon_info::remove()?,
                        _ => anyhow::bail!(
                            "daemon endpoint still active after lock release; refusing cleanup"
                        ),
                    }
                }
                return Ok(true);
            }
            Err(err) if err.is::<lockfile::AlreadyLocked>() => {
                if daemon_info::read()?
                    .as_ref()
                    .is_some_and(|info| info != expected)
                {
                    // The old instance exited, but update/restart must not
                    // treat a replacement still running as a successful stop.
                    anyhow::bail!(
                        "daemon instance changed while stopping; aborting stop to preserve the replacement"
                    );
                }
            }
            Err(err) => return Err(err.context("check daemon shutdown lock")),
        }
        if Instant::now() >= deadline {
            return Ok(false);
        }
        std::thread::sleep(Duration::from_millis(50));
    }
}

/// Run the daemon in the foreground of the current process: acquire
/// the lock, bind IPC, publish `daemon.json`, and serve until shutdown.
pub fn run_foreground(cfg: DaemonConfig, logging: DaemonLogging) -> Result<()> {
    // Before any update can replace the executable (see the function).
    let _ = crate::cli::update::installed_executable();
    paths::ensure_bsk_home()?;
    let _log_guard = init_tracing(logging);
    let result = run_daemon(&cfg);
    if let Err(err) = &result {
        // Detached daemons have no stderr; keep the reason in the log.
        error!(error = %format_args!("{err:#}"), "daemon stopped with an error");
    }
    result
}

/// Serve until shutdown. After a failed auto-update handover this process
/// serves again with the lock it took back.
fn run_daemon(cfg: &DaemonConfig) -> Result<()> {
    #[cfg(windows)]
    info!(
        pid = std::process::id(),
        background = cfg.detached,
        in_job = ?crate::windows_process::current_process_in_job(),
        "Windows daemon process started"
    );
    let startup = acquire_daemon_lock(cfg.replaces).and_then(|lock| {
        info!(?lock, "daemon lock acquired");
        serve(cfg, &lock, None).map(|stopped| (lock, stopped))
    });
    let (mut lock, mut stopped) = match startup {
        Ok(started) => started,
        Err(err) => {
            if cfg.replaces.is_some() {
                handover::report_startup_failure(&err);
            }
            return Err(err);
        }
    };
    // Browsers reconnect to the port served before a failed handover, so a
    // `--port 0` daemon resumes on the port it was given, not a new one.
    let mut resumed_cfg = cfg.clone();
    loop {
        let Stopped::HandOver(pending) = stopped else {
            return Ok(());
        };
        drop(lock);
        let mut record = match handover::finish(*pending) {
            handover::Finished::Exit => return Ok(()),
            handover::Finished::Resume {
                lock: reclaimed,
                record,
                port,
            } => {
                lock = reclaimed;
                resumed_cfg.ws_port = port;
                record
            }
        };
        stopped = match serve(&resumed_cfg, &lock, Some(&mut record)) {
            Ok(stopped) => stopped,
            Err(err) => {
                record.serving_failed(&err);
                return Err(err);
            }
        };
    }
}

/// Take the daemon lock. A replacement waits for its predecessor, which
/// keeps serving until the replacement has started and then releases it.
fn acquire_daemon_lock(predecessor: Option<u32>) -> Result<lockfile::DaemonLock> {
    let wait = if let Some(pid) = predecessor {
        info!(
            predecessor = pid,
            "replacement daemon waiting for the daemon lock"
        );
        handover::REPLACEMENT_LOCK_WAIT
    } else {
        Duration::from_secs(2)
    };
    let deadline = Instant::now() + wait;
    let initial_info = daemon_info::read()?;
    let mut contended = false;
    loop {
        if predecessor.is_none() && contended && daemon_info::read()? != initial_info {
            anyhow::bail!("another daemon won startup while waiting for the lifecycle lock");
        }
        match lockfile::acquire() {
            Ok(lock) => return Ok(lock),
            Err(err) if err.is::<lockfile::AlreadyLocked>() && Instant::now() < deadline => {
                // Retry a short offline-maintenance lock, but stop as soon as
                // another daemon is serving. A losing starter must not linger
                // and take over when that daemon is explicitly stopped.
                if predecessor.is_none()
                    && matches!(probe::probe(PROBE_TIMEOUT), Ok(Probe::Ready(_)))
                {
                    return Err(err).context("another daemon is already serving");
                }
                contended = true;
                std::thread::sleep(Duration::from_millis(10));
            }
            Err(err) => {
                return Err(err.context("acquire daemon lifecycle lock"));
            }
        }
    }
}

/// Why [`serve`] returned.
enum Stopped {
    Shutdown,
    /// An auto-update started a replacement that waits for the lock.
    HandOver(Box<handover::Pending>),
}

enum StopReason {
    Signal,
    Idle,
    Handover,
    WsServerExited(anyhow::Error),
}

/// The auto-update a daemon is applying. Its blocking steps store each result
/// here themselves, rather than returning it to the async update task, which
/// shutdown aborts; so [`serve`] always finds an unfinished update once the
/// runtime has waited for those steps, and hands it over or undoes it.
enum Transaction {
    /// Installed and checked; no replacement started yet.
    Installed(Prepared),
    /// A replacement has been started and waits for the daemon lock.
    HandingOver(handover::Pending),
}

impl Transaction {
    /// Undo an update this daemon stopped before handing over.
    fn abandon(self) {
        use crate::cli::update::state::Recovery;
        let reason = "the daemon stopped before handing over";
        match self {
            Transaction::HandingOver(pending) => handover::abandon(pending, reason),
            Transaction::Installed(Prepared {
                installed,
                mut record,
            }) => {
                let recovery = installed.roll_back(|| Recovery::Restored {
                    daemon_serving: false,
                });
                record.fail(&anyhow::anyhow!("handover abandoned: {reason}"), recovery);
            }
        }
    }
}

type TransactionSlot = Arc<Mutex<Option<Transaction>>>;

fn lock_slot(slot: &TransactionSlot) -> std::sync::MutexGuard<'_, Option<Transaction>> {
    slot.lock().unwrap_or_else(|poison| poison.into_inner())
}

/// Bind IPC and WS, publish `daemon.json`, and serve until shutdown. Returns
/// with every endpoint released except the daemon lock, which the caller holds.
/// `resumed` records a failed handover whose previous version serves again
/// here; it is confirmed once `daemon.json` is published.
fn serve(
    cfg: &DaemonConfig,
    lock: &lockfile::DaemonLock,
    resumed: Option<&mut UpdateRecord>,
) -> Result<Stopped> {
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .context("build tokio runtime")?;
    let transaction: TransactionSlot = Arc::new(Mutex::new(None));
    // Tells an update in progress not to start installing.
    let stopping = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let cfg = cfg.clone();

    let reason = runtime.block_on({
        let transaction = Arc::clone(&transaction);
        let stopping = Arc::clone(&stopping);
        async move {
        #[cfg(unix)]
        let sock_path = paths::sock_path().context("resolve socket path")?;
        #[cfg(windows)]
        let sock_path = std::path::PathBuf::from(paths::pipe_name());

        let ipc_listener = ipc::bind(&sock_path)
            .await
            .with_context(|| format!("bind IPC endpoint {}", sock_path.display()))?;

        // serve is entered only while holding daemon.lock, including handover
        // recovery. Never preload authorization before acquiring that lock.
        let mut daemon_state = DaemonState::new(cfg.clone());
        daemon_state.local_auth = Arc::new(super::local_auth::LocalAuth::open(lock)?);
        let state = Arc::new(daemon_state);
        state
            .transfers
            .initialize()
            .context("initialize transfer staging")?;
        let session_idle_task = spawn_session_idle_reaper(Arc::clone(&state));
        let browser_liveness_task = spawn_browser_liveness_reaper(Arc::clone(&state));
        let log_prune_task = spawn_daily_log_pruner();
        let ws_addr = SocketAddr::new(cfg.listen_ip(), cfg.ws_port);
        let ws_handle = ws::WsServer::new(Arc::clone(&state))
            .bind(ws_addr)
            .await
            .with_context(|| format!("bind WS server on {ws_addr}"))?;
        let ws_port = ws_handle.local_addr.port();
        // Fired by the update check task once it has started a replacement
        // daemon, which waits for this process to release the lock. The
        // replacement must serve the port bound here.
        let restart_notify = Arc::new(tokio::sync::Notify::new());
        let update_check_task = spawn_update_check_task(
            Arc::clone(&state),
            ws_port,
            Arc::clone(&restart_notify),
            Arc::clone(&transaction),
            Arc::clone(&stopping),
        );

        let mut info = daemon_info::DaemonInfo::now(
            std::process::id(),
            sock_path.clone(),
            ws_port,
            env!("CARGO_PKG_VERSION"),
        )
        .with_host_managed(!cfg.detached)
        .with_protocol_version(crate::daemon::state::PROTOCOL_VERSION)
        .with_ipc_envelope(true);
        info.compact_vom = true;
        info.publish_baseline = true;
        daemon_info::write(&info).context("write daemon.json")?;
        info!(
            pid = info.pid,
            ws_port = info.ws_port,
            sock = %sock_path.display(),
            "daemon ready"
        );
        if let Some(record) = resumed {
            record.confirm_serving();
        }
        remove_update_leftovers_after(cfg.replaces);

        // Best-effort: keep installed agent skills in step with this
        // daemon's bundled SKILL.md. Spawned so a slow/failing fs
        // never blocks the daemon ready signal.
        tokio::spawn(async move {
            let result = tokio::task::spawn_blocking(|| {
                let home = match crate::skill_install::harness::home_dir() {
                    Ok(home) => home,
                    Err(err) => {
                        warn!(error = %err, "skill sync skipped: cannot resolve $HOME");
                        return None;
                    }
                };
                Some(crate::skill_install::sync::sync_installed_skills(&home))
            })
            .await;

            match result {
                Ok(Some(report)) => {
                    for harness in &report.updated {
                        info!(harness = harness.cli_name(), "skill synced");
                    }
                    for (harness, reason) in &report.paused {
                        warn!(harness = harness.cli_name(), reason = reason.description(),
                            "skill auto-update paused; content preserved; run `bsk doctor` for options");
                    }
                    for (harness, msg) in &report.errors {
                        warn!(harness = harness.cli_name(), error = %msg, "skill sync failed");
                    }
                    if !report.up_to_date.is_empty() {
                        debug!(count = report.up_to_date.len(), "skill already up to date");
                    }
                }
                Ok(None) => { /* home_dir() already warned inside the closure */ }
                Err(join_err) => {
                    warn!(error = %join_err, "skill sync task panicked");
                }
            }
        });

        let started_at = Instant::now();
        let activity = Arc::new(Mutex::new(IpcActivityState::new(started_at)));
        let (ipc_shutdown_tx, ipc_shutdown_rx) = tokio::sync::oneshot::channel::<()>();
        let status = ipc::DaemonStatus {
            started_at,
            ws_port,
            sock_path: sock_path.clone(),
            daemon_version: env!("CARGO_PKG_VERSION"),
            protocol_version: PROTOCOL_VERSION,
        };
        let handler = ipc::full_envelope_handler(status, Arc::clone(&state));

        let ipc_activity = {
            let activity = activity.clone();
            move || {
                record_activity(&activity);
            }
        };

        let ipc_task = {
            let handler = handler.clone();
            let ipc_open = {
                let activity = activity.clone();
                move || {
                    record_ipc_open(&activity);
                }
            };
            let ipc_close = {
                let activity = activity.clone();
                move || {
                    record_ipc_close(&activity);
                }
            };
            tokio::spawn(ipc::serve(
                ipc_listener,
                handler,
                ipc_open,
                ipc_activity,
                ipc_close,
                async move {
                    let _ = ipc_shutdown_rx.await;
                },
            ))
        };

        let (_idle_tx, idle_rx) = tokio::sync::oneshot::channel::<()>();
        let idle_task = {
            let activity = activity.clone();
            let state = Arc::clone(&state);
            let daemon_idle = cfg.daemon_idle;
            tokio::spawn(async move {
                if state.config.server.is_some() || daemon_idle == DISABLED_DAEMON_IDLE {
                    return std::future::pending::<Option<()>>().await;
                }
                let tick = (daemon_idle / 4).max(Duration::from_millis(250));
                let mut ticker = tokio::time::interval(tick);
                ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
                loop {
                    ticker.tick().await;
                    let ipc_is_idle =
                        lock_activity(&activity).should_exit_for_idle(Instant::now(), daemon_idle);
                    if !ipc_is_idle {
                        continue;
                    }
                    // IPC liveness (open-connection count + idle window) is already
                    // enforced above by `should_exit_for_idle`, which reads
                    // `IpcActivityState` under one lock and returns true only when
                    // there are zero connections AND the idle interval has elapsed.
                    // Here we additionally hold the daemon alive while any browser
                    // is paired or any session is live (design §3.2, M4/M5
                    // registries).
                    if !state.browsers.is_empty() || !state.sessions.is_empty() {
                        continue;
                    }
                    info!(
                        idle_secs = daemon_idle.as_secs(),
                        "daemon exceeded idle threshold; exiting"
                    );
                    return Some(());
                }
            })
        };
        drop(idle_rx);

        // Created before `select!` so a `notify_one` from the update
        // check task is never missed (Notify stores one permit).
        let restart_notified = restart_notify.notified();
        tokio::pin!(restart_notified);
        let ws_shutdown = ws_handle.shutdown;
        let mut ws_task = ws_handle.task;

        let reason = tokio::select! {
            _ = wait_for_shutdown() => {
                info!("bsk daemon shutting down (signal)");
                StopReason::Signal
            }
            res = idle_task => {
                if matches!(res, Ok(Some(()))) {
                    info!("bsk daemon shutting down (idle)");
                }
                StopReason::Idle
            }
            _ = &mut restart_notified => {
                info!("bsk daemon releasing its endpoints to the replacement (auto-update)");
                StopReason::Handover
            }
            ws_res = &mut ws_task => {
                let err = match ws_res {
                    Ok(()) => anyhow::anyhow!("WS server task exited unexpectedly"),
                    Err(join_err) => anyhow::anyhow!("WS server task failed: {join_err}"),
                };
                error!(error = %err, "bsk daemon shutting down because WS server exited");
                StopReason::WsServerExited(err)
            }
        };
        stopping.store(true, std::sync::atomic::Ordering::SeqCst);

        let _ = ipc_shutdown_tx.send(());
        let _ = ipc_task.await;
        session_idle_task.abort();
        let _ = session_idle_task.await;
        browser_liveness_task.abort();
        let _ = browser_liveness_task.await;
        log_prune_task.abort();
        let _ = log_prune_task.await;
        update_check_task.abort();
        let _ = update_check_task.await;
        if !matches!(reason, StopReason::WsServerExited(_)) {
            // There is one accept loop. Retain a permit if it is between accepts
            // or has not polled yet; notify_waiters would lose that shutdown.
            ws_shutdown.notify_one();
            let _ = ws_task.await;
        }

        let _ = daemon_info::remove();
        let _ = std::fs::remove_file(&sock_path);
        match reason {
            StopReason::WsServerExited(err) => Err(err),
            other => Result::<StopReason>::Ok(other),
        }
        }
    });
    // Dropping the runtime waits for blocking update steps still running, so
    // the slot now holds whatever they installed or started.
    drop(runtime);
    let transaction = lock_slot(&transaction).take();

    match (reason, transaction) {
        (Ok(StopReason::Handover), Some(Transaction::HandingOver(pending))) => {
            Ok(Stopped::HandOver(Box::new(pending)))
        }
        (reason, transaction) => {
            if let Some(transaction) = transaction {
                transaction.abandon();
            }
            reason.map(|_| Stopped::Shutdown)
        }
    }
}

/// Remove files earlier updates left next to this executable. A predecessor
/// still runs from its previous executable until it exits, so wait for it.
fn remove_update_leftovers_after(predecessor: Option<u32>) {
    let Ok(exe) = crate::cli::update::installed_executable() else {
        return;
    };
    // A plain thread, so a slow predecessor never delays this daemon's exit.
    std::thread::spawn(move || {
        if let Some(pid) = predecessor {
            let deadline = Instant::now() + Duration::from_secs(120);
            while lockfile::pid_alive(pid) && Instant::now() < deadline {
                std::thread::sleep(Duration::from_millis(200));
            }
        }
        crate::cli::update::remove_update_leftovers(exe);
    });
}

/// Spawn the browser-liveness reaper shared by the production foreground
/// daemon and the test/embed entry point.
///
/// A normal disconnect closes the WebSocket, which the per-connection
/// read loop observes and cleans up. But if the OS resumed from sleep
/// and killed the MV3 service worker, the socket can be left half-open
/// with no close frame ever delivered. Without the ~20s `system.heartbeat`
/// arriving, such a connection would otherwise sit in the registry
/// forever — pinning a phantom "connected" browser and preventing the
/// daemon from ever idle-exiting. This reaper drops any browser that has
/// gone silent past [`BROWSER_LIVENESS_TIMEOUT`] and purges its sessions,
/// mirroring the WS disconnect cleanup.
pub(crate) fn spawn_browser_liveness_reaper(
    state: Arc<DaemonState>,
) -> tokio::task::JoinHandle<()> {
    let timeout = state.config.browser_liveness_timeout;
    let tick = state.config.browser_liveness_tick;
    tokio::spawn(async move {
        let mut ticker = tokio::time::interval(tick);
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        // The first tick is immediate; skip it so a freshly connected
        // browser always gets at least one full window before a scan.
        ticker.tick().await;
        loop {
            ticker.tick().await;
            for client in state.browsers.stale_browsers(timeout) {
                if state
                    .browsers
                    .remove_if_generation_matches(&client.id, client.generation)
                    .is_some()
                {
                    warn!(
                        id = %client.id,
                        idle_secs = client.idle_for().as_secs(),
                        "reaping unresponsive browser (no heartbeat within liveness window)"
                    );
                    client.close();
                    state.purge_sessions_of_browser(
                        &client.id,
                        bsk_protocol::RpcErrorReason::BrowserDisconnected.as_str(),
                        "purged session on browser liveness timeout",
                    );
                }
            }
        }
    })
}

/// Spawn the cooperative session-idle reaper shared by the production
/// foreground daemon and the test/embed daemon entry point.
pub(crate) fn spawn_session_idle_reaper(state: Arc<DaemonState>) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        let session_idle = state.config.session_idle;
        let tick = (session_idle / 4)
            .max(Duration::from_millis(100))
            .min(Duration::from_secs(30));
        let mut ticker = tokio::time::interval(tick);
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        // `interval`'s first tick is immediate. Consume it so a zero/very
        // short test setting still gets one real inactivity window.
        ticker.tick().await;

        loop {
            ticker.tick().await;
            super::session_requests::reap(&state);
            let idle_ids = state.sessions.idle_ids_at(session_idle, Instant::now());
            for session_id in idle_ids {
                if !state
                    .sessions
                    .idle_ids_at(session_idle, Instant::now())
                    .contains(&session_id)
                {
                    continue;
                }
                let owner_browser = state.sessions.get(&session_id).map(|s| s.browser_id);
                let idle_reason = bsk_protocol::RpcErrorReason::SessionIdleTimeout.as_str();
                match state
                    .stop_session_with_reason(
                        &session_id,
                        idle_reason,
                        Duration::from_secs(10),
                        None,
                    )
                    .await
                {
                    Ok(_) => {
                        info!(session = %session_id, "idle session stopped");
                        if let Some(browser_id) = owner_browser {
                            super::enhance::EnhanceCoordinator::on_session_ended(
                                Arc::clone(&state),
                                &browser_id,
                            );
                        }
                    }
                    Err(StopSessionError::SessionBusy | StopSessionError::Stopping) => {
                        debug!(session = %session_id, "idle session still active; retrying later");
                    }
                    Err(StopSessionError::NotFound | StopSessionError::BrowserGone) => {
                        state.teardown_session(&session_id, idle_reason);
                        if let Some(browser_id) = owner_browser {
                            super::enhance::EnhanceCoordinator::on_session_ended(
                                Arc::clone(&state),
                                &browser_id,
                            );
                        }
                    }
                    Err(err) => {
                        warn!(session = %session_id, error = %err, "failed to stop idle session");
                    }
                }
            }
        }
    })
}

/// Spawn the periodic update check owned by the production daemon.
///
/// The daemon is the only writer of `~/.bsk/update-check.json`; CLI
/// commands only read it to print the "new version available" hint
/// (see [`crate::cli::update::print_update_hint_from_cache`]). The first
/// tick of `tokio::time::interval` is immediate, so the check runs right
/// after startup and then every
/// [`crate::cli::update::UPDATE_CHECK_INTERVAL`]. Each tick re-reads the
/// cache and skips the network fetch while it is still fresh within
/// [`crate::cli::update::DAEMON_REFRESH_WINDOW`] (25min — shorter than
/// the 30min tick, so steady state really refreshes on every tick
/// instead of every other one). The task
/// loops forever; shutdown aborts it like the other background tasks, so
/// it never delays daemon exit (an in-flight fetch is bounded by the
/// update client's own timeout and detached on abort).
///
/// When a tick finds a newer version a detached daemon also *installs* it
/// (auto-update, on by default; [`crate::cli::update::AUTO_UPDATE_ENV`]
/// `=off` disables it and keeps the check cache/hint-only). A daemon owned
/// by a terminal or supervisor only reports the version, since nothing but
/// its owner can restart it. Safety gate: while any agent session is live
/// the tick postpones the install and retries next time. Once the new
/// executable is installed and has passed its self-check, this process
/// spawns the replacement daemon (see [`DAEMON_REPLACEMENT_WAIT_ENV`]),
/// leaves it in `handover_slot` and fires `restart`; [`handover`] then
/// confirms the replacement serves before this process exits, or restores
/// the previous executable and serves again. A failed attempt is retried
/// after [`crate::cli::update::state::RETRY_AFTER_FAILURE`].
fn spawn_update_check_task(
    state: Arc<DaemonState>,
    ws_port: u16,
    restart: Arc<tokio::sync::Notify>,
    transaction: TransactionSlot,
    stopping: Arc<std::sync::atomic::AtomicBool>,
) -> tokio::task::JoinHandle<()> {
    use crate::cli::update;

    tokio::spawn(async move {
        // Server processes are supervised by the deployment. Do not replace
        // them with an automatically spawned local-mode daemon.
        if state.config.server.is_some() {
            return;
        }
        let cache_path = match paths::update_check_path() {
            Ok(path) => path,
            Err(err) => {
                warn!(error = %err, "periodic update check disabled: cannot resolve cache path");
                return;
            }
        };
        // Captured when the process started: after an update replaced the
        // binary, `current_exe` on Linux returns a " (deleted)"-suffixed path
        // for good, even once a rollback resumes this process.
        let exe_path = match update::installed_executable() {
            Ok(exe) => Some(exe.to_path_buf()),
            Err(err) => {
                warn!(error = %err, "auto-update install disabled: cannot locate current executable");
                None
            }
        };

        // The version and reason last reported as someone else's to install,
        // so the warning is logged once rather than on every tick.
        let mut reported: Option<(semver::Version, update::state::SkipReason)> = None;
        let mut ticker = tokio::time::interval(update::UPDATE_CHECK_INTERVAL);
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            ticker.tick().await;

            let needs_refresh = match update::read_update_cache(&cache_path) {
                Ok(cache) => update::cache_needs_refresh(
                    cache.as_ref(),
                    update::now_epoch_secs(),
                    update::DAEMON_REFRESH_WINDOW,
                ),
                Err(err) => {
                    warn!(error = %err, "update cache unreadable; will refresh it");
                    true
                }
            };
            if !needs_refresh {
                debug!("update cache still fresh; skipping update check");
                continue;
            }

            let policy = auto_update_policy(
                update::auto_update_enabled() && exe_path.is_some(),
                state.config.detached,
            );
            let result = {
                let cache_path = cache_path.clone();
                let state = Arc::clone(&state);
                let exe_path = exe_path.clone();
                let transaction = Arc::clone(&transaction);
                let stopping = Arc::clone(&stopping);
                tokio::task::spawn_blocking(move || {
                    // Checked on every tick: permissions can change while
                    // the daemon runs.
                    let not_writable = match (policy, exe_path.as_deref()) {
                        (update::AutoUpdatePolicy::Install, Some(exe)) => {
                            update::ensure_replaceable(exe).err()
                        }
                        _ => None,
                    };
                    let policy = if not_writable.is_some() {
                        update::AutoUpdatePolicy::NotWritable
                    } else {
                        policy
                    };
                    let candidate = update::refresh_update_cache(
                        &cache_path,
                        policy == update::AutoUpdatePolicy::Install,
                    )?;
                    // The session gate is read after the fetch, as late
                    // as possible before the binary gets replaced.
                    let active_sessions = state.sessions.len();
                    let last_attempt = update::state::current();
                    let outcome = update::auto_update_step(
                        candidate.as_ref(),
                        policy,
                        active_sessions,
                        last_attempt.as_ref(),
                        update::now_epoch_secs(),
                        |candidate| {
                            prepare_handover(
                                candidate,
                                exe_path.as_deref(),
                                &transaction,
                                &stopping,
                                &state.sessions,
                            )
                        },
                    )?;
                    anyhow::Ok((outcome, not_writable, last_attempt))
                })
                .await
            };
            let (outcome, not_writable, last_attempt) = match result {
                Ok(Ok(checked)) => checked,
                Ok(Err(err))
                    if err
                        .chain()
                        .any(|cause| cause.is::<update::DeferredForActiveSessions>()) =>
                {
                    info!(
                        sessions = state.sessions.len(),
                        "auto-update postponed: agent session(s) became active during download; will retry on the next tick"
                    );
                    continue;
                }
                Ok(Err(err)) => {
                    warn!(error = %format_args!("{err:#}"), "periodic update check failed");
                    continue;
                }
                Err(err) => {
                    warn!(error = %err, "periodic update check task panicked");
                    continue;
                }
            };
            match outcome {
                update::AutoUpdateOutcome::UpToDate => {
                    info!("periodic update check refreshed cache (already up to date)")
                }
                update::AutoUpdateOutcome::Disabled { latest } => info!(
                    %latest,
                    "periodic update check found a new version; auto-update off, CLI hint only"
                ),
                update::AutoUpdateOutcome::HostManaged { latest } => {
                    let reason = update::state::SkipReason::HostManaged;
                    if reported.as_ref() != Some(&(latest.clone(), reason)) {
                        record_skip(
                            &latest,
                            exe_path.as_deref(),
                            reason,
                            None,
                            last_attempt.as_ref(),
                        );
                        warn!(
                            %latest,
                            "a new bsk version is available; this daemon belongs to its terminal or supervisor, so run `bsk update` and restart it there"
                        );
                        reported = Some((latest, reason));
                    }
                }
                update::AutoUpdateOutcome::NotWritable { latest } => {
                    let reason = update::state::SkipReason::NotWritable;
                    if reported.as_ref() != Some(&(latest.clone(), reason)) {
                        let error = not_writable
                            .as_ref()
                            .map(|err| format!("{err:#}"))
                            .unwrap_or_default();
                        let hint = exe_path
                            .as_deref()
                            .map(update::installer_hint)
                            .unwrap_or_default();
                        record_skip(
                            &latest,
                            exe_path.as_deref(),
                            reason,
                            not_writable.as_ref(),
                            last_attempt.as_ref(),
                        );
                        warn!(
                            %latest,
                            %error,
                            %hint,
                            "a new bsk version is available, but bsk cannot install it next to its executable"
                        );
                        reported = Some((latest, reason));
                    }
                }
                update::AutoUpdateOutcome::PostponedSessions { latest, sessions } => info!(
                    %latest,
                    sessions,
                    "auto-update postponed: agent session(s) active; will retry on the next tick"
                ),
                update::AutoUpdateOutcome::Deferred { latest, until } => info!(
                    %latest,
                    retry_after_epoch_secs = until,
                    "auto-update of this version failed recently; see `bsk doctor`, or run `bsk update` to retry now"
                ),
                update::AutoUpdateOutcome::Installed {
                    latest,
                    installed: (),
                } => {
                    info!(
                        current = env!("CARGO_PKG_VERSION"),
                        %latest,
                        "new bsk executable installed and checked; starting the replacement daemon"
                    );
                    let exe = exe_path.clone();
                    let config = state.config.clone();
                    let sessions = Arc::clone(&state.sessions);
                    let transaction = Arc::clone(&transaction);
                    let started = tokio::task::spawn_blocking(move || {
                        start_replacement(&transaction, exe.as_deref(), &config, ws_port, &sessions)
                    })
                    .await;
                    match started {
                        Ok(true) => {
                            restart.notify_one();
                            return;
                        }
                        Ok(false) => {}
                        Err(err) => warn!(error = %err, "starting the replacement daemon panicked"),
                    }
                }
            }
        }
    })
}

/// An installed update a daemon has yet to hand over to. Holds the update
/// lock through [`crate::cli::update::Installed`].
struct Prepared {
    installed: crate::cli::update::Installed,
    record: crate::cli::update::state::UpdateRecord,
}

/// Install and self-check `candidate` under the update lock, leaving the
/// result in `transaction`. Blocking. Installs nothing once the daemon
/// started stopping or agent sessions became active during download; any later
/// stop finds the result in `transaction`.
fn prepare_handover(
    candidate: &crate::cli::update::UpdateCandidate,
    exe: Option<&Path>,
    transaction: &TransactionSlot,
    stopping: &std::sync::atomic::AtomicBool,
    sessions: &crate::daemon::sessions::SessionRegistry,
) -> Result<()> {
    use crate::cli::update::{
        self, InstallAbort,
        state::{UpdateLock, UpdateRecord, UpdateSource},
    };
    let exe = exe.context("current executable unknown")?;
    let lock = UpdateLock::try_acquire(exe)?;
    let mut record = UpdateRecord::start(UpdateSource::Daemon, &candidate.latest, exe);
    record.save();
    let abort = || {
        if stopping.load(std::sync::atomic::Ordering::SeqCst) {
            Some(InstallAbort::Stopping)
        } else if !sessions.is_empty() {
            Some(InstallAbort::SessionsActive)
        } else {
            None
        }
    };
    let installed = update::self_install_candidate(candidate, exe, &mut record, lock, &abort)?;
    *lock_slot(transaction) = Some(Transaction::Installed(Prepared { installed, record }));
    Ok(())
}

/// Spawn the replacement daemon from the new executable, on the port this
/// daemon serves, and leave it in `transaction`. Re-checks under the session
/// registry lock that zero sessions became active during install/self-check;
/// if sessions are active, restores the previous executable cleanly without
/// triggering a restart or failure cooldown. If the replacement cannot be
/// started, restores the previous executable and keeps serving. Blocking.
fn start_replacement(
    transaction: &TransactionSlot,
    exe: Option<&Path>,
    config: &DaemonConfig,
    ws_port: u16,
    sessions: &crate::daemon::sessions::SessionRegistry,
) -> bool {
    use crate::cli::update::state::{Recovery, UpdateRecord, UpdateStage};
    let mut slot = lock_slot(transaction);
    let Some(Transaction::Installed(Prepared {
        installed,
        mut record,
    })) = slot.take()
    else {
        return false;
    };
    if !sessions.try_begin_handover() {
        info!(
            sessions = sessions.len(),
            "auto-update handover deferred: agent session(s) became active during install; restoring previous executable"
        );
        match installed.restore() {
            Ok(()) => UpdateRecord::clear(),
            Err(err) => {
                warn!(
                    error = %format_args!("{err:#}"),
                    "could not restore previous executable after deferring handover"
                );
                record.fail(&err, installed.restore_failed());
            }
        }
        return false;
    }
    record.enter(UpdateStage::Handover);
    let spawned = exe
        .context("current executable unknown")
        .and_then(|exe| {
            let args = restart_start_args(config, ws_port)?;
            spawn_detached_at(exe, &args, Some(std::process::id()))
        })
        .context("start the replacement daemon");
    match spawned {
        Ok(child) => {
            let child_pid = child.id();
            info!(
                replacement = child_pid,
                "replacement daemon started; handing over once it is ready"
            );
            *slot = Some(Transaction::HandingOver(handover::Pending {
                child_pid,
                child,
                port: ws_port,
                installed,
                record,
            }));
            true
        }
        Err(err) => {
            sessions.cancel_handover();
            warn!(
                error = %format_args!("{err:#}"),
                "could not start the replacement daemon; restoring the previous executable and serving on"
            );
            let recovery = installed.roll_back(|| Recovery::Restored {
                daemon_serving: true,
            });
            record.fail(&err, recovery);
            false
        }
    }
}

/// Record, once per version, that someone other than this daemon must
/// install `latest`.
fn record_skip(
    latest: &semver::Version,
    exe: Option<&Path>,
    reason: crate::cli::update::state::SkipReason,
    error: Option<&anyhow::Error>,
    last_attempt: Option<&crate::cli::update::state::UpdateRecord>,
) {
    use crate::cli::update::state::{UpdateRecord, UpdateSource};
    let (Some(exe), false) = (
        exe,
        last_attempt.is_some_and(|record| record.skips(latest, reason)),
    ) else {
        return;
    };
    UpdateRecord::skipped(UpdateSource::Daemon, latest, exe, reason, error).save();
}

/// Only a daemon `bsk` started in the background may replace itself; one
/// owned by a terminal or supervisor must be restarted by that owner.
fn auto_update_policy(enabled: bool, detached: bool) -> crate::cli::update::AutoUpdatePolicy {
    use crate::cli::update::AutoUpdatePolicy;
    match (enabled, detached) {
        (false, _) => AutoUpdatePolicy::Disabled,
        (true, false) => AutoUpdatePolicy::HostManaged,
        (true, true) => AutoUpdatePolicy::Install,
    }
}

/// Rebuild the `StartArgs` for the replacement daemon from the running
/// config so the respawn keeps the port it serves (`ws_port`, which differs
/// from the configured one for `--port 0`) and its idle timeouts.
fn restart_start_args(cfg: &DaemonConfig, ws_port: u16) -> Result<StartArgs> {
    anyhow::ensure!(
        cfg.server.is_none(),
        "server restart is managed by the deployment supervisor"
    );
    Ok(StartArgs {
        port: Some(ws_port),
        foreground: false,
        session_idle: Some(cfg.session_idle),
        daemon_idle: Some(cfg.daemon_idle),
        ..Default::default()
    })
}

#[derive(Debug)]
struct IpcActivityState {
    last_activity: Instant,
    active_connections: usize,
}

impl IpcActivityState {
    fn new(now: Instant) -> Self {
        Self {
            last_activity: now,
            active_connections: 0,
        }
    }

    fn touch(&mut self, now: Instant) {
        self.last_activity = now;
    }

    fn opened(&mut self, now: Instant) {
        self.active_connections = self.active_connections.saturating_add(1);
        self.last_activity = now;
    }

    fn closed(&mut self, now: Instant) {
        self.active_connections = self.active_connections.saturating_sub(1);
        self.last_activity = now;
    }

    fn should_exit_for_idle(&self, now: Instant, idle: Duration) -> bool {
        self.active_connections == 0 && now.saturating_duration_since(self.last_activity) >= idle
    }
}

fn lock_activity(
    activity: &Arc<Mutex<IpcActivityState>>,
) -> std::sync::MutexGuard<'_, IpcActivityState> {
    activity.lock().unwrap_or_else(|poison| poison.into_inner())
}

fn record_activity(activity: &Arc<Mutex<IpcActivityState>>) {
    lock_activity(activity).touch(Instant::now());
}

fn record_ipc_open(activity: &Arc<Mutex<IpcActivityState>>) {
    lock_activity(activity).opened(Instant::now());
}

fn record_ipc_close(activity: &Arc<Mutex<IpcActivityState>>) {
    lock_activity(activity).closed(Instant::now());
}

/// Maximum number of daily rotated `daemon.log.YYYY-MM-DD` files retained.
const MAX_DAEMON_LOG_FILES: usize = 14;

pub(crate) fn is_daily_daemon_log_name(name: &str) -> bool {
    let Some(date) = name.strip_prefix("daemon.log.") else {
        return false;
    };
    let bytes = date.as_bytes();
    bytes.len() == 10
        && bytes[4] == b'-'
        && bytes[7] == b'-'
        && bytes
            .iter()
            .enumerate()
            .all(|(idx, byte)| idx == 4 || idx == 7 || byte.is_ascii_digit())
}

/// Prune daily rotated `daemon.log.YYYY-MM-DD` files beyond `max_files` on
/// startup (`tracing-appender`'s `max_log_files` only prunes on midnight
/// rollover, which idle-exiting local daemons rarely cross).
fn prune_old_daemon_logs(dir: &Path, max_files: usize) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    let mut rotated: Vec<(String, std::path::PathBuf)> = entries
        .flatten()
        .filter_map(|entry| {
            let file_type = entry.file_type().ok()?;
            if !file_type.is_file() {
                return None;
            }
            let name = entry.file_name().into_string().ok()?;
            is_daily_daemon_log_name(&name).then(|| (name, entry.path()))
        })
        .collect();
    if rotated.len() <= max_files {
        return;
    }
    rotated.sort_by(|a, b| a.0.cmp(&b.0));
    let excess = rotated.len() - max_files;
    for (_, path) in rotated.into_iter().take(excess) {
        let _ = std::fs::remove_file(path);
    }
}

/// Periodic daily cleanup task for long-running daemons (e.g. `--mode server`)
/// so daily rotated `daemon.log.YYYY-MM-DD` files stay capped at
/// [`MAX_DAEMON_LOG_FILES`] without deleting unrelated `daemon.log.*` files.
fn spawn_daily_log_pruner() -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        let day = Duration::from_secs(24 * 60 * 60);
        let mut ticker = tokio::time::interval_at(tokio::time::Instant::now() + day, day);
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            ticker.tick().await;
            if let Ok(dir) = paths::log_dir() {
                let _ = tokio::task::spawn_blocking(move || {
                    prune_old_daemon_logs(&dir, MAX_DAEMON_LOG_FILES);
                })
                .await;
            }
        }
    })
}

/// Initialise tracing for the daemon: write a daily-rotated file in
/// `~/.bsk/` and (best-effort) also mirror to stderr. Returns the
/// non-blocking writer guard which must outlive the daemon loop.
fn init_tracing(logging: DaemonLogging) -> Option<tracing_appender::non_blocking::WorkerGuard> {
    use tracing_subscriber::EnvFilter;
    use tracing_subscriber::fmt;
    use tracing_subscriber::prelude::*;

    let log_dir = paths::log_dir().ok();
    // The rotated log file keeps its existing `RUST_LOG`/`info` policy; the
    // stderr mirror also honors the global CLI output flags when `RUST_LOG`
    // is not set.
    let file_filter = EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info"));
    let stderr_filter = EnvFilter::try_from_default_env()
        .unwrap_or_else(|_| EnvFilter::new(logging.stderr_filter()));

    let (file_layer, guard) = if let Some(dir) = log_dir {
        // Deliberately avoid `tracing-appender`'s prefix-based `max_log_files`
        // (which can prune unrelated `daemon.log.*` files); prune strictly
        // date-stamped `daemon.log.YYYY-MM-DD` files here and daily in `serve`.
        match tracing_appender::rolling::Builder::new()
            .rotation(tracing_appender::rolling::Rotation::DAILY)
            .filename_prefix("daemon.log")
            .build(&dir)
        {
            Ok(appender) => {
                prune_old_daemon_logs(&dir, MAX_DAEMON_LOG_FILES);
                let (writer, guard) = tracing_appender::non_blocking(appender);
                let layer = fmt::layer()
                    .with_writer(writer)
                    .with_ansi(false)
                    .with_target(true)
                    .json()
                    .with_filter(file_filter);
                (Some(layer), Some(guard))
            }
            Err(_) => (None, None),
        }
    } else {
        (None, None)
    };

    let stderr_layer = fmt::layer()
        .with_writer(std::io::stderr)
        .with_ansi(true)
        .with_filter(stderr_filter);

    let _ = tracing_subscriber::registry()
        .with(file_layer)
        .with(stderr_layer)
        .try_init();
    guard
}

async fn wait_for_shutdown() {
    let _ = shutdown_signal().await;
}

#[cfg(unix)]
async fn shutdown_signal() -> Option<()> {
    use tokio::signal::unix::{SignalKind, signal};
    let mut sigint = signal(SignalKind::interrupt()).ok()?;
    let mut sigterm = signal(SignalKind::terminate()).ok()?;
    tokio::select! {
        _ = sigint.recv() => {}
        _ = sigterm.recv() => {}
    }
    Some(())
}

#[cfg(windows)]
async fn shutdown_signal() -> Option<()> {
    let _ = tokio::signal::ctrl_c().await;
    Some(())
}

#[cfg(not(any(unix, windows)))]
async fn shutdown_signal() -> Option<()> {
    std::future::pending::<()>().await
}

fn is_daemonized_child() -> bool {
    std::env::var(DAEMONIZED_ENV).as_deref() == Ok("1")
}

/// The daemon that spawned this one as its replacement
/// ([`DAEMON_REPLACEMENT_WAIT_ENV`]), if any.
fn replaced_daemon() -> Option<u32> {
    std::env::var(DAEMON_REPLACEMENT_WAIT_ENV)
        .ok()
        .and_then(|raw| raw.parse::<u32>().ok())
}

#[cfg(unix)]
fn detach_stdio() -> Result<()> {
    use std::fs::OpenOptions;
    use std::os::fd::AsRawFd;
    let dev_null_in = OpenOptions::new()
        .read(true)
        .open("/dev/null")
        .context("open /dev/null for stdin")?;
    let dev_null_out = OpenOptions::new()
        .write(true)
        .open("/dev/null")
        .context("open /dev/null for stdout")?;
    let dev_null_err = OpenOptions::new()
        .write(true)
        .open("/dev/null")
        .context("open /dev/null for stderr")?;
    unsafe {
        let _ = libc::dup2(dev_null_in.as_raw_fd(), libc::STDIN_FILENO);
        let _ = libc::dup2(dev_null_out.as_raw_fd(), libc::STDOUT_FILENO);
        let _ = libc::dup2(dev_null_err.as_raw_fd(), libc::STDERR_FILENO);
    }
    // setsid is best-effort; if we were already a session leader (e.g.
    // when launched via systemd) the call simply fails harmlessly.
    unsafe {
        libc::setsid();
    }
    Ok(())
}

#[cfg(windows)]
fn detach_stdio() -> Result<()> {
    // The parent supplied dedicated NUL handles with an explicit inheritance
    // list and verified Job breakaway before resuming us.
    Ok(())
}

#[cfg(not(any(unix, windows)))]
fn detach_stdio() -> Result<()> {
    Ok(())
}

/// Spawn a detached daemon child running the binary at `exe`. When
/// `predecessor_pid` is set, the child first waits for that process to
/// exit ([`DAEMON_REPLACEMENT_WAIT_ENV`]) — used by the auto-update
/// self-restart, where the on-disk binary has already been replaced, so
/// the child runs the new version.
#[cfg(unix)]
fn spawn_detached_at(
    exe: &Path,
    args: &StartArgs,
    predecessor_pid: Option<u32>,
) -> Result<DaemonChild> {
    use std::os::unix::process::CommandExt;
    let mut cmd = std::process::Command::new(exe);
    apply_start_args(&mut cmd, args);
    cmd.stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .env(DAEMONIZED_ENV, "1")
        .env_remove(DAEMON_REPLACEMENT_WAIT_ENV);
    if let Some(pid) = predecessor_pid {
        cmd.env(DAEMON_REPLACEMENT_WAIT_ENV, pid.to_string());
    }
    // Place the child into its own session before exec to fully detach.
    unsafe {
        cmd.pre_exec(|| {
            libc::setsid();
            Ok(())
        });
    }
    cmd.spawn().context("spawn detached daemon child")
}

#[cfg(windows)]
fn spawn_detached_at(
    exe: &Path,
    args: &StartArgs,
    predecessor_pid: Option<u32>,
) -> Result<DaemonChild> {
    windows::spawn(exe, args, predecessor_pid)
}

#[cfg(not(any(unix, windows)))]
fn spawn_detached_at(
    _exe: &Path,
    _args: &StartArgs,
    _predecessor_pid: Option<u32>,
) -> Result<DaemonChild> {
    Err(anyhow::anyhow!(
        "detached daemon spawn is not supported on this platform"
    ))
}

fn apply_start_args(cmd: &mut std::process::Command, args: &StartArgs) {
    cmd.arg("daemon").arg("start");
    if let Some(p) = args.port {
        cmd.arg("--port").arg(p.to_string());
    }
    if let Some(d) = args.session_idle {
        cmd.arg("--session-idle").arg(format_duration(d));
    }
    if let Some(d) = args.daemon_idle {
        let value = if d == DISABLED_DAEMON_IDLE {
            "never".to_string()
        } else {
            format_duration(d)
        };
        cmd.arg("--daemon-idle").arg(value);
    }
}

fn format_duration(d: Duration) -> String {
    let secs = d.as_secs();
    let millis = d.subsec_millis();
    if millis != 0 {
        format!("{}ms", d.as_millis())
    } else {
        format!("{secs}s")
    }
}

fn validate_existing_start(args: &StartArgs, status: &StatusResult) -> Result<()> {
    if let Some(port) = args.port
        && status.ws_port != port
    {
        return Err(anyhow::anyhow!(
            "daemon already running on ws port {}; use `bsk daemon restart --port {port}` to change it",
            status.ws_port
        ));
    }
    if args.session_idle.is_some() || args.daemon_idle.is_some() {
        return Err(anyhow::anyhow!(
            "daemon already running; use `bsk daemon restart` to apply idle timeout changes"
        ));
    }
    Ok(())
}

#[cfg(unix)]
fn send_term(pid: u32) -> Result<()> {
    use nix::sys::signal::{Signal, kill};
    use nix::unistd::Pid;
    kill(Pid::from_raw(pid as i32), Signal::SIGTERM)
        .map_err(|e| anyhow::anyhow!("kill -TERM {pid}: {e}"))
}

#[cfg(windows)]
fn send_term(pid: u32) -> Result<()> {
    send_kill(pid)
}

#[cfg(not(any(unix, windows)))]
fn send_term(_pid: u32) -> Result<()> {
    Ok(())
}

#[cfg(unix)]
fn send_kill(pid: u32) -> Result<()> {
    use nix::sys::signal::{Signal, kill};
    use nix::unistd::Pid;
    kill(Pid::from_raw(pid as i32), Signal::SIGKILL)
        .map_err(|e| anyhow::anyhow!("kill -KILL {pid}: {e}"))
}

#[cfg(windows)]
fn send_kill(pid: u32) -> Result<()> {
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::Threading::{OpenProcess, PROCESS_TERMINATE, TerminateProcess};
    unsafe {
        let handle = OpenProcess(PROCESS_TERMINATE, 0, pid);
        if handle.is_null() {
            return Err(anyhow::anyhow!("OpenProcess({pid}) failed"));
        }
        let _ = TerminateProcess(handle, 1);
        let _ = CloseHandle(handle);
    }
    Ok(())
}

#[cfg(not(any(unix, windows)))]
fn send_kill(_pid: u32) -> Result<()> {
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn daemon_logging_flags_select_console_filter() {
        assert_eq!(DaemonLogging::default().stderr_filter(), "info");
        assert_eq!(
            DaemonLogging {
                quiet: true,
                verbose: 0
            }
            .stderr_filter(),
            "warn"
        );
        assert_eq!(
            DaemonLogging {
                quiet: false,
                verbose: 1
            }
            .stderr_filter(),
            "info,bsk=debug"
        );
        assert_eq!(
            DaemonLogging {
                quiet: false,
                verbose: 2
            }
            .stderr_filter(),
            "info,bsk=trace"
        );
        assert_eq!(
            DaemonLogging {
                quiet: true,
                verbose: 2
            }
            .stderr_filter(),
            "warn"
        );
    }

    // A gated real daemon makes the launcher/other-client interleaving
    // deterministic, without test hooks or timing knobs in the shipped CLI.
    #[test]
    #[ignore = "subprocess entry point"]
    fn lifecycle_daemon_process() {
        let home = paths::bsk_home().unwrap();
        let deadline = Instant::now() + Duration::from_secs(10);
        while !home.join("resume-child").exists() {
            assert!(
                Instant::now() < deadline,
                "test did not release daemon gate"
            );
            std::thread::sleep(Duration::from_millis(5));
        }
        let mut config = DaemonConfig::new(0);
        config.daemon_idle = Duration::from_secs(10);
        run_foreground(config, DaemonLogging::default()).unwrap();
    }

    fn gated_daemon() -> DaemonChild {
        let mut command = std::process::Command::new(std::env::current_exe().unwrap());
        command.args([
            "--exact",
            "daemon::start::tests::lifecycle_daemon_process",
            "--ignored",
            "--nocapture",
        ]);
        let home = paths::bsk_home().unwrap();
        #[cfg(not(windows))]
        {
            command
                .env("HOME", home)
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .spawn()
                .unwrap()
        }
        #[cfg(windows)]
        {
            let mut env: Vec<_> = std::env::vars_os()
                .filter(|(key, _)| {
                    let key = key.to_string_lossy();
                    !key.eq_ignore_ascii_case("HOME") && !key.eq_ignore_ascii_case("USERPROFILE")
                })
                .collect();
            env.push(("HOME".into(), home.as_os_str().to_owned()));
            env.push(("USERPROFILE".into(), home.into_os_string()));
            let input = std::fs::File::open("NUL").unwrap();
            let output = std::fs::File::options().write(true).open("NUL").unwrap();
            crate::windows_process::spawn(
                command.get_program(),
                &windows::command_line(
                    std::iter::once(command.get_program()).chain(command.get_args()),
                ),
                &env,
                [&input, &output, &output],
                windows_sys::Win32::System::Threading::CREATE_NO_WINDOW,
            )
            .unwrap()
        }
    }

    struct StopTestDaemon;

    impl Drop for StopTestDaemon {
        fn drop(&mut self) {
            // Also release the gated fixture on an assertion failure. Its idle
            // timeout bounds its lifetime if it cannot be reached for cleanup.
            release_test_daemon();
            let _ = probe::wait_for_ready(Duration::from_secs(1));
            let _ = run_stop();
        }
    }

    fn release_test_daemon() {
        std::fs::write(paths::bsk_home().unwrap().join("resume-child"), []).unwrap();
    }

    #[test]
    fn launcher_timeout_preserves_daemon_reused_by_another_client() {
        crate::daemon::test_support::isolated(
            concat!(
                module_path!(),
                "::launcher_timeout_preserves_daemon_reused_by_another_client"
            ),
            || {
                let _cleanup = StopTestDaemon;
                let child = gated_daemon();
                // Launcher A has spawned the child but is not allowed to continue
                // its readiness wait until client B has successfully reused it.
                release_test_daemon();
                let ready = probe::wait_for_ready(Duration::from_secs(5)).unwrap();
                let pid = ready.info.pid;
                drop(ready);
                run_start(StartArgs::default(), DaemonLogging::default()).unwrap();
                // Resume A with an expired budget, exactly as after SIGSTOP/SIGCONT.
                let error =
                    wait_for_background(child, &StartArgs::default(), Instant::now()).unwrap_err();
                assert!(format!("{error:#}").contains("failed to become ready"));
                let Probe::Ready(after) = probe::probe(Duration::from_secs(1)).unwrap() else {
                    panic!("launcher timeout killed the daemon already reused by B");
                };
                assert_eq!(after.status.pid, pid);
            },
        );
    }

    #[test]
    fn launcher_timeout_before_publication_allows_child_to_finish() {
        crate::daemon::test_support::isolated(
            concat!(
                module_path!(),
                "::launcher_timeout_before_publication_allows_child_to_finish"
            ),
            || {
                let _cleanup = StopTestDaemon;
                let child = gated_daemon();
                assert!(!paths::info_path().unwrap().exists());
                assert!(wait_for_background(child, &StartArgs::default(), Instant::now()).is_err());
                // Absence of discovery at the deadline is not cancellation authority:
                // the daemon can publish immediately afterwards and become shared.
                release_test_daemon();
                let ready = probe::wait_for_ready(Duration::from_secs(5)).unwrap();
                let pid = ready.status.pid;
                drop(ready);
                run_start(StartArgs::default(), DaemonLogging::default()).unwrap();
                let Probe::Ready(after) = probe::probe(Duration::from_secs(1)).unwrap() else {
                    panic!("daemon must be reusable after the launcher's timeout");
                };
                assert_eq!(after.status.pid, pid);
            },
        );
    }

    #[test]
    fn launcher_port_mismatch_preserves_shared_daemon() {
        crate::daemon::test_support::isolated(
            concat!(
                module_path!(),
                "::launcher_port_mismatch_preserves_shared_daemon"
            ),
            || {
                let _cleanup = StopTestDaemon;
                let child = gated_daemon();
                release_test_daemon();
                let ready = probe::wait_for_ready(Duration::from_secs(5)).unwrap();
                let pid = ready.status.pid;
                let wrong_port = (ready.status.ws_port % u16::MAX) + 1;
                drop(ready);
                run_start(StartArgs::default(), DaemonLogging::default()).unwrap();
                let args = StartArgs {
                    port: Some(wrong_port),
                    ..Default::default()
                };
                let error =
                    wait_for_background(child, &args, Instant::now() + Duration::from_secs(3))
                        .unwrap_err();
                assert!(format!("{error:#}").contains("expected"));
                let Probe::Ready(after) = probe::probe(Duration::from_secs(1)).unwrap() else {
                    panic!("a caller's port mismatch killed the shared daemon");
                };
                assert_eq!(after.status.pid, pid);
            },
        );
    }

    #[cfg(unix)]
    #[test]
    fn disowned_child_is_reaped_while_the_launcher_stays_alive() {
        let child = std::process::Command::new("/bin/sh")
            .args(["-c", "exit 0"])
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .unwrap();
        let pid = child.id();
        disown_daemon(child);
        let deadline = Instant::now() + Duration::from_secs(3);
        // kill(pid, 0) also sees zombies; disappearance proves wait() reaped it.
        while lockfile::pid_alive(pid) {
            assert!(
                Instant::now() < deadline,
                "disowned child remained a zombie"
            );
            std::thread::sleep(Duration::from_millis(10));
        }
    }

    #[cfg(unix)]
    #[test]
    fn background_start_losing_race_preserves_winner_protocol_and_legacy_envelope_mode() {
        use serde_json::{Value, json};
        use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
        use tokio::net::UnixListener;

        crate::daemon::test_support::isolated(
            concat!(
                module_path!(),
                "::background_start_losing_race_preserves_winner_protocol_and_legacy_envelope_mode"
            ),
            || {
                let home = paths::bsk_home().unwrap();
                let winner_sock = home.join("winner-legacy.sock");
                let winner_sock_for_srv = winner_sock.clone();
                let winner_sock_str = winner_sock.to_string_lossy().into_owned();
                let (ready_tx, ready_rx) = std::sync::mpsc::sync_channel(1);

                let srv = std::thread::spawn(move || {
                    let srv_rt = tokio::runtime::Builder::new_current_thread()
                        .enable_all()
                        .build()
                        .unwrap();
                    srv_rt.block_on(async move {
                        let listener = UnixListener::bind(&winner_sock_for_srv).unwrap();
                        ready_tx.send(()).unwrap();
                        let (stream, _) = listener.accept().await.unwrap();
                        let (read, mut write) = stream.into_split();
                        let mut reader = BufReader::new(read);
                        let mut line = String::new();
                        reader.read_line(&mut line).await.unwrap();
                        let raw: Value = serde_json::from_str(line.trim_end()).unwrap();
                        assert_eq!(raw["method"], "system.status");
                        // Concurrent pre-envelope winner advertises protocol "2.1" and omits `ipc_envelope`.
                        let reply = json!({
                            "id": raw["id"],
                            "result": {
                                "daemon_version": "0.5.0",
                                "protocol_version": "2.1",
                                "pid": std::process::id(),
                                "uptime_secs": 1,
                                "ws_port": 52892,
                                "sock_path": winner_sock_str,
                                "browsers": [],
                                "sessions": []
                            }
                        });
                        let mut bytes = serde_json::to_vec(&reply).unwrap();
                        bytes.push(b'\n');
                        write.write_all(&bytes).await.unwrap();
                        write.flush().await.unwrap();
                    });
                });

                ready_rx.recv().unwrap();
                let winner_info = daemon_info::DaemonInfo::now(
                    std::process::id(),
                    winner_sock.clone(),
                    52892,
                    "0.5.0",
                )
                .with_protocol_version("2.1");
                daemon_info::write(&winner_info).unwrap();

                // Simulate our losing launcher child exiting on `daemon.lock` while the
                // concurrent pre-envelope winner answers `wait_for_ready`.
                let losing_child = std::process::Command::new("/bin/sh")
                    .args(["-c", "exit 0"])
                    .stdin(std::process::Stdio::null())
                    .stdout(std::process::Stdio::null())
                    .stderr(std::process::Stdio::null())
                    .spawn()
                    .unwrap();

                // Seed stale `true` beforehand to prove `wait_for_background` -> `probe`
                // records `false` and `ensure_daemon_with_protocol` never clobbers it back to `true`.
                crate::ipc_client::record_endpoint_ipc_envelope(&winner_sock, true);

                let (resolved_info, resolved_proto) = wait_for_background(
                    losing_child,
                    &StartArgs::default(),
                    Instant::now() + Duration::from_secs(3),
                )
                .unwrap();
                srv.join().unwrap();

                assert_eq!(resolved_info.sock_path, winner_sock);
                assert_eq!(resolved_proto, "2.1");
                assert!(
                    !crate::ipc_client::endpoint_supports_ipc_envelope(&winner_sock),
                    "winning pre-envelope daemon must keep ipc_envelope=false"
                );
            },
        );
    }

    #[test]
    fn stopping_rejects_replacement_metadata_with_or_without_a_held_lock() {
        crate::daemon::test_support::isolated(
            concat!(
                module_path!(),
                "::stopping_rejects_replacement_metadata_with_or_without_a_held_lock"
            ),
            || {
                let expected = daemon_info::DaemonInfo::now(
                    123,
                    paths::bsk_home().unwrap().join("unused.sock"),
                    12345,
                    env!("CARGO_PKG_VERSION"),
                );
                let mut replacement = expected.clone();
                replacement.pid += 1;
                daemon_info::write(&replacement).unwrap();
                for held in [true, false] {
                    let _lock = held.then(|| lockfile::acquire().unwrap());
                    let error = wait_for_stopped(&expected, Duration::from_secs(1)).unwrap_err();
                    assert!(
                        error
                            .to_string()
                            .contains("daemon instance changed while stopping")
                    );
                    assert_eq!(daemon_info::read().unwrap(), Some(replacement.clone()));
                    assert!(paths::lock_path().unwrap().exists());
                }
            },
        );
    }

    #[test]
    fn format_duration_round_trips_seconds_and_millis() {
        assert_eq!(format_duration(Duration::from_secs(5)), "5s");
        assert_eq!(format_duration(Duration::from_millis(750)), "750ms");
    }

    #[test]
    fn restart_start_args_preserve_the_running_config() {
        let cfg = DaemonConfig {
            ws_port: 0,
            session_idle: Duration::from_secs(11),
            daemon_idle: Duration::from_secs(22),
            ..DaemonConfig::new(0)
        };
        // The port actually bound, not the configured `--port 0`.
        let args = restart_start_args(&cfg, 1234).unwrap();
        assert_eq!(args.port, Some(1234));
        assert!(!args.foreground);
        assert_eq!(args.session_idle, Some(Duration::from_secs(11)));
        assert_eq!(args.daemon_idle, Some(Duration::from_secs(22)));
    }

    #[test]
    fn cli_restart_args_preserve_previous_port_unless_overridden() {
        // Without `--port`, restart preserves the previously bound port (e.g. custom admin lane).
        let preserved = resolve_cli_restart_args(StartArgs::default(), Some(52203));
        assert_eq!(preserved.port, Some(52203));
        assert_eq!(preserved.resolved_port(), 52203);

        // Explicit `--port` on `bsk daemon restart --port ...` takes precedence.
        let overridden = resolve_cli_restart_args(
            StartArgs {
                port: Some(53000),
                ..Default::default()
            },
            Some(52203),
        );
        assert_eq!(overridden.port, Some(53000));

        // When no daemon was running (or port was 0), fall back to the default port.
        let absent = resolve_cli_restart_args(StartArgs::default(), None);
        assert_eq!(absent.port, None);
        assert_eq!(absent.resolved_port(), bsk_protocol::DEFAULT_DAEMON_PORT);

        let zero = resolve_cli_restart_args(StartArgs::default(), Some(0));
        assert_eq!(zero.port, None);
        assert_eq!(zero.resolved_port(), bsk_protocol::DEFAULT_DAEMON_PORT);
    }

    #[test]
    fn only_detached_daemons_install_updates_themselves() {
        use crate::cli::update::AutoUpdatePolicy;
        assert_eq!(auto_update_policy(true, true), AutoUpdatePolicy::Install);
        assert_eq!(
            auto_update_policy(true, false),
            AutoUpdatePolicy::HostManaged
        );
        assert_eq!(auto_update_policy(false, true), AutoUpdatePolicy::Disabled);
        assert_eq!(auto_update_policy(false, false), AutoUpdatePolicy::Disabled);
        assert!(!DaemonConfig::new(0).detached);
        assert!(!DaemonConfig::from(&StartArgs::default()).detached);
    }

    #[test]
    fn automatic_restart_rejects_server_configuration() {
        let mut cfg = DaemonConfig::new(0);
        cfg.server = StartArgs {
            mode: crate::cli::daemon::DaemonMode::Server,
            public_url: Some("wss://browser.example/extension".into()),
            ..Default::default()
        }
        .server_config()
        .unwrap();
        assert!(restart_start_args(&cfg, bsk_protocol::DEFAULT_DAEMON_PORT).is_err());
    }

    #[test]
    fn ipc_close_restarts_the_idle_window_atomically() {
        let started = Instant::now();
        let idle = Duration::from_secs(10);
        let mut activity = IpcActivityState::new(started);

        activity.opened(started);
        let closed_at = started + Duration::from_secs(30);
        assert!(
            !activity.should_exit_for_idle(closed_at, idle),
            "an open IPC connection must hold the daemon alive"
        );

        activity.closed(closed_at);
        assert_eq!(activity.active_connections, 0);
        assert_eq!(activity.last_activity, closed_at);
        assert!(!activity.should_exit_for_idle(closed_at, idle));
        assert!(!activity.should_exit_for_idle(closed_at + idle - Duration::from_millis(1), idle));
        assert!(activity.should_exit_for_idle(closed_at + idle, idle));
    }

    #[test]
    fn ipc_activity_keeps_the_daemon_alive_until_a_full_idle_interval_passes() {
        let started = Instant::now();
        let idle = Duration::from_secs(10);
        let mut activity = IpcActivityState::new(started);
        let request_at = started + Duration::from_secs(20);

        activity.touch(request_at);
        assert!(!activity.should_exit_for_idle(request_at + Duration::from_secs(9), idle));
        assert!(activity.should_exit_for_idle(request_at + idle, idle));
    }

    #[test]
    fn prune_old_daemon_logs_keeps_newest_daily_files_and_preserves_other_files() {
        let dir = tempfile::tempdir().unwrap();
        for day in 1..=20 {
            let name = format!("daemon.log.2026-11-{day:02}");
            std::fs::write(dir.path().join(name), b"line\n").unwrap();
        }
        std::fs::write(dir.path().join("other.log"), b"keep\n").unwrap();
        std::fs::write(dir.path().join("daemon.log.custom"), b"keep\n").unwrap();

        prune_old_daemon_logs(dir.path(), MAX_DAEMON_LOG_FILES);

        for day in 1..=6 {
            assert!(
                !dir.path()
                    .join(format!("daemon.log.2026-11-{day:02}"))
                    .exists(),
                "oldest daily log day {day} should have been pruned"
            );
        }
        for day in 7..=20 {
            assert!(
                dir.path()
                    .join(format!("daemon.log.2026-11-{day:02}"))
                    .exists(),
                "recent daily log day {day} should be retained"
            );
        }
        assert!(dir.path().join("other.log").exists());
        assert!(dir.path().join("daemon.log.custom").exists());
    }

    #[test]
    fn handover_gate_blocks_restart_when_sessions_active_and_rejects_new_starts_when_draining() {
        use crate::daemon::browsers::BrowserId;
        use crate::daemon::sessions::{Session, SessionId, SessionRegistry};

        let sessions = SessionRegistry::new();
        sessions.insert(Session {
            controller: None,
            interaction: None,
            id: SessionId("live".into()),
            browser_id: BrowserId("b1".into()),
            agent_window_id: Some(1),
            created_at_ms: 0,
        });
        assert!(
            !sessions.try_begin_handover(),
            "handover must defer when a session became active during update download/install"
        );

        sessions.remove(&SessionId("live".into()));
        assert!(
            sessions.try_begin_handover(),
            "handover gate must arm once zero sessions remain"
        );
        assert!(
            sessions
                .reserve_id(BrowserId("b1".into()), 8, || 0)
                .is_none(),
            "new session starts must be rejected while handover is draining"
        );

        sessions.cancel_handover();
        assert!(
            sessions
                .reserve_id(BrowserId("b1".into()), 8, || 0)
                .is_some(),
            "cancelling handover after spawn failure must restore session creation"
        );
    }
}
