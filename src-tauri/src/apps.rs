//! Installed application index (Win32 + UWP): Start Menu, Desktop shortcuts, and Registry.
use crate::{
    db, icons,
    matcher::{self, Keys},
    paths,
};
use parking_lot::RwLock;
use serde::{Deserialize, Serialize};
use std::{
    collections::{HashMap, HashSet},
    ffi::c_void,
    os::windows::process::CommandExt,
    path::{Path, PathBuf},
    process::Command,
    sync::LazyLock,
};
use walkdir::WalkDir;
use windows::core::{Interface, HSTRING, PCWSTR, PWSTR};
use windows::Win32::Foundation::ERROR_SUCCESS;
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CoTaskMemFree, IPersistFile, CLSCTX_INPROC_SERVER,
    COINIT_APARTMENTTHREADED, STGM,
};
use windows::Win32::System::Registry::{
    RegCloseKey, RegEnumKeyExW, RegOpenKeyExW, RegQueryValueExW, HKEY, HKEY_CURRENT_USER,
    HKEY_LOCAL_MACHINE, KEY_READ, KEY_WOW64_32KEY, KEY_WOW64_64KEY, REG_DWORD, REG_EXPAND_SZ,
    REG_SAM_FLAGS, REG_SZ, REG_VALUE_TYPE,
};
use windows::Win32::UI::Shell::{
    FOLDERID_Desktop, FOLDERID_PublicDesktop, IShellLinkW, SHGetKnownFolderPath, ShellLink,
    KF_FLAG_DEFAULT,
};

const CREATE_NO_WINDOW: u32 = 0x0800_0000;

thread_local! {
    static COM: () = unsafe { let _ = CoInitializeEx(None, COINIT_APARTMENTTHREADED); };
}

#[derive(Deserialize)]
struct RawApp {
    #[serde(rename = "Name")]
    name: Option<String>,
    #[serde(rename = "AppID")]
    app_id: Option<String>,
    #[serde(rename = "ExePath")]
    exe_path: Option<String>,
}

struct Candidate {
    name: String,
    id: String,
    path: Option<String>,
    dedupe_by_path: bool,
}

struct Entry {
    id: String,
    name: String,
    path: Option<String>,
    keys: Keys,
}

#[derive(Serialize, Clone)]
pub struct AppItem {
    pub id: String,
    pub name: String,
    pub path: Option<String>,
    pub icon: Option<String>,
}

static APPS: LazyLock<RwLock<Vec<Entry>>> = LazyLock::new(|| RwLock::new(Vec::new()));
static ICONS: LazyLock<RwLock<HashMap<String, String>>> =
    LazyLock::new(|| RwLock::new(HashMap::new()));

fn is_path(id: &str) -> bool {
    id.len() > 2 && id.as_bytes()[1] == b':'
}

fn parsing_name(id: &str) -> String {
    if is_path(id) {
        id.to_string()
    } else {
        format!("shell:AppsFolder\\{id}")
    }
}

fn expand_env_vars(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(start) = rest.find('%') {
        out.push_str(&rest[..start]);
        let after = &rest[start + 1..];
        if let Some(end) = after.find('%') {
            let var = &after[..end];
            if !var.is_empty() {
                if let Ok(val) = std::env::var(var) {
                    out.push_str(&val);
                    rest = &after[end + 1..];
                    continue;
                }
            }
            out.push('%');
            out.push_str(var);
            out.push('%');
            rest = &after[end + 1..];
        } else {
            out.push_str(&rest[start..]);
            rest = "";
            break;
        }
    }
    out.push_str(rest);
    out
}

fn normalize_path(raw: &str) -> String {
    let s = expand_env_vars(raw.trim().trim_matches('"').trim()).replace('/', "\\");
    let is_unc = s.starts_with("\\\\");
    let mut out = String::with_capacity(s.len());
    let mut prev_sep = false;
    for (i, ch) in s.chars().enumerate() {
        if ch == '\\' {
            if !prev_sep || (is_unc && i < 2) {
                out.push(ch);
                prev_sep = true;
            }
        } else {
            out.push(ch);
            prev_sep = false;
        }
    }
    out.trim_end_matches('\\').to_string()
}

/// Parses a Registry `DisplayIcon` value like `"C:\App\foo.exe",0` or `C:\App\foo.exe,-1`.
fn parse_display_icon(raw: &str) -> Option<String> {
    let mut s = raw.trim();
    if s.is_empty() {
        return None;
    }
    if s.starts_with('"') && s.ends_with('"') && s.len() >= 2 {
        s = &s[1..s.len() - 1];
    }
    if let Some((prefix, idx)) = s.rsplit_once(',') {
        if idx.trim().parse::<i32>().is_ok() {
            s = prefix.trim();
        }
    }
    let normalized = normalize_path(s);
    if normalized.is_empty() {
        None
    } else {
        Some(normalized)
    }
}

fn is_exe_path(path: &str) -> bool {
    Path::new(path)
        .extension()
        .map(|e| e.eq_ignore_ascii_case("exe"))
        .unwrap_or(false)
}

fn is_launchable_lnk_target(path: &str) -> bool {
    Path::new(path)
        .extension()
        .map(|e| e.eq_ignore_ascii_case("exe") || e.eq_ignore_ascii_case("appref-ms"))
        .unwrap_or(false)
}

/// Resolves KnownFolder GUID prefixes returned by `Get-StartApps` into real filesystem paths.
fn expand_known_folder_id(id: &str) -> Option<String> {
    if is_path(id) && Path::new(id).exists() {
        return Some(normalize_path(id));
    }
    let windir = std::env::var("SystemRoot")
        .or_else(|_| std::env::var("WINDIR"))
        .unwrap_or_else(|_| r"C:\Windows".to_string());
    let map = [
        ("{6D809377-6AF0-444B-8957-A3773F02200E}", std::env::var("ProgramW6432").ok()),
        ("{7C5A40EF-A0FB-4BFC-874A-C0F2E0B9FA8E}", std::env::var("ProgramFiles(x86)").ok()),
        ("{905E63B6-C1BF-494E-B29C-65B732D3D21A}", std::env::var("ProgramFiles").ok()),
        ("{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}", Some(format!(r"{windir}\System32"))),
        ("{D65231B0-B2F1-4857-A4CE-A8E7C6EA7D27}", Some(format!(r"{windir}\SysWOW64"))),
        ("{F38BF404-1D43-42F2-9305-67DE0B28FC23}", Some(windir)),
        ("{F1B32785-6FBA-4FCF-9D55-7B8E7F157091}", std::env::var("LOCALAPPDATA").ok()),
        ("{3EB685DB-65F9-4CF6-A03A-E3EF65729F3D}", std::env::var("APPDATA").ok()),
        ("{5E6C858F-0E22-4760-9AFE-EA3317B67173}", std::env::var("USERPROFILE").ok()),
        ("{62AB5D82-FDC1-4DC3-A9DD-070D1D495D97}", std::env::var("ProgramData").ok()),
    ];
    let upper = id.to_uppercase();
    for (guid, root) in map {
        if upper.starts_with(guid) {
            let root = root?;
            let rest = &id[guid.len()..];
            let full = normalize_path(&format!("{root}{rest}"));
            if Path::new(&full).exists() {
                return Some(full);
            }
        }
    }
    None
}

/// Uses `Get-StartApps` enriched with Start Menu `.lnk` target resolution & Appx install locations.
fn start_apps() -> Vec<Candidate> {
    let script = r#"
[Console]::OutputEncoding=[System.Text.Encoding]::UTF8
$lnkMap = @{}
$wsh = New-Object -ComObject WScript.Shell
foreach ($root in @("$env:ProgramData\Microsoft\Windows\Start Menu", "$env:APPDATA\Microsoft\Windows\Start Menu")) {
  if (Test-Path $root) {
    Get-ChildItem -Path $root -Recurse -Include *.lnk,*.exe,*.appref-ms -ErrorAction SilentlyContinue | ForEach-Object {
      $key = $_.BaseName.ToLowerInvariant()
      if (-not $lnkMap.ContainsKey($key)) {
        if ($_.Extension -ieq '.lnk') {
          try {
            $t = $wsh.CreateShortcut($_.FullName).TargetPath
            if ($t -and (Test-Path $t)) { $lnkMap[$key] = $t } else { $lnkMap[$key] = $_.FullName }
          } catch { $lnkMap[$key] = $_.FullName }
        } else {
          $lnkMap[$key] = $_.FullName
        }
      }
    }
  }
}
$appxMap = @{}
try {
  Get-AppxPackage -ErrorAction SilentlyContinue | ForEach-Object {
    if ($_.PackageFamilyName -and $_.InstallLocation) { $appxMap[$_.PackageFamilyName] = $_.InstallLocation }
  }
} catch {}
$res = foreach ($a in (Get-StartApps)) {
  $p = $null
  $k = if ($a.Name) { $a.Name.ToLowerInvariant() } else { '' }
  if ($lnkMap.ContainsKey($k)) { $p = $lnkMap[$k] }
  elseif ($a.AppID -and $a.AppID.Contains('!')) {
    $pfn = $a.AppID.Split('!')[0]
    if ($appxMap.ContainsKey($pfn)) { $p = $appxMap[$pfn] }
  }
  [PSCustomObject]@{ Name = $a.Name; AppID = $a.AppID; ExePath = $p }
}
ConvertTo-Json -Compress -InputObject @($res)
"#;
    let out = Command::new("powershell.exe")
        .args(["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script])
        .creation_flags(CREATE_NO_WINDOW)
        .output();
    let Ok(out) = out else { return vec![] };
    let s = String::from_utf8_lossy(&out.stdout);
    let s = s.trim_start_matches('\u{feff}').trim();
    serde_json::from_str::<Vec<RawApp>>(s)
        .unwrap_or_default()
        .into_iter()
        .filter_map(|r| {
            let name = r.name?;
            let id = r.app_id?;
            let path = expand_known_folder_id(&id)
                .or_else(|| r.exe_path.filter(|p| !p.is_empty()).map(|p| normalize_path(&p)));
            Some(Candidate {
                name,
                id,
                path,
                dedupe_by_path: false,
            })
        })
        .collect()
}

/// Resolves a `.lnk` file's `(target_path, arguments)` via COM `IShellLinkW`.
fn resolve_lnk(lnk: &Path) -> Option<(String, String)> {
    COM.with(|_| {});
    unsafe {
        let link: IShellLinkW =
            CoCreateInstance(&ShellLink, None, CLSCTX_INPROC_SERVER).ok()?;
        let pf: IPersistFile = link.cast().ok()?;
        pf.Load(&HSTRING::from(lnk.as_os_str()), STGM(0)).ok()?;

        let mut target_buf = [0u16; 1024];
        link.GetPath(&mut target_buf, std::ptr::null_mut(), 0).ok()?;
        let t_end = target_buf.iter().position(|&c| c == 0).unwrap_or(target_buf.len());
        let target = normalize_path(&String::from_utf16_lossy(&target_buf[..t_end]));
        if target.is_empty() {
            return None;
        }

        let mut args_buf = [0u16; 1024];
        let args = if link.GetArguments(&mut args_buf).is_ok() {
            let a_end = args_buf.iter().position(|&c| c == 0).unwrap_or(args_buf.len());
            String::from_utf16_lossy(&args_buf[..a_end]).trim().to_string()
        } else {
            String::new()
        };
        Some((target, args))
    }
}

fn known_folder_path(id: &windows::core::GUID) -> Option<PathBuf> {
    unsafe {
        let raw: PWSTR = SHGetKnownFolderPath(id, KF_FLAG_DEFAULT, None).ok()?;
        let s = raw.to_string().ok();
        CoTaskMemFree(Some(raw.0 as *const c_void));
        s.filter(|p| !p.is_empty()).map(PathBuf::from)
    }
}

/// Fallback: scan Start menu shortcut folders when `Get-StartApps` is unavailable.
fn scan_start_menu() -> Vec<Candidate> {
    let mut dirs = vec![];
    if let Ok(p) = std::env::var("ProgramData") {
        dirs.push(format!("{p}\\Microsoft\\Windows\\Start Menu\\Programs"));
    }
    if let Ok(p) = std::env::var("APPDATA") {
        dirs.push(format!("{p}\\Microsoft\\Windows\\Start Menu\\Programs"));
    }
    let mut out = vec![];
    for d in dirs {
        for e in WalkDir::new(d).max_depth(4).into_iter().flatten() {
            let p = e.path();
            if !p.is_file() {
                continue;
            }
            let ext = p
                .extension()
                .map(|x| x.to_string_lossy().to_lowercase())
                .unwrap_or_default();
            if !matches!(ext.as_str(), "lnk" | "exe" | "appref-ms") {
                continue;
            }
            let Some(stem) = p.file_stem() else { continue };
            let name = stem.to_string_lossy().into_owned();
            let full = normalize_path(&p.to_string_lossy());
            if ext == "lnk" {
                let target = resolve_lnk(p)
                    .map(|(t, _)| t)
                    .filter(|t| Path::new(t).exists())
                    .unwrap_or_else(|| full.clone());
                out.push(Candidate {
                    name,
                    id: full,
                    path: Some(target),
                    dedupe_by_path: false,
                });
            } else {
                out.push(Candidate {
                    name,
                    id: full.clone(),
                    path: Some(full),
                    dedupe_by_path: false,
                });
            }
        }
    }
    out
}

/// Scans current user and public Desktop `.lnk` shortcuts pointing to executable apps.
fn scan_desktop() -> Vec<Candidate> {
    let mut dirs = Vec::new();
    if let Some(d) = known_folder_path(&FOLDERID_Desktop)
        .or_else(|| std::env::var("USERPROFILE").ok().map(|h| PathBuf::from(h).join("Desktop")))
    {
        dirs.push(d);
    }
    if let Some(d) = known_folder_path(&FOLDERID_PublicDesktop)
        .or_else(|| std::env::var("PUBLIC").ok().map(|h| PathBuf::from(h).join("Desktop")))
    {
        if !dirs
            .iter()
            .any(|x| x.to_string_lossy().eq_ignore_ascii_case(&d.to_string_lossy()))
        {
            dirs.push(d);
        }
    }

    let mut out = Vec::new();
    for dir in dirs {
        let Ok(rd) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in rd.flatten() {
            let p = entry.path();
            if !p.is_file() {
                continue;
            }
            let is_lnk = p
                .extension()
                .map(|e| e.eq_ignore_ascii_case("lnk"))
                .unwrap_or(false);
            if !is_lnk {
                continue;
            }
            let Some(name) = p.file_stem().map(|s| s.to_string_lossy().trim().to_string()) else {
                continue;
            };
            let Some((target, args)) = resolve_lnk(&p) else {
                continue;
            };
            if !Path::new(&target).is_file() || !is_launchable_lnk_target(&target) {
                continue;
            }
            if is_uninstaller_exe(&target) {
                continue;
            }
            let lnk_path = normalize_path(&p.to_string_lossy());
            let (id, dedupe_by_path) = if args.is_empty() && is_exe_path(&target) {
                (target.clone(), true)
            } else {
                (lnk_path, false)
            };
            out.push(Candidate {
                name,
                id,
                path: Some(target),
                dedupe_by_path,
            });
        }
    }
    out
}

struct RegKey(HKEY);
impl Drop for RegKey {
    fn drop(&mut self) {
        unsafe {
            let _ = RegCloseKey(self.0);
        }
    }
}

fn reg_open_read(root: HKEY, subkey: &str, flags: REG_SAM_FLAGS) -> Option<RegKey> {
    let mut handle = HKEY::default();
    let st = unsafe {
        RegOpenKeyExW(
            root,
            &HSTRING::from(subkey),
            Some(0),
            flags,
            &mut handle,
        )
    };
    (st == ERROR_SUCCESS).then_some(RegKey(handle))
}

fn reg_enum_subkeys(key: HKEY) -> Vec<String> {
    let mut out = Vec::new();
    let mut idx = 0u32;
    let mut buf = [0u16; 512];
    loop {
        let mut len = buf.len() as u32;
        let st = unsafe {
            RegEnumKeyExW(
                key,
                idx,
                Some(PWSTR(buf.as_mut_ptr())),
                &mut len,
                None,
                None,
                None,
                None,
            )
        };
        if st != ERROR_SUCCESS {
            break;
        }
        out.push(String::from_utf16_lossy(&buf[..len as usize]));
        idx += 1;
    }
    out
}

fn reg_read_string(key: HKEY, name: Option<&str>) -> Option<String> {
    let hname = name.map(HSTRING::from);
    let pname = hname
        .as_ref()
        .map(|h| PCWSTR(h.as_ptr()))
        .unwrap_or(PCWSTR::null());
    let mut ty = REG_VALUE_TYPE(0);
    let mut size = 0u32;
    let st = unsafe { RegQueryValueExW(key, pname, None, Some(&mut ty), None, Some(&mut size)) };
    if st != ERROR_SUCCESS || size == 0 || size > 16 * 1024 {
        return None;
    }
    if ty != REG_SZ && ty != REG_EXPAND_SZ {
        return None;
    }
    let mut buf = vec![0u16; (size as usize).div_ceil(2)];
    let st = unsafe {
        RegQueryValueExW(
            key,
            pname,
            None,
            Some(&mut ty),
            Some(buf.as_mut_ptr() as *mut u8),
            Some(&mut size),
        )
    };
    if st != ERROR_SUCCESS {
        return None;
    }
    let end = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
    let s = String::from_utf16_lossy(&buf[..end]).trim().to_string();
    (!s.is_empty()).then_some(s)
}

fn reg_read_dword(key: HKEY, name: &str) -> Option<u32> {
    let hname = HSTRING::from(name);
    let mut ty = REG_VALUE_TYPE(0);
    let mut val = 0u32;
    let mut size = std::mem::size_of::<u32>() as u32;
    let st = unsafe {
        RegQueryValueExW(
            key,
            PCWSTR(hname.as_ptr()),
            None,
            Some(&mut ty),
            Some(&mut val as *mut u32 as *mut u8),
            Some(&mut size),
        )
    };
    (st == ERROR_SUCCESS && ty == REG_DWORD).then_some(val)
}

/// Strips unambiguous version/architecture suffixes from Registry `Uninstall` DisplayName.
fn clean_uninstall_name(raw: &str) -> String {
    let mut s = raw.trim().to_string();
    for suffix in [" (User)", " (x64)", " (x86)", " (64-bit)", " (32-bit)"] {
        let slen = suffix.len();
        if s.len() > slen
            && s.as_bytes()[s.len() - slen..].eq_ignore_ascii_case(suffix.as_bytes())
        {
            s.truncate(s.len() - slen);
            s = s.trim_end().to_string();
        }
    }
    if let Some(pos) = s
        .as_bytes()
        .windows(" version ".len())
        .rposition(|w| w.eq_ignore_ascii_case(b" version "))
    {
        let tail = s[pos + " version ".len()..].trim();
        if tail.chars().next().is_some_and(|c| c.is_ascii_digit()) {
            s.truncate(pos);
            s = s.trim_end().to_string();
        }
    }
    if let Some(pos) = s.rfind(" 版本 ") {
        let tail = s[pos + " 版本 ".len()..].trim();
        if tail.chars().next().is_some_and(|c| c.is_ascii_digit()) {
            s.truncate(pos);
            s = s.trim_end().to_string();
        }
    }
    // Strip trailing dotted version token like " 2.37.0" or " v1.2.3" (never bare integers like "Battlefield 1").
    if let Some((head, last)) = s.rsplit_once(' ') {
        let v = last.trim_start_matches(['v', 'V']);
        let is_dotted_ver = v.contains('.')
            && v.chars().next().is_some_and(|c| c.is_ascii_digit())
            && v.chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '+' | '_'));
        if is_dotted_ver && !head.trim().is_empty() {
            s = head.trim_end().to_string();
        }
    }
    s
}

/// Scans HKCU & HKLM `Uninstall` registry keys for installed desktop apps with a valid `.exe`.
fn scan_registry_uninstall() -> Vec<Candidate> {
    const SUBKEY: &str = r"SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall";
    let views = [
        (HKEY_CURRENT_USER, KEY_READ),
        (HKEY_LOCAL_MACHINE, KEY_READ | KEY_WOW64_64KEY),
        (HKEY_LOCAL_MACHINE, KEY_READ | KEY_WOW64_32KEY),
    ];
    let mut out = Vec::new();
    for (root, flags) in views {
        let Some(parent) = reg_open_read(root, SUBKEY, flags) else {
            continue;
        };
        for sub in reg_enum_subkeys(parent.0) {
            let Some(item) = reg_open_read(parent.0, &sub, flags) else {
                continue;
            };
            if reg_read_dword(item.0, "SystemComponent") == Some(1) {
                continue;
            }
            if reg_read_string(item.0, Some("ParentKeyName")).is_some()
                || reg_read_string(item.0, Some("ReleaseType")).is_some()
            {
                continue;
            }
            let Some(display_name) = reg_read_string(item.0, Some("DisplayName")) else {
                continue;
            };
            if is_registry_name_noise(&display_name) {
                continue;
            }
            let Some(icon_raw) = reg_read_string(item.0, Some("DisplayIcon")) else {
                continue;
            };
            let Some(exe) = parse_display_icon(&icon_raw) else {
                continue;
            };
            if !is_exe_path(&exe) || !Path::new(&exe).is_file() || is_registry_exe_noise(&exe) {
                continue;
            }
            let name = clean_uninstall_name(&display_name);
            if name.is_empty() || is_registry_name_noise(&name) {
                continue;
            }
            out.push(Candidate {
                name,
                id: exe.clone(),
                path: Some(exe),
                dedupe_by_path: true,
            });
        }
    }
    out
}

/// Scans HKCU & HKLM `App Paths` registry keys for registered executables.
fn scan_registry_app_paths() -> Vec<Candidate> {
    const SUBKEY: &str = r"SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths";
    let views = [
        (HKEY_CURRENT_USER, KEY_READ),
        (HKEY_LOCAL_MACHINE, KEY_READ | KEY_WOW64_64KEY),
        (HKEY_LOCAL_MACHINE, KEY_READ | KEY_WOW64_32KEY),
    ];
    let mut out = Vec::new();
    for (root, flags) in views {
        let Some(parent) = reg_open_read(root, SUBKEY, flags) else {
            continue;
        };
        for sub in reg_enum_subkeys(parent.0) {
            let Some(item) = reg_open_read(parent.0, &sub, flags) else {
                continue;
            };
            let Some(raw) = reg_read_string(item.0, None) else {
                continue;
            };
            let exe = normalize_path(&raw);
            if !is_exe_path(&exe) || !Path::new(&exe).is_file() || is_registry_exe_noise(&exe) {
                continue;
            }
            let name = Path::new(&sub)
                .file_stem()
                .map(|s| s.to_string_lossy().trim().to_string())
                .unwrap_or_default();
            if name.is_empty() || is_registry_name_noise(&name) {
                continue;
            }
            out.push(Candidate {
                name,
                id: exe.clone(),
                path: Some(exe),
                dedupe_by_path: true,
            });
        }
    }
    out
}

fn any_ascii_token(s: &str, pred: impl Fn(&str) -> bool) -> bool {
    s.split(|c: char| !c.is_ascii_alphanumeric())
        .filter(|t| !t.is_empty())
        .any(pred)
}

fn is_uninstaller_name(name: &str) -> bool {
    let trimmed = name.trim();
    if trimmed.starts_with("卸载")
        || trimmed.ends_with("卸载")
        || trimmed.contains("卸载程序")
        || trimmed.contains("卸载向导")
    {
        return true;
    }
    let lower = trimmed.to_lowercase();
    any_ascii_token(&lower, |t| t == "uninstall")
}

fn is_noise(name: &str, id: &str, path: Option<&str>) -> bool {
    let lid = id.to_lowercase();
    is_uninstaller_name(name)
        || path.is_some_and(is_uninstaller_exe)
        || (is_exe_path(id) && is_uninstaller_exe(id))
        || lid.starts_with("http://")
        || lid.starts_with("https://")
        || [".txt", ".chm", ".pdf", ".html", ".htm", ".rtf", ".md"]
            .iter()
            .any(|x| lid.ends_with(x))
}

fn is_uninstaller_exe(exe_path: &str) -> bool {
    let stem = Path::new(exe_path)
        .file_stem()
        .map(|s| s.to_string_lossy().to_lowercase())
        .unwrap_or_default();
    if stem.is_empty() {
        return false;
    }
    if stem == "uninstaller" || stem.starts_with("卸载") || stem.ends_with("卸载") {
        return true;
    }
    any_ascii_token(&stem, |t| {
        ["uninstall", "uninst", "unins"].iter().any(|prefix| {
            t.strip_prefix(prefix)
                .is_some_and(|rest| rest.is_empty() || rest.bytes().all(|b| b.is_ascii_digit()))
        })
    })
}

fn is_registry_name_noise(name: &str) -> bool {
    if is_uninstaller_name(name) {
        return true;
    }
    let l = name.to_lowercase();
    if any_ascii_token(&l, |t| t == "installer") {
        return true;
    }
    [
        "redistributable",
        "runtime",
        "运行库",
        "driver",
        "驱动",
        "sdk",
        "hotfix",
        "security update",
        "update for",
        "updater",
        "更新程序",
        "安装程序",
        "setup",
        "build tools",
        "生成工具",
        "language pack",
        "语言包",
    ]
    .iter()
    .any(|k| l.contains(k))
}

fn is_registry_exe_noise(exe_path: &str) -> bool {
    let l = exe_path.to_lowercase();
    let noisy_dirs = [
        r"\programdata\package cache\",
        r"\windows\",
        r"\windowsapps\",
        r"\common files\",
        r"\internet explorer\",
        r"\windows mail\",
        r"\windows kits\",
        r"\steamapps\common\",
        r"\installer\",
        r"\installer2\",
    ];
    if noisy_dirs.iter().any(|d| l.contains(d)) {
        return true;
    }
    if is_uninstaller_exe(exe_path) {
        return true;
    }
    let stem = Path::new(&l)
        .file_stem()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_default();
    if stem.is_empty() || stem.starts_with("mso") {
        return true;
    }
    [
        "setup",
        "install",
        "msiexec",
        "vcredist",
        "redist",
        "update",
        "crash",
        "reporter",
        "helper",
        "server",
        "service",
        "daemon",
        "clicktorun",
        "diag",
        "wabmig",
        "ssh-sign",
        "browsersupport",
        "mcp",
    ]
    .iter()
    .any(|k| stem.contains(k))
}

fn merge_candidates(primary: Vec<Candidate>, supplementary: Vec<Candidate>) -> Vec<Entry> {
    let mut seen_ids = HashSet::new();
    let mut seen_paths = HashSet::new();
    let mut entries = Vec::new();

    for c in primary {
        let name = c.name.trim();
        if name.is_empty() || is_noise(name, &c.id, c.path.as_deref()) {
            continue;
        }
        if !seen_ids.insert(normalize_path(&c.id).to_lowercase()) {
            continue;
        }
        let path = c.path.map(|p| normalize_path(&p)).filter(|p| !p.is_empty());
        if let Some(ref p) = path {
            seen_paths.insert(p.to_lowercase());
        }
        entries.push(Entry {
            keys: matcher::keys(name),
            id: c.id,
            name: name.to_string(),
            path,
        });
    }

    for c in supplementary {
        let name = c.name.trim();
        if name.is_empty() || is_noise(name, &c.id, c.path.as_deref()) {
            continue;
        }
        let id_key = normalize_path(&c.id).to_lowercase();
        let path = c.path.map(|p| normalize_path(&p)).filter(|p| !p.is_empty());
        let path_key = path.as_deref().map(str::to_lowercase);
        if seen_ids.contains(&id_key) {
            continue;
        }
        if c.dedupe_by_path {
            if let Some(ref pk) = path_key {
                if seen_paths.contains(pk) {
                    continue;
                }
            }
        }
        seen_ids.insert(id_key);
        if let Some(pk) = path_key {
            seen_paths.insert(pk);
        }
        entries.push(Entry {
            keys: matcher::keys(name),
            id: c.id,
            name: name.to_string(),
            path,
        });
    }

    entries
}

pub fn refresh() {
    let mut primary = start_apps();
    if primary.is_empty() {
        primary = scan_start_menu();
    }
    let mut supplementary = scan_desktop();
    supplementary.extend(scan_registry_uninstall());
    supplementary.extend(scan_registry_app_paths());

    let entries = merge_candidates(primary, supplementary);
    let ids: Vec<String> = entries.iter().map(|e| e.id.clone()).collect();
    let live: HashSet<String> = ids.iter().cloned().collect();
    *APPS.write() = entries;
    ICONS.write().retain(|id, _| live.contains(id));
    load_icons(ids);
}

fn load_icons(ids: Vec<String>) {
    let dir = paths::sub("icons");
    for id in ids {
        if ICONS.read().contains_key(&id) {
            continue;
        }
        let file = dir.join(format!("{:x}.png", md5::compute(id.as_bytes())));
        let png = std::fs::read(&file).ok().or_else(|| {
            let p = icons::shell_icon_png(&parsing_name(&id), 64)?;
            let _ = std::fs::write(&file, &p);
            Some(p)
        });
        if let Some(p) = png {
            ICONS.write().insert(id, icons::data_url(&p));
        }
    }
}

fn query_usage_key_from_hash(query_hash: &str, id: &str) -> String {
    format!("app-query:{}:{:x}", query_hash, md5::compute(id.as_bytes()))
}

fn query_usage_key(query: &str, id: &str) -> String {
    let normalized = query.trim().to_lowercase();
    query_usage_key_from_hash(&format!("{:x}", md5::compute(normalized.as_bytes())), id)
}

/// Record a successful selection for the query that produced it.
/// Callers should only record after launch succeeds; empty queries are not learned.
pub fn record_query_selection(query: &str, id: &str) {
    if !query.trim().is_empty() {
        db::record_usage(&query_usage_key(query, id));
    }
}

fn rank_entries<'a>(
    apps: &'a [Entry],
    query: &str,
    pinned: &[String],
    aliases: &HashMap<String, Vec<String>>,
    usage: impl Fn(&str) -> (i64, i64),
    boost: impl Fn(&str) -> i32,
) -> Vec<&'a Entry> {
    let query_hash = format!("{:x}", md5::compute(query.trim().to_lowercase().as_bytes()));
    let mut ranked: Vec<(i32, i32, i64, i64, &Entry)> = apps.iter().filter_map(|e| {
        if query.is_empty() {
            let key = format!("app:{}", e.id);
            let (count, last) = usage(&key);
            let pin = i32::from(pinned.contains(&key));
            (pin != 0 || count > 0).then_some((pin, 0, last, count, e))
        } else {
            let alias = aliases.get(&e.id).is_some_and(|names| names.iter().any(|name| name == query));
            let score = if alias { Some(1100) } else { matcher::score(query, &e.keys) };
            score.map(|score| {
                let key = format!("app:{}", e.id);
                let (_, last) = usage(&key);
                let learned = usage(&query_usage_key_from_hash(&query_hash, &e.id)).0.clamp(0, 30) as i32 * 20;
                (score, boost(&key) + learned, last, 0, e)
            })
        }
    }).collect();
    ranked.sort_by(|a, b| b.0.cmp(&a.0).then(b.1.cmp(&a.1)).then(b.2.cmp(&a.2)).then(b.3.cmp(&a.3))
        .then_with(|| a.4.keys.lname.cmp(&b.4.keys.lname))
        .then_with(|| a.4.id.cmp(&b.4.id)));
    ranked.into_iter().map(|(_, _, _, _, entry)| entry).collect()
}

pub fn search(query: &str, limit: usize) -> Vec<AppItem> {
    let q = query.trim().to_lowercase();
    let apps = APPS.read();
    let icons = ICONS.read();
    let to_item = |e: &Entry| AppItem {
        id: e.id.clone(),
        name: e.name.clone(),
        path: e.path.clone(),
        icon: icons.get(&e.id).cloned(),
    };

    let (pinned, aliases) = crate::config::app_preferences();
    let limit = if q.is_empty() { limit + pinned.len() } else { limit };
    rank_entries(&apps, &q, &pinned, &aliases, db::usage, db::usage_boost)
        .into_iter().take(limit).map(to_item).collect()
}

pub fn launch(id: &str) -> Result<(), String> {
    let target = if is_path(id) {
        id.to_string()
    } else {
        format!("shell:AppsFolder\\{id}")
    };
    Command::new("explorer.exe")
        .arg(target)
        .creation_flags(CREATE_NO_WINDOW)
        .spawn()
        .map(|_| ())
        .map_err(|e| format!("启动失败: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_display_icon_and_normalize_handles_quotes_indices_and_slashes() {
        assert_eq!(
            parse_display_icon(r"C:\Users\me\AppData\Local\Programs\magpie\magpie.exe,0").as_deref(),
            Some(r"C:\Users\me\AppData\Local\Programs\magpie\magpie.exe")
        );
        assert_eq!(
            parse_display_icon(r#""C:\Program Files\App\app.exe",0"#).as_deref(),
            Some(r"C:\Program Files\App\app.exe")
        );
        assert_eq!(
            parse_display_icon(r#""C:\Program Files\App\app.exe,-101""#).as_deref(),
            Some(r"C:\Program Files\App\app.exe")
        );
        assert_eq!(
            parse_display_icon(r"C:\Program Files\SnowShot\bin\\snow_shot.exe").as_deref(),
            Some(r"C:\Program Files\SnowShot\bin\snow_shot.exe")
        );
        assert_eq!(
            parse_display_icon(r"C:\Foo, Inc.\app.exe,0").as_deref(),
            Some(r"C:\Foo, Inc.\app.exe")
        );
        assert_eq!(
            parse_display_icon(r"C:\Foo, Inc.\app.exe").as_deref(),
            Some(r"C:\Foo, Inc.\app.exe")
        );
        assert_eq!(
            normalize_path(r"\\server\share\\app.exe"),
            r"\\server\share\app.exe"
        );
    }

    #[test]
    fn clean_uninstall_name_strips_versions_without_breaking_titles() {
        assert_eq!(clean_uninstall_name("Magpie"), "Magpie");
        assert_eq!(clean_uninstall_name("Antigravity 2.37.0"), "Antigravity");
        assert_eq!(clean_uninstall_name("Cursor (User)"), "Cursor");
        assert_eq!(clean_uninstall_name("Everything 1.4.1.1032 (x64)"), "Everything");
        assert_eq!(clean_uninstall_name("Reqable version 3.3.15"), "Reqable");
        assert_eq!(clean_uninstall_name("FlClash 版本 0.9.5+2026112607"), "FlClash");
        assert_eq!(clean_uninstall_name("Battlefield 1"), "Battlefield 1");
        assert_eq!(clean_uninstall_name("3DMark"), "3DMark");
        assert_eq!(clean_uninstall_name("Office 2024"), "Office 2024");
        assert_eq!(clean_uninstall_name("火绒安全软件"), "火绒安全软件");
        assert_eq!(clean_uninstall_name("微信"), "微信");
    }

    #[test]
    fn registry_noise_filters_system_helpers_and_installers() {
        assert!(!is_registry_exe_noise(
            r"C:\Users\me\AppData\Local\Programs\magpie\magpie.exe"
        ));
        assert!(!is_registry_exe_noise(
            r"C:\Program Files\StartAllBack\StartAllBackCfg.exe"
        ));
        assert!(is_registry_exe_noise(
            r"C:\ProgramData\Package Cache\{abc}\vcredist_x64.exe"
        ));
        assert!(is_registry_exe_noise(
            r"C:\Program Files\WindowsApps\Agilebits.1Password\1password-mcp.exe"
        ));
        assert!(is_registry_exe_noise(
            r"C:\Windows\System32\licensemanagershellext.exe"
        ));
        assert!(is_registry_exe_noise(
            r"C:\Program Files\Microsoft Office\Root\Office16\sdxhelper.exe"
        ));
        assert!(is_registry_exe_noise(
            r"C:\Program Files\Microsoft Office\Root\Office16\msoadfsb.exe"
        ));
        assert!(is_registry_exe_noise(r"C:\Program Files\PawnIO\uninstall.exe"));
        assert!(is_registry_exe_noise(
            r"D:\Games\Steam\steamapps\common\Battlefield 1\bf1.exe"
        ));
    }

    #[test]
    fn merge_candidates_dedupes_paths_and_preserves_multi_entry_apps() {
        let primary = vec![
            Candidate {
                name: "夸克".into(),
                id: "Quark".into(),
                path: Some(r"D:\Programs\Quark\quark.exe".into()),
                dedupe_by_path: false,
            },
            Candidate {
                name: "夸克网盘".into(),
                id: "QuarkClouddrive".into(),
                path: Some(r"D:\Programs\Quark\quark.exe".into()),
                dedupe_by_path: false,
            },
            Candidate {
                name: "果核看图".into(),
                id: r"C:\Program Files\GuoheView\GuoheView.exe".into(),
                path: Some(r"C:\Program Files\GuoheView\GuoheView.exe".into()),
                dedupe_by_path: false,
            },
        ];
        let supplementary = vec![
            Candidate {
                name: "Magpie".into(),
                id: r"C:\Users\me\AppData\Local\Programs\magpie\magpie.exe".into(),
                path: Some(r"C:\Users\me\AppData\Local\Programs\magpie\magpie.exe".into()),
                dedupe_by_path: true,
            },
            Candidate {
                name: "magpie".into(),
                id: r"C:\Users\me\AppData\Local\Programs\magpie\magpie.exe".into(),
                path: Some(r"C:\Users\me\AppData\Local\Programs\magpie\magpie.exe".into()),
                dedupe_by_path: true,
            },
            Candidate {
                name: "GuoheView".into(),
                id: r"C:\Program Files\GuoheView\GuoheView.exe".into(),
                path: Some(r"C:\Program Files\GuoheView\GuoheView.exe".into()),
                dedupe_by_path: true,
            },
            Candidate {
                name: "钉钉".into(),
                id: r"C:\Users\Public\Desktop\钉钉.lnk".into(),
                path: Some(r"C:\Program Files (x86)\DingDing\DingtalkLauncher.exe".into()),
                dedupe_by_path: false,
            },
            Candidate {
                name: "DingTalk".into(),
                id: r"C:\Program Files (x86)\DingDing\DingtalkLauncher.exe".into(),
                path: Some(r"C:\Program Files (x86)\DingDing\DingtalkLauncher.exe".into()),
                dedupe_by_path: true,
            },
            Candidate {
                name: "Notion".into(),
                id: r"C:\Users\me\Desktop\Notion.lnk".into(),
                path: Some(r"C:\Program Files\Google\Chrome\Application\chrome_proxy.exe".into()),
                dedupe_by_path: false,
            },
            Candidate {
                name: "Linear".into(),
                id: r"C:\Users\me\Desktop\Linear.lnk".into(),
                path: Some(r"C:\Program Files\Google\Chrome\Application\chrome_proxy.exe".into()),
                dedupe_by_path: false,
            },
        ];

        let entries = merge_candidates(primary, supplementary);
        let names: Vec<&str> = entries.iter().map(|e| e.name.as_str()).collect();
        assert_eq!(names, vec!["夸克", "夸克网盘", "果核看图", "Magpie", "钉钉", "Notion", "Linear"]);
    }

    #[test]
    fn same_name_versions_keep_distinct_ids_and_pins() {
        let candidate = |id: &str, path: &str, dedupe_by_path| Candidate {
            name: "Editor".into(), id: id.into(), path: Some(path.into()), dedupe_by_path,
        };
        let entries = merge_candidates(
            vec![candidate("editor.v1", r"C:\v1\editor.exe", false),
                 candidate("editor.v2", r"C:\v2\editor.exe", false)],
            vec![candidate(r"C:\v1\editor.exe", r"C:\v1\editor.exe", true),
                 candidate("EDITOR.V2", r"C:\v2\editor.exe", false)],
        );
        assert_eq!(entries.len(), 2);
        let ranked = rank_entries(&entries, "", &["app:editor.v2".into()], &HashMap::new(), |_| (0, 0), |_| 0);
        assert_eq!(ranked.iter().map(|e| e.id.as_str()).collect::<Vec<_>>(), ["editor.v2"]);
    }

    #[test]
    fn ranking_uses_recency_and_query_specific_learning() {
        let entries = merge_candidates(vec![
            Candidate { name: "Editor".into(), id: "v1".into(), path: None, dedupe_by_path: false },
            Candidate { name: "Editor".into(), id: "v2".into(), path: None, dedupe_by_path: false },
        ], vec![]);
        let mut usage = HashMap::new();
        usage.insert("app:v1".to_string(), (20, 100));
        usage.insert("app:v2".to_string(), (1, 200));
        usage.insert(query_usage_key(" EDIT ", "v1"), (2, 300));
        let get = |key: &str| usage.get(key).copied().unwrap_or((0, 0));
        let ids = |ranked: Vec<&Entry>| ranked.iter().map(|e| e.id.clone()).collect::<Vec<_>>();
        assert_eq!(ids(rank_entries(&entries, "", &[], &HashMap::new(), get, |_| 0)), ["v2", "v1"]);
        assert_eq!(ids(rank_entries(&entries, "edit", &[], &HashMap::new(), get, |_| 0)), ["v1", "v2"]);
        assert_eq!(ids(rank_entries(&entries, "editor", &[], &HashMap::new(), get, |_| 0)), ["v2", "v1"]);
        assert!(rank_entries(&entries, "unrelated", &[], &HashMap::new(), get, |_| 0).is_empty());
    }

    #[test]
    fn search_latency_sample() {
        let apps = (0..1000).map(|i| {
            let name = format!("编辑器 Editor {i}");
            Entry { id: i.to_string(), path: None, keys: matcher::keys(&name), name }
        }).collect::<Vec<_>>();
        let aliases = HashMap::new();
        let mut elapsed = Vec::new();
        for query in ["edit", "bjq", "编辑", "editor 999", "none"].into_iter().cycle().take(50) {
            let start = std::time::Instant::now();
            let matches = rank_entries(&apps, query, &[], &aliases, db::usage, db::usage_boost);
            elapsed.push(start.elapsed());
            assert_eq!(matches.is_empty(), query == "none");
        }
        elapsed.sort();
        println!("1,000 app ranking P95 = {:?}", elapsed[47]);
    }

    #[test]
    fn match_quality_precedes_even_heavy_history() {
        let entries = merge_candidates(vec![
            Candidate { name: "Edit".into(), id: "exact".into(), path: None, dedupe_by_path: false },
            Candidate { name: "Editor".into(), id: "prefix".into(), path: None, dedupe_by_path: false },
            Candidate { name: "Super Edit".into(), id: "contains".into(), path: None, dedupe_by_path: false },
        ], vec![]);
        let learned = query_usage_key("edit", "contains");
        let usage = |key: &str| if key == learned { (1000, 1000) } else { (0, 0) };
        let ranked = rank_entries(&entries, "edit", &[], &HashMap::new(), usage, |_| 1000);
        assert_eq!(ranked.iter().map(|e| e.id.as_str()).collect::<Vec<_>>(), ["exact", "prefix", "contains"]);
        assert!(!learned.contains("edit"));
        let aliases = HashMap::from([("contains".to_string(), vec!["edit".into()])]);
        assert_eq!(rank_entries(&entries, "edit", &[], &aliases, usage, |_| 0)[0].id, "contains");
    }

    #[test]
    fn noise_filter_keeps_uninstaller_apps_and_drops_app_uninstallers() {
        // Standalone uninstaller utilities must be kept.
        assert!(!is_noise(
            "Geek Uninstaller",
            r"C:\Users\me\scoop\apps\geekuninstaller\current\geek.exe",
            Some(r"C:\Users\me\scoop\apps\geekuninstaller\current\geek.exe"),
        ));
        assert!(!is_noise(
            "Revo Uninstaller Pro",
            r"C:\Program Files\VS Revo Group\Revo Uninstaller Pro\RevoUninPro.exe",
            Some(r"C:\Program Files\VS Revo Group\Revo Uninstaller Pro\RevoUninPro.exe"),
        ));
        assert!(!is_noise(
            "BCUninstaller",
            r"C:\Program Files\BCUninstaller\BCUninstaller.exe",
            Some(r"C:\Program Files\BCUninstaller\BCUninstaller.exe"),
        ));
        assert!(!is_registry_name_noise("Geek Uninstaller"));
        assert!(!is_registry_name_noise("Revo Uninstaller"));
        assert!(is_registry_name_noise("Microsoft Visual Studio Installer"));

        // Actual uninstall entries must still be dropped.
        assert!(is_noise(
            "Uninstall BaoCode",
            r"C:\Users\me\AppData\Local\Programs\BaoCode\unins000.exe",
            Some(r"C:\Users\me\AppData\Local\Programs\BaoCode\unins000.exe"),
        ));
        assert!(is_noise(
            "Uninstall PotPlayer-64 bit",
            r"{6D809377-6AF0-444B-8957-A3773F02200E}\DAUM\PotPlayer\uninstall.exe",
            None,
        ));
        assert!(is_noise("卸载微信", "Weixin.Uninstall", None));
        assert!(is_noise(
            "英雄联盟卸载",
            r"D:\Games\WeGame\英雄联盟卸载.exe",
            None,
        ));
        assert!(is_noise(
            "Foo Uninstaller",
            r"C:\Program Files\Foo\unins000.exe",
            Some(r"C:\Program Files\Foo\unins000.exe"),
        ));
        assert!(is_noise(
            "Foo Uninstaller",
            r"C:\Program Files\Foo\uninstaller.exe",
            Some(r"C:\Program Files\Foo\uninstaller.exe"),
        ));
        assert!(is_noise(
            "7-Zip Help",
            r"C:\Users\me\scoop\apps\7zip\current\7-zip.chm",
            None,
        ));
        assert!(is_noise("MacType 网站", "http://mactype.net/", None));
    }

    #[test]
    fn live_desktop_and_registry_scans_return_valid_files() {
        let desktop = scan_desktop();
        let uninstall = scan_registry_uninstall();
        let app_paths = scan_registry_app_paths();
        for c in desktop.iter().chain(uninstall.iter()).chain(app_paths.iter()) {
            assert!(!c.name.trim().is_empty());
            let p = c.path.as_deref().expect("supplementary candidate must have path");
            assert!(Path::new(p).is_file(), "missing file: {p}");
        }
        if let Some(first) = desktop.first().or_else(|| uninstall.first()) {
            let png = icons::shell_icon_png(&parsing_name(&first.id), 64);
            assert!(png.is_some(), "failed to extract icon for {}", first.id);
        }
    }
}
