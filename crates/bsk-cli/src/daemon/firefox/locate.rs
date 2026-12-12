//! R-01: Locate the exact Firefox profile and running process for a connected
//! extension (`moz-extension://<UUID>`) and run platform / policy preflight (7.1).

use std::collections::HashMap;
use std::path::{Path, PathBuf};

use anyhow::{Context, Result, anyhow};
use serde::{Deserialize, Serialize};

/// Resolved Firefox profile directory and running instance metadata.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FirefoxInstanceInfo {
    pub profile_dir: PathBuf,
    pub pid: u32,
    pub executable: PathBuf,
    pub args: Vec<String>,
    pub has_remote_debugging_arg: bool,
}

/// Reason why a host environment cannot support Firefox enhanced mode (D5 / 7.1).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum UnsupportedReason {
    SnapSandbox,
    FlatpakSandbox,
    EnterpriseRemoteAgentDisabled,
    ProcessNotFound(String),
    ProfileNotFound(String),
}

impl UnsupportedReason {
    pub fn code(&self) -> &'static str {
        match self {
            Self::SnapSandbox => "snap_sandbox",
            Self::FlatpakSandbox => "flatpak_sandbox",
            Self::EnterpriseRemoteAgentDisabled => "enterprise_policy_disabled",
            Self::ProcessNotFound(_) => "process_not_found",
            Self::ProfileNotFound(_) => "profile_not_found",
        }
    }

    pub fn message(&self) -> String {
        match self {
            Self::SnapSandbox => {
                "Firefox installed via Snap is sandboxed and cannot be restarted with RemoteAgent by bsk. Install Firefox from the official Mozilla tarball or apt repository."
                    .into()
            }
            Self::FlatpakSandbox => {
                "Firefox installed via Flatpak is sandboxed and cannot be restarted with RemoteAgent by bsk."
                    .into()
            }
            Self::EnterpriseRemoteAgentDisabled => {
                "Firefox RemoteAgent is disabled by enterprise policy (remote.policy.disabled)."
                    .into()
            }
            Self::ProcessNotFound(detail) => format!("Could not locate Firefox process: {detail}"),
            Self::ProfileNotFound(detail) => format!("Could not locate Firefox profile: {detail}"),
        }
    }
}

/// Extract the lowercase UUID from a `moz-extension://<UUID>` Origin header.
pub fn extract_moz_extension_uuid(origin: &str) -> Option<&str> {
    origin
        .strip_prefix("moz-extension://")
        .filter(|u| !u.is_empty())
}

/// Default Firefox root directories per OS that contain `profiles.ini`.
pub fn default_firefox_roots() -> Vec<PathBuf> {
    let mut roots = Vec::new();
    #[cfg(target_os = "macos")]
    {
        if let Some(home) = dirs::home_dir() {
            roots.push(home.join("Library/Application Support/Firefox"));
        }
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        if let Some(home) = dirs::home_dir() {
            roots.push(home.join(".mozilla/firefox"));
            roots.push(home.join("snap/firefox/common/.mozilla/firefox"));
            roots.push(home.join(".var/app/org.mozilla.firefox/.mozilla/firefox"));
        }
    }
    #[cfg(windows)]
    {
        if let Some(roaming) = dirs::config_dir() {
            roots.push(roaming.join("Mozilla").join("Firefox"));
        }
    }
    roots
}

/// Parse `profiles.ini` and return all profile directories listed in it.
pub fn parse_profiles_ini(root_dir: &Path, contents: &str) -> Vec<PathBuf> {
    let mut out = Vec::new();
    let mut in_profile = false;
    let mut path_val: Option<String> = None;
    let mut is_relative = true;

    let flush = |out: &mut Vec<PathBuf>, path_val: &mut Option<String>, is_relative: &mut bool| {
        if let Some(raw) = path_val.take() {
            let candidate = if *is_relative {
                root_dir.join(&raw)
            } else {
                PathBuf::from(&raw)
            };
            out.push(candidate);
        }
        *is_relative = true;
    };

    for raw_line in contents.lines() {
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with('#') || line.starts_with(';') {
            continue;
        }
        if line.starts_with('[') && line.ends_with(']') {
            if in_profile {
                flush(&mut out, &mut path_val, &mut is_relative);
            }
            let section = &line[1..line.len() - 1];
            in_profile = section.starts_with("Profile");
            continue;
        }
        if !in_profile {
            continue;
        }
        if let Some((key, val)) = line.split_once('=') {
            match key.trim() {
                "Path" => path_val = Some(val.trim().to_string()),
                "IsRelative" => is_relative = val.trim() != "0",
                _ => {}
            }
        }
    }
    if in_profile {
        flush(&mut out, &mut path_val, &mut is_relative);
    }
    out
}

/// Parse `user_pref("extensions.webextensions.uuids", "{...}");` from a profile's `prefs.js`.
pub fn parse_webextension_uuids_from_prefs(prefs_contents: &str) -> HashMap<String, String> {
    for line in prefs_contents.lines() {
        let trimmed = line.trim();
        let Some(rest) = trimmed.strip_prefix("user_pref(\"extensions.webextensions.uuids\"")
        else {
            continue;
        };
        let Some((_, after_comma)) = rest.split_once(',') else {
            continue;
        };
        let after_comma = after_comma.trim();
        let Some(json_str_literal) = after_comma.strip_suffix(");") else {
            continue;
        };
        if let Ok(inner_json) = serde_json::from_str::<String>(json_str_literal.trim())
            && let Ok(map) = serde_json::from_str::<HashMap<String, String>>(&inner_json)
        {
            return map;
        }
    }
    HashMap::new()
}

/// Check whether `<profile_dir>/prefs.js` maps any installed extension to `origin_uuid`.
pub fn profile_matches_origin_uuid(profile_dir: &Path, origin_uuid: &str) -> bool {
    let prefs_path = profile_dir.join("prefs.js");
    let Ok(prefs) = std::fs::read_to_string(&prefs_path) else {
        return false;
    };
    let uuids = parse_webextension_uuids_from_prefs(&prefs);
    uuids.values().any(|u| u.eq_ignore_ascii_case(origin_uuid))
}

/// Find the profile directory whose `prefs.js` maps an extension to `origin_uuid`.
pub fn find_profile_by_origin_uuid(roots: &[PathBuf], origin_uuid: &str) -> Option<PathBuf> {
    for root in roots {
        let ini_path = root.join("profiles.ini");
        let Ok(ini_contents) = std::fs::read_to_string(&ini_path) else {
            continue;
        };
        for profile_dir in parse_profiles_ini(root, &ini_contents) {
            if profile_matches_origin_uuid(&profile_dir, origin_uuid) {
                return Some(profile_dir);
            }
        }
    }
    None
}

/// Extract a custom `--profile <dir>` / `-profile <dir>` (or `--profile=<dir>`) path from argv.
pub fn extract_profile_dir_from_args(args: &[String]) -> Option<PathBuf> {
    let mut iter = args.iter();
    while let Some(arg) = iter.next() {
        if arg.eq_ignore_ascii_case("--profile") || arg.eq_ignore_ascii_case("-profile") {
            if let Some(dir) = iter.next()
                && !dir.is_empty()
            {
                return Some(PathBuf::from(dir));
            }
        } else if let Some((flag, value)) = arg.split_once('=')
            && (flag.eq_ignore_ascii_case("--profile") || flag.eq_ignore_ascii_case("-profile"))
            && !value.is_empty()
        {
            return Some(PathBuf::from(value));
        }
    }
    None
}

/// Fallback for Firefox instances launched with a custom `--profile <dir>` not listed in `profiles.ini`.
pub fn find_profile_by_running_processes(origin_uuid: &str) -> Option<PathBuf> {
    #[cfg(target_os = "macos")]
    {
        let output = std::process::Command::new("ps")
            .args(["-ax", "-o", "pid=,comm="])
            .output()
            .ok()?;
        let stdout = String::from_utf8_lossy(&output.stdout);
        for line in stdout.lines() {
            let trimmed = line.trim();
            let Some((pid_str, comm)) = trimmed.split_once(char::is_whitespace) else {
                continue;
            };
            if !comm.to_ascii_lowercase().contains("firefox") {
                continue;
            }
            let Ok(pid) = pid_str.trim().parse::<u32>() else {
                continue;
            };
            let Ok((_, args)) = read_process_command_line(pid) else {
                continue;
            };
            if let Some(profile_dir) = extract_profile_dir_from_args(&args)
                && profile_matches_origin_uuid(&profile_dir, origin_uuid)
            {
                return Some(profile_dir);
            }
        }
        None
    }

    #[cfg(target_os = "linux")]
    {
        let entries = std::fs::read_dir("/proc").ok()?;
        for entry in entries.flatten() {
            let name = entry.file_name();
            let Some(name_str) = name.to_str() else {
                continue;
            };
            if !name_str.bytes().all(|b| b.is_ascii_digit()) {
                continue;
            }
            let Ok(raw) = std::fs::read(entry.path().join("cmdline")) else {
                continue;
            };
            let tokens: Vec<String> = raw
                .split(|&b| b == 0)
                .filter(|s| !s.is_empty())
                .map(|s| String::from_utf8_lossy(s).into_owned())
                .collect();
            let Some(exe) = tokens.first() else {
                continue;
            };
            if !exe.to_ascii_lowercase().contains("firefox") {
                continue;
            }
            let args = &tokens[1..];
            if let Some(profile_dir) = extract_profile_dir_from_args(args)
                && profile_matches_origin_uuid(&profile_dir, origin_uuid)
            {
                return Some(profile_dir);
            }
        }
        None
    }

    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let ps = "$p = Get-CimInstance Win32_Process -Filter \"Name LIKE '%firefox%'\"; foreach ($x in $p) { if ($x.CommandLine) { Write-Output ($x.ExecutablePath + \"`t\" + $x.CommandLine) } }";
        let output = std::process::Command::new("powershell")
            .args(["-NoProfile", "-NonInteractive", "-Command", ps])
            .creation_flags(CREATE_NO_WINDOW)
            .output()
            .ok()?;
        let stdout = String::from_utf8_lossy(&output.stdout);
        for line in stdout.lines() {
            let (exe_str, cmdline) = line.split_once('\t').unwrap_or(("", line));
            let args = extract_windows_args(Path::new(exe_str.trim()), cmdline.trim());
            if let Some(profile_dir) = extract_profile_dir_from_args(&args)
                && profile_matches_origin_uuid(&profile_dir, origin_uuid)
            {
                return Some(profile_dir);
            }
        }
        None
    }
}

/// Early sandbox preflight using only `profile_dir` so Snap/Flatpak environments
/// report `snap_sandbox`/`flatpak_sandbox` even when PID namespace isolation prevents
/// reading `/proc/<pid>/exe`.
fn check_profile_sandbox(profile_dir: &Path) -> std::result::Result<(), UnsupportedReason> {
    let prof_str = profile_dir.to_string_lossy();
    if prof_str.contains("/snap/") {
        return Err(UnsupportedReason::SnapSandbox);
    }
    if prof_str.contains("/.var/app/") || std::env::var_os("FLATPAK_ID").is_some() {
        return Err(UnsupportedReason::FlatpakSandbox);
    }
    Ok(())
}

/// Inspect the executable path, environment, and `prefs.js` for unsupported environments (D5 / 7.1).
pub fn check_platform_support(
    executable: &Path,
    profile_dir: &Path,
    prefs_contents: Option<&str>,
) -> std::result::Result<(), UnsupportedReason> {
    let exe_str = executable.to_string_lossy();
    let prof_str = profile_dir.to_string_lossy();
    if exe_str.contains("/snap/") || prof_str.contains("/snap/") {
        return Err(UnsupportedReason::SnapSandbox);
    }
    if exe_str.starts_with("/app/")
        || prof_str.contains("/.var/app/")
        || std::env::var_os("FLATPAK_ID").is_some()
    {
        return Err(UnsupportedReason::FlatpakSandbox);
    }
    if let Some(prefs) = prefs_contents
        && prefs.contains("user_pref(\"remote.policy.disabled\", true)")
    {
        return Err(UnsupportedReason::EnterpriseRemoteAgentDisabled);
    }
    Ok(())
}

/// Check whether a process command line carries `--remote-debugging-port` (or `-remote-debugging-port`).
pub fn has_remote_debugging_flag(args: &[String]) -> bool {
    args.iter().any(|arg| {
        arg == "--remote-debugging-port"
            || arg == "-remote-debugging-port"
            || arg.starts_with("--remote-debugging-port=")
            || arg.starts_with("-remote-debugging-port=")
    })
}

/// Always re-query the live PID holding the profile lock (`parent.lock` / `.parentlock`).
/// Never caches PIDs across restarts (7.1).
pub fn find_pid_for_profile(profile_dir: &Path) -> Result<u32> {
    #[cfg(unix)]
    {
        // Linux often maintains a `lock` symlink formatted as `127.0.1.1:+<pid>`.
        // Validate liveness so a stale symlink after a crash does not mislead lookup.
        let symlink_lock = profile_dir.join("lock");
        if let Ok(target) = std::fs::read_link(&symlink_lock)
            && let Some(raw) = target.to_str()
            && let Some((_, pid_str)) = raw.rsplit_once(":+")
            && let Ok(pid) = pid_str.parse::<u32>()
            && pid > 0
            && super::quit::is_process_alive(pid)
        {
            return Ok(pid);
        }

        let parentlock = profile_dir.join(".parentlock");
        if !parentlock.exists() {
            return Err(anyhow!(
                "profile lock {} does not exist",
                parentlock.display()
            ));
        }
        let output = std::process::Command::new("lsof")
            .arg("-t")
            .arg(&parentlock)
            .output()
            .with_context(|| format!("run lsof on {}", parentlock.display()))?;
        let stdout = String::from_utf8_lossy(&output.stdout);
        for line in stdout.lines() {
            if let Ok(pid) = line.trim().parse::<u32>()
                && pid > 0
            {
                return Ok(pid);
            }
        }
        Err(anyhow!("no running process holds {}", parentlock.display()))
    }

    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let parentlock = profile_dir.join("parent.lock");
        let ps = format!(
            "$p = '{}'; Add-Type -TypeDefinition @'\n\
            using System; using System.Runtime.InteropServices;\n\
            public class RmHelper {{\n\
              [DllImport(\"rstrtmgr.dll\", CharSet=CharSet.Unicode)] public static extern int RmStartSession(out uint h, int f, string k);\n\
              [DllImport(\"rstrtmgr.dll\", CharSet=CharSet.Unicode)] public static extern int RmRegisterResources(uint h, uint n, string[] r, uint na, IntPtr a, uint ns, string[] s);\n\
              [DllImport(\"rstrtmgr.dll\")] public static extern int RmGetList(uint h, out uint needed, ref uint count, [In, Out] RM_PROCESS_INFO[] info, ref uint reasons);\n\
              [DllImport(\"rstrtmgr.dll\")] public static extern int RmEndSession(uint h);\n\
              [StructLayout(LayoutKind.Sequential)] public struct RM_UNIQUE_PROCESS {{ public int dwProcessId; public System.Runtime.InteropServices.ComTypes.FILETIME ProcessStartTime; }}\n\
              [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)] public struct RM_PROCESS_INFO {{ public RM_UNIQUE_PROCESS Process; [MarshalAs(UnmanagedType.ByValTStr, SizeConst=256)] public string strAppName; [MarshalAs(UnmanagedType.ByValTStr, SizeConst=64)] public string strServiceShortName; public int ApplicationType; public uint AppStatus; public uint TSSessionId; [MarshalAs(UnmanagedType.Bool)] public bool bRestartable; }}\n\
            }}\n\
            '@; [uint32]$h = 0; $rc = [RmHelper]::RmStartSession([ref]$h, 0, [Guid]::NewGuid().ToString()); if ($rc -ne 0) {{ exit $rc }}; try {{ [RmHelper]::RmRegisterResources($h, 1, @($p), 0, [IntPtr]::Zero, 0, $null) | Out-Null; [uint32]$need = 0; [uint32]$cnt = 0; [uint32]$r = 0; [RmHelper]::RmGetList($h, [ref]$need, [ref]$cnt, $null, [ref]$r) | Out-Null; if ($need -gt 0) {{ $arr = New-Object RmHelper+RM_PROCESS_INFO[] $need; [uint32]$cnt = $need; [RmHelper]::RmGetList($h, [ref]$need, [ref]$cnt, $arr, [ref]$r) | Out-Null; if ($cnt -gt 0) {{ Write-Output $arr[0].Process.dwProcessId }} }} }} finally {{ [RmHelper]::RmEndSession($h) | Out-Null }}",
            parentlock.to_string_lossy().replace('\'', "''")
        );
        let output = std::process::Command::new("powershell")
            .args(["-NoProfile", "-NonInteractive", "-Command", &ps])
            .creation_flags(CREATE_NO_WINDOW)
            .output()
            .context("query Windows Restart Manager for parent.lock")?;
        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr);
            return Err(anyhow!(
                "Windows Restart Manager query failed for {}: {stderr}",
                parentlock.display()
            ));
        }
        let stdout = String::from_utf8_lossy(&output.stdout);
        for line in stdout.lines() {
            if let Ok(pid) = line.trim().parse::<u32>()
                && pid > 0
            {
                return Ok(pid);
            }
        }
        Err(anyhow!("no running process holds {}", parentlock.display()))
    }
}

/// Read the executable path and full argv of a running PID.
pub fn read_process_command_line(pid: u32) -> Result<(PathBuf, Vec<String>)> {
    #[cfg(target_os = "linux")]
    {
        let raw_exe = std::fs::read_link(format!("/proc/{pid}/exe"))
            .with_context(|| format!("read /proc/{pid}/exe"))?;
        let exe_str = raw_exe.to_string_lossy();
        let exe = match exe_str.strip_suffix(" (deleted)") {
            Some(clean) => PathBuf::from(clean),
            None => raw_exe,
        };
        let raw = std::fs::read(format!("/proc/{pid}/cmdline"))
            .with_context(|| format!("read /proc/{pid}/cmdline"))?;
        let parts: Vec<String> = raw
            .split(|&b| b == 0)
            .filter(|s| !s.is_empty())
            .map(|s| String::from_utf8_lossy(s).into_owned())
            .collect();
        let args = if parts.len() > 1 {
            parts[1..].to_vec()
        } else {
            Vec::new()
        };
        Ok((exe, args))
    }

    #[cfg(target_os = "macos")]
    {
        read_macos_procargs2(pid)
    }

    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let ps = format!(
            "$p = Get-CimInstance Win32_Process -Filter 'ProcessId = {pid}'; if ($p) {{ Write-Output $p.ExecutablePath; Write-Output $p.CommandLine }}"
        );
        let output = std::process::Command::new("powershell")
            .args(["-NoProfile", "-NonInteractive", "-Command", &ps])
            .creation_flags(CREATE_NO_WINDOW)
            .output()
            .with_context(|| format!("query command line for pid {pid}"))?;
        let stdout = String::from_utf8_lossy(&output.stdout);
        let mut lines = stdout.lines();
        let exe = PathBuf::from(lines.next().unwrap_or_default().trim());
        let cmdline = lines.next().unwrap_or_default().trim();
        if exe.as_os_str().is_empty() {
            return Err(anyhow!("process {pid} not found"));
        }
        let args = extract_windows_args(&exe, cmdline);
        Ok((exe, args))
    }
}

#[cfg(target_os = "macos")]
fn read_macos_procargs2(pid: u32) -> Result<(PathBuf, Vec<String>)> {
    let mut mib = [libc::CTL_KERN, libc::KERN_PROCARGS2, pid as libc::c_int];
    let mut size: libc::size_t = 0;
    let rc = unsafe {
        libc::sysctl(
            mib.as_mut_ptr(),
            mib.len() as libc::c_uint,
            std::ptr::null_mut(),
            &mut size,
            std::ptr::null_mut(),
            0,
        )
    };
    if rc != 0 || size < 4 {
        return Err(anyhow!(
            "process {pid} not found or inaccessible via sysctl"
        ));
    }
    let mut buf = vec![0u8; size];
    let rc = unsafe {
        libc::sysctl(
            mib.as_mut_ptr(),
            mib.len() as libc::c_uint,
            buf.as_mut_ptr().cast(),
            &mut size,
            std::ptr::null_mut(),
            0,
        )
    };
    if rc != 0 || size < 4 {
        return Err(anyhow!("failed to read KERN_PROCARGS2 for pid {pid}"));
    }
    buf.truncate(size);
    parse_macos_procargs2(&buf).ok_or_else(|| anyhow!("malformed KERN_PROCARGS2 for pid {pid}"))
}

/// Parse Darwin `KERN_PROCARGS2` layout:
/// `[argc: i32][exec_path\0][\0 padding...][argv[0]\0][argv[1]\0]...[argv[argc-1]\0]`.
#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
fn parse_macos_procargs2(buf: &[u8]) -> Option<(PathBuf, Vec<String>)> {
    if buf.len() < 4 {
        return None;
    }
    let argc = i32::from_ne_bytes(buf[0..4].try_into().ok()?);
    if argc < 0 {
        return None;
    }
    let rest = &buf[4..];
    let exec_end = rest.iter().position(|&b| b == 0)?;
    let exec_path = String::from_utf8_lossy(&rest[..exec_end]).into_owned();
    if exec_path.is_empty() {
        return None;
    }
    let mut pos = exec_end;
    while pos < rest.len() && rest[pos] == 0 {
        pos += 1;
    }
    let mut argv = Vec::with_capacity(argc as usize);
    for _ in 0..argc {
        if pos >= rest.len() {
            break;
        }
        let end = rest[pos..]
            .iter()
            .position(|&b| b == 0)
            .map_or(rest.len(), |i| pos + i);
        argv.push(String::from_utf8_lossy(&rest[pos..end]).into_owned());
        pos = end.saturating_add(1);
    }
    let args = if argv.len() > 1 {
        argv[1..].to_vec()
    } else {
        Vec::new()
    };
    Some((PathBuf::from(exec_path), args))
}

/// Parse a Windows command line following Win32 `CommandLineToArgvW` rules:
/// backslashes are preserved verbatim except immediately before a double quote.
#[cfg_attr(not(any(windows, test)), allow(dead_code))]
pub fn split_windows_command_line(raw: &str) -> Vec<String> {
    let mut out = Vec::new();
    let chars: Vec<char> = raw.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        while i < chars.len() && chars[i].is_whitespace() {
            i += 1;
        }
        if i >= chars.len() {
            break;
        }
        let mut arg = String::new();
        let mut in_quotes = false;
        while i < chars.len() {
            let c = chars[i];
            if c == '\\' {
                let mut slashes = 0;
                while i < chars.len() && chars[i] == '\\' {
                    slashes += 1;
                    i += 1;
                }
                if i < chars.len() && chars[i] == '"' {
                    for _ in 0..(slashes / 2) {
                        arg.push('\\');
                    }
                    if slashes % 2 == 1 {
                        arg.push('"');
                        i += 1;
                    } else {
                        in_quotes = !in_quotes;
                        i += 1;
                    }
                } else {
                    for _ in 0..slashes {
                        arg.push('\\');
                    }
                }
            } else if c == '"' {
                if in_quotes && i + 1 < chars.len() && chars[i + 1] == '"' {
                    arg.push('"');
                    i += 2;
                } else {
                    in_quotes = !in_quotes;
                    i += 1;
                }
            } else if c.is_whitespace() && !in_quotes {
                break;
            } else {
                arg.push(c);
                i += 1;
            }
        }
        out.push(arg);
    }
    out
}

/// Extract argv[1..] from a Windows `Win32_Process.CommandLine`, safely handling
/// unquoted executable paths containing spaces (e.g. `C:\Program Files\Mozilla Firefox\firefox.exe`).
#[cfg_attr(not(any(windows, test)), allow(dead_code))]
fn extract_windows_args(exe: &Path, cmdline: &str) -> Vec<String> {
    let trimmed = cmdline.trim_start();
    let exe_str = exe.to_string_lossy();
    if !exe_str.is_empty() && !trimmed.starts_with('"') {
        let lower_cmd = trimmed.to_ascii_lowercase();
        let lower_exe = exe_str.to_ascii_lowercase();
        if lower_cmd.starts_with(&lower_exe) {
            let rest = &trimmed[exe_str.len()..];
            if rest.is_empty() || rest.starts_with(char::is_whitespace) {
                return split_windows_command_line(rest);
            }
        }
    }
    split_windows_command_line(trimmed)
        .into_iter()
        .skip(1)
        .collect()
}

/// End-to-end resolution: Origin -> profile -> sandbox preflight -> live PID -> executable & args -> policy check.
pub fn locate_firefox_for_origin(
    origin: &str,
) -> std::result::Result<FirefoxInstanceInfo, UnsupportedReason> {
    let uuid = extract_moz_extension_uuid(origin).ok_or_else(|| {
        UnsupportedReason::ProfileNotFound(format!("origin '{origin}' is not a moz-extension UUID"))
    })?;
    let roots = default_firefox_roots();
    let profile_dir = find_profile_by_origin_uuid(&roots, uuid)
        .or_else(|| find_profile_by_running_processes(uuid))
        .ok_or_else(|| {
            UnsupportedReason::ProfileNotFound(format!(
                "no Firefox profile matching extension UUID {uuid}"
            ))
        })?;
    // Check sandbox markers from the profile path before PID lookup so Flatpak/Snap
    // report the actionable sandbox error instead of `process_not_found`.
    check_profile_sandbox(&profile_dir)?;
    let pid = find_pid_for_profile(&profile_dir)
        .map_err(|e| UnsupportedReason::ProcessNotFound(e.to_string()))?;
    let (executable, args) = read_process_command_line(pid)
        .map_err(|e| UnsupportedReason::ProcessNotFound(e.to_string()))?;
    let prefs_contents = std::fs::read_to_string(profile_dir.join("prefs.js")).ok();
    check_platform_support(&executable, &profile_dir, prefs_contents.as_deref())?;
    let has_remote_debugging_arg = has_remote_debugging_flag(&args);
    Ok(FirefoxInstanceInfo {
        profile_dir,
        pid,
        executable,
        args,
        has_remote_debugging_arg,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    #[test]
    fn parses_relative_and_absolute_profiles_ini() {
        let root = Path::new("/Users/me/Firefox");
        let ini = r#"
[General]
StartWithLastProfile=1

[Profile0]
Name=default-release
IsRelative=1
Path=Profiles/abc.default-release
Default=1

[Profile1]
Name=custom
IsRelative=0
Path=/tmp/custom-ff
"#;
        let profiles = parse_profiles_ini(root, ini);
        assert_eq!(
            profiles,
            vec![
                PathBuf::from("/Users/me/Firefox/Profiles/abc.default-release"),
                PathBuf::from("/tmp/custom-ff"),
            ]
        );
    }

    #[test]
    fn extracts_uuid_map_and_matches_profile() {
        let tmp = TempDir::new().unwrap();
        let root = tmp.path();
        let prof = root.join("Profiles/p1");
        std::fs::create_dir_all(&prof).unwrap();
        std::fs::write(
            root.join("profiles.ini"),
            "[Profile0]\nIsRelative=1\nPath=Profiles/p1\n",
        )
        .unwrap();
        std::fs::write(
            prof.join("prefs.js"),
            r#"user_pref("extensions.webextensions.uuids", "{\"wxg_prc_cpg@tencent.com\":\"123e4567-e89b-42d3-a456-426614174000\"}");"#,
        )
        .unwrap();

        let found = find_profile_by_origin_uuid(
            &[root.to_path_buf()],
            "123e4567-e89b-42d3-a456-426614174000",
        );
        assert_eq!(found, Some(prof));
        assert_eq!(
            find_profile_by_origin_uuid(
                &[root.to_path_buf()],
                "00000000-0000-0000-0000-000000000000"
            ),
            None
        );
    }

    #[test]
    fn detects_snap_flatpak_and_enterprise_policy() {
        assert_eq!(
            check_platform_support(
                Path::new("/snap/firefox/current/usr/lib/firefox/firefox"),
                Path::new("/home/u/snap/firefox/common/.mozilla/firefox/p1"),
                None,
            ),
            Err(UnsupportedReason::SnapSandbox)
        );
        assert_eq!(
            check_platform_support(
                Path::new("/app/lib/firefox/firefox"),
                Path::new("/home/u/.var/app/org.mozilla.firefox/.mozilla/firefox/p1"),
                None,
            ),
            Err(UnsupportedReason::FlatpakSandbox)
        );
        assert_eq!(
            check_platform_support(
                Path::new("/Applications/Firefox.app/Contents/MacOS/firefox"),
                Path::new("/Users/u/Library/Application Support/Firefox/Profiles/p1"),
                Some("user_pref(\"remote.policy.disabled\", true);"),
            ),
            Err(UnsupportedReason::EnterpriseRemoteAgentDisabled)
        );
    }

    #[test]
    fn detects_remote_debugging_flag_variants() {
        assert!(has_remote_debugging_flag(&[
            "--remote-debugging-port=0".into()
        ]));
        assert!(has_remote_debugging_flag(&[
            "-remote-debugging-port".into(),
            "9222".into()
        ]));
        assert!(!has_remote_debugging_flag(&["-P".into(), "default".into()]));
    }

    #[test]
    fn extracts_custom_profile_dir_from_cli_args() {
        assert_eq!(
            extract_profile_dir_from_args(&[
                "-no-remote".into(),
                "--profile".into(),
                "/tmp/ff-custom".into(),
            ]),
            Some(PathBuf::from("/tmp/ff-custom"))
        );
        assert_eq!(
            extract_profile_dir_from_args(&["-profile".into(), "/tmp/ff-short".into()]),
            Some(PathBuf::from("/tmp/ff-short"))
        );
        assert_eq!(
            extract_profile_dir_from_args(&["--profile=/tmp/ff-eq".into()]),
            Some(PathBuf::from("/tmp/ff-eq"))
        );
        assert_eq!(
            extract_profile_dir_from_args(&["-P".into(), "default".into()]),
            None
        );
    }

    #[test]
    fn preserves_spaces_and_backslashes_in_macos_and_windows_command_lines() {
        let mut buf = Vec::new();
        buf.extend_from_slice(&3i32.to_ne_bytes());
        buf.extend_from_slice(
            b"/Applications/Firefox Developer Edition.app/Contents/MacOS/firefox\0\0\0",
        );
        buf.extend_from_slice(
            b"/Applications/Firefox Developer Edition.app/Contents/MacOS/firefox\0",
        );
        buf.extend_from_slice(b"--profile\0");
        buf.extend_from_slice(
            b"/Users/alice/Library/Application Support/Firefox/Profiles/abc.dev\0",
        );
        let (exe, args) = parse_macos_procargs2(&buf).unwrap();
        assert_eq!(
            exe,
            PathBuf::from("/Applications/Firefox Developer Edition.app/Contents/MacOS/firefox")
        );
        assert_eq!(
            args,
            vec![
                "--profile",
                "/Users/alice/Library/Application Support/Firefox/Profiles/abc.dev",
            ]
        );

        let win_exe = Path::new(r"C:\Program Files\Mozilla Firefox\firefox.exe");
        let win_args = extract_windows_args(
            win_exe,
            r#"C:\Program Files\Mozilla Firefox\firefox.exe --profile "C:\Users\Alice Smith\AppData\Roaming\Mozilla\Firefox\Profiles\p1" -osint"#,
        );
        assert_eq!(
            win_args,
            vec![
                "--profile",
                r"C:\Users\Alice Smith\AppData\Roaming\Mozilla\Firefox\Profiles\p1",
                "-osint",
            ]
        );
    }
}
