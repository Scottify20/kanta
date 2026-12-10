mod audio_monitor;

use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};

use audio_monitor::{
  mic_monitor_list_devices, mic_monitor_set_params, mic_monitor_start, mic_monitor_status,
  mic_monitor_stop, AudioMonitorState,
};
use serde::{Deserialize, Serialize};
use tauri::{window::Color, Manager, RunEvent, WebviewUrl, WebviewWindowBuilder};
use tauri_plugin_shell::{
  process::{CommandChild, CommandEvent},
  ShellExt,
};

#[cfg(windows)]
const WINDOWS_AUMID: &str = "com.scottify20.kanta";
/// Matches Backdrop `#12161d` in Win32 COLORREF (0x00BBGGRR) so resizing/fullscreen never flashes white.
#[cfg(windows)]
const DARK_BG_COLORREF: u32 = 0x001d_1612;
#[cfg(windows)]
static DARK_BG_BRUSH: OnceLock<isize> = OnceLock::new();

struct Backend(Mutex<Option<CommandChild>>);
struct BackendPort(Mutex<Result<Option<u16>, String>>);
struct ActiveUiGpuMode(String);

#[cfg(windows)]
struct BackendJob(Mutex<Option<isize>>);

#[cfg(windows)]
impl Drop for BackendJob {
  fn drop(&mut self) {
    if let Ok(mut guard) = self.0.lock() {
      if let Some(raw) = guard.take() {
        unsafe {
          let _ = windows::Win32::Foundation::CloseHandle(
            windows::Win32::Foundation::HANDLE(raw as *mut std::ffi::c_void),
          );
        }
      }
    }
  }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct AppRuntimeInfo {
  app_name: String,
  app_version: String,
  identifier: String,
  tauri_version: String,
  os: String,
  arch: String,
  debug: bool,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct UiGpuPrefFile {
  mode: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct UiGpuModeState {
  configured: String,
  active: String,
  restart_required: bool,
}

fn normalize_gpu_mode(raw: &str) -> &'static str {
  match raw.trim().to_ascii_lowercase().as_str() {
    "auto" => "auto",
    "dgpu" => "dgpu",
    _ => "igpu",
  }
}

#[cfg(windows)]
fn browser_args_for_gpu_mode(mode: &str) -> &'static str {
  match normalize_gpu_mode(mode) {
    "auto" => "--disable-features=WASAPIRawAudioCapture",
    "dgpu" => "--disable-features=WASAPIRawAudioCapture --force_high_performance_gpu",
    _ => "--disable-features=WASAPIRawAudioCapture --force_low_power_gpu",
  }
}

fn ui_gpu_pref_path(app: &tauri::AppHandle) -> Option<PathBuf> {
  app
    .path()
    .app_config_dir()
    .ok()
    .map(|dir| dir.join("ui-gpu-mode.json"))
}

fn read_configured_gpu_mode(app: &tauri::AppHandle) -> String {
  let Some(path) = ui_gpu_pref_path(app) else {
    return "igpu".into();
  };
  let Ok(raw) = std::fs::read_to_string(path) else {
    return "igpu".into();
  };
  let Ok(parsed) = serde_json::from_str::<UiGpuPrefFile>(&raw) else {
    return "igpu".into();
  };
  normalize_gpu_mode(&parsed.mode).into()
}

fn write_configured_gpu_mode(app: &tauri::AppHandle, mode: &str) -> Result<String, String> {
  let normalized = normalize_gpu_mode(mode).to_string();
  let path = ui_gpu_pref_path(app).ok_or_else(|| "Could not resolve app config directory.".to_string())?;
  if let Some(parent) = path.parent() {
    std::fs::create_dir_all(parent).map_err(|e| format!("Could not create config directory: {e}"))?;
  }
  let payload = serde_json::to_string_pretty(&UiGpuPrefFile {
    mode: normalized.clone(),
  })
  .map_err(|e| e.to_string())?;
  std::fs::write(&path, payload).map_err(|e| format!("Could not save UI GPU preference: {e}"))?;
  Ok(normalized)
}

#[cfg(all(windows, debug_assertions))]
fn register_dev_aumid_metadata() {
  use std::os::windows::process::CommandExt;

  const CREATE_NO_WINDOW: u32 = 0x0800_0000;
  let key = format!(r"HKCU\Software\Classes\AppUserModelId\{WINDOWS_AUMID}");
  let icon_path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
    .join("icons")
    .join("icon.ico");

  let _ = std::process::Command::new("reg")
    .args(["add", &key, "/v", "DisplayName", "/t", "REG_SZ", "/d", "Kanta", "/f"])
    .creation_flags(CREATE_NO_WINDOW)
    .status();

  if icon_path.is_file() {
    let icon_str = icon_path.to_string_lossy();
    let _ = std::process::Command::new("reg")
      .args(["add", &key, "/v", "IconUri", "/t", "REG_SZ", "/d", &icon_str, "/f"])
      .creation_flags(CREATE_NO_WINDOW)
      .status();
  }
}

#[cfg(windows)]
fn register_windows_aumid() {
  #[link(name = "shell32")]
  unsafe extern "system" {
    fn SetCurrentProcessExplicitAppUserModelID(app_id: *const u16) -> i32;
  }

  #[cfg(debug_assertions)]
  register_dev_aumid_metadata();

  let wide: Vec<u16> = format!("{WINDOWS_AUMID}\0").encode_utf16().collect();
  unsafe {
    let _ = SetCurrentProcessExplicitAppUserModelID(wide.as_ptr());
  }
}

/// Binds the bundled backend process tree to a Win32 Job Object so even crashes or forced
/// Task Manager kills terminate Python and any spawned ffmpeg/separation child processes.
#[cfg(windows)]
fn attach_backend_to_job(app: &tauri::AppHandle, pid: u32) {
  use std::ffi::c_void;
  use windows::core::PCWSTR;
  use windows::Win32::Foundation::{CloseHandle, HANDLE};
  use windows::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
    SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
    JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
  };
  use windows::Win32::System::Threading::{OpenProcess, PROCESS_SET_QUOTA, PROCESS_TERMINATE};

  unsafe {
    let Ok(job) = CreateJobObjectW(None, PCWSTR::null()) else {
      return;
    };
    let mut info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
    info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    let configured = SetInformationJobObject(
      job,
      JobObjectExtendedLimitInformation,
      &info as *const _ as *const c_void,
      std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
    )
    .is_ok();
    if !configured {
      let _ = CloseHandle(job);
      return;
    }

    if let Ok(proc_handle) = OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, false, pid) {
      let assigned = AssignProcessToJobObject(job, proc_handle).is_ok();
      let _ = CloseHandle(proc_handle);
      if assigned {
        if let Ok(mut slot) = app.state::<BackendJob>().0.lock() {
          if let Some(old) = slot.replace(job.0 as isize) {
            let _ = CloseHandle(HANDLE(old as *mut c_void));
          }
        }
        return;
      }
    }
    let _ = CloseHandle(job);
  }
}

/// Applies DWM immersive dark mode and dark titlebar caption color.
#[cfg(windows)]
fn apply_dark_dwm_attributes(window: &tauri::WebviewWindow) {
  use std::ffi::c_void;
  use windows::Win32::Foundation::{BOOL, COLORREF, HWND};
  use windows::Win32::Graphics::Dwm::{
    DwmSetWindowAttribute, DWMWA_CAPTION_COLOR, DWMWA_USE_IMMERSIVE_DARK_MODE,
  };

  if let Ok(raw_hwnd) = window.hwnd() {
    let hwnd = HWND(raw_hwnd.0 as *mut c_void);
    unsafe {
      let dark = BOOL(1);
      let _ = DwmSetWindowAttribute(
        hwnd,
        DWMWA_USE_IMMERSIVE_DARK_MODE,
        &dark as *const BOOL as *const c_void,
        std::mem::size_of::<BOOL>() as u32,
      );
      let caption_color = COLORREF(DARK_BG_COLORREF);
      let _ = DwmSetWindowAttribute(
        hwnd,
        DWMWA_CAPTION_COLOR,
        &caption_color as *const COLORREF as *const c_void,
        std::mem::size_of::<COLORREF>() as u32,
      );
    }
  }
}

/// Applies a shared dark Win32 background brush, DWM immersive dark mode, and dark WebView2 backing color
/// so fullscreen transitions and window resizes never flash a white rectangle or classic Win32 frame.
#[cfg(windows)]
fn apply_dark_window_chrome(window: &tauri::WebviewWindow) {
  use std::ffi::c_void;
  use windows::Win32::Foundation::{COLORREF, HWND};
  use windows::Win32::Graphics::Gdi::CreateSolidBrush;
  use windows::Win32::UI::WindowsAndMessaging::{SetClassLongPtrW, GCLP_HBRBACKGROUND};

  let _ = window.set_background_color(Some(Color(18, 22, 29, 255)));

  if let Ok(raw_hwnd) = window.hwnd() {
    let hwnd = HWND(raw_hwnd.0 as *mut c_void);
    let brush = *DARK_BG_BRUSH.get_or_init(|| unsafe {
      let handle = CreateSolidBrush(COLORREF(DARK_BG_COLORREF));
      if handle.is_invalid() {
        0
      } else {
        handle.0 as isize
      }
    });
    if brush != 0 {
      unsafe {
        let _ = SetClassLongPtrW(hwnd, GCLP_HBRBACKGROUND, brush);
      }
    }
  }

  apply_dark_dwm_attributes(window);
}

/// Automatically grants Microphone, Clipboard Read, and Autoplay requests inside WebView2
/// so Windows desktop builds never stall on missing/silent WebView2 permission dialogs.
#[cfg(windows)]
fn configure_webview_permissions(window: &tauri::WebviewWindow) {
  use webview2_com::Microsoft::Web::WebView2::Win32::{
    COREWEBVIEW2_PERMISSION_KIND, COREWEBVIEW2_PERMISSION_KIND_AUTOPLAY,
    COREWEBVIEW2_PERMISSION_KIND_CLIPBOARD_READ, COREWEBVIEW2_PERMISSION_KIND_MICROPHONE,
    COREWEBVIEW2_PERMISSION_STATE_ALLOW,
  };
  use webview2_com::PermissionRequestedEventHandler;

  let _ = window.with_webview(|platform_webview| unsafe {
    if let Ok(webview) = platform_webview.controller().CoreWebView2() {
      let handler = PermissionRequestedEventHandler::create(Box::new(|_sender, args| {
        if let Some(args) = args {
          let mut kind = COREWEBVIEW2_PERMISSION_KIND::default();
          if args.PermissionKind(&mut kind).is_ok()
            && matches!(
              kind,
              COREWEBVIEW2_PERMISSION_KIND_MICROPHONE
                | COREWEBVIEW2_PERMISSION_KIND_CLIPBOARD_READ
                | COREWEBVIEW2_PERMISSION_KIND_AUTOPLAY
            )
          {
            let _ = args.SetState(COREWEBVIEW2_PERMISSION_STATE_ALLOW);
          }
        }
        Ok(())
      }));
      let mut token = Default::default();
      let _ = webview.add_PermissionRequested(&handler, &mut token);
    }
  });
}

/// Returns real desktop app version and environment metadata for Settings -> About.
#[tauri::command]
fn app_runtime_info(app: tauri::AppHandle) -> AppRuntimeInfo {
  let pkg = app.package_info();
  AppRuntimeInfo {
    app_name: pkg.name.clone(),
    app_version: pkg.version.to_string(),
    identifier: app.config().identifier.clone(),
    tauri_version: tauri::VERSION.to_string(),
    os: std::env::consts::OS.to_string(),
    arch: std::env::consts::ARCH.to_string(),
    debug: cfg!(debug_assertions),
  }
}

#[tauri::command]
fn get_ui_gpu_mode(app: tauri::AppHandle) -> UiGpuModeState {
  let configured = read_configured_gpu_mode(&app);
  let active = app.state::<ActiveUiGpuMode>().0.clone();
  UiGpuModeState {
    restart_required: configured != active,
    configured,
    active,
  }
}

#[tauri::command]
fn set_ui_gpu_mode(app: tauri::AppHandle, mode: String) -> Result<UiGpuModeState, String> {
  let configured = write_configured_gpu_mode(&app, &mode)?;
  let active = app.state::<ActiveUiGpuMode>().0.clone();
  Ok(UiGpuModeState {
    restart_required: configured != active,
    configured,
    active,
  })
}

/// Cleanly stops live audio monitoring and sidecar backend, then restarts Kanta.
#[tauri::command]
fn restart_app(app: tauri::AppHandle) {
  let _ = set_keep_awake(false);
  if let Ok(mut mon) = app.state::<AudioMonitorState>().0.lock() {
    mon.stop();
  }
  if let Some(child) = app.state::<Backend>().0.lock().unwrap().take() {
    let _ = child.kill();
  }
  app.restart();
}

/// Opens an external `http(s)://` URL safely in the system's default browser.
#[tauri::command]
fn open_external_url(url: String) -> Result<(), String> {
  let trimmed = url.trim();
  if !trimmed.starts_with("https://") && !trimmed.starts_with("http://") {
    return Err("Only http(s) URLs can be opened externally.".into());
  }
  #[cfg(windows)]
  {
    use std::os::windows::process::CommandExt;

    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    std::process::Command::new("rundll32")
      .args(["url.dll,FileProtocolHandler", trimmed])
      .creation_flags(CREATE_NO_WINDOW)
      .spawn()
      .map_err(|e| format!("Could not open URL in browser: {e}"))?;
    return Ok(());
  }
  #[cfg(target_os = "macos")]
  {
    std::process::Command::new("open")
      .arg(trimmed)
      .spawn()
      .map_err(|e| format!("Could not open URL in browser: {e}"))?;
    return Ok(());
  }
  #[cfg(all(not(windows), not(target_os = "macos")))]
  {
    std::process::Command::new("xdg-open")
      .arg(trimmed)
      .spawn()
      .map_err(|e| format!("Could not open URL in browser: {e}"))?;
    return Ok(());
  }
}

/// Prevents Windows from dimming the screen or sleeping during active karaoke playback.
#[tauri::command]
fn set_keep_awake(enabled: bool) -> Result<(), String> {
  #[cfg(windows)]
  {
    use windows::Win32::System::Power::{
      SetThreadExecutionState, ES_CONTINUOUS, ES_DISPLAY_REQUIRED, ES_SYSTEM_REQUIRED,
    };

    let flags = if enabled {
      ES_CONTINUOUS | ES_SYSTEM_REQUIRED | ES_DISPLAY_REQUIRED
    } else {
      ES_CONTINUOUS
    };
    unsafe {
      let _ = SetThreadExecutionState(flags);
    }
  }
  #[cfg(not(windows))]
  let _ = enabled;
  Ok(())
}

/// Toggles fullscreen on Windows while suppressing intermediate DWM frame transitions and classic
/// Win32 non-client repaints so the transition is clean with zero white flash or legacy border.
#[tauri::command]
fn set_window_fullscreen(window: tauri::WebviewWindow, fullscreen: bool) -> Result<(), String> {
  #[cfg(windows)]
  {
    use std::ffi::c_void;
    use windows::Win32::Foundation::{BOOL, HWND, LPARAM, WPARAM};
    use windows::Win32::Graphics::Dwm::{DwmSetWindowAttribute, DWMWA_TRANSITIONS_FORCEDISABLED};
    use windows::Win32::Graphics::Gdi::{
      RedrawWindow, HRGN, RDW_ALLCHILDREN, RDW_FRAME, RDW_INVALIDATE, RDW_UPDATENOW,
    };
    use windows::Win32::UI::WindowsAndMessaging::{SendMessageW, WM_SETREDRAW};

    let raw_hwnd = window.hwnd().map_err(|e| e.to_string())?;
    let hwnd = HWND(raw_hwnd.0 as *mut c_void);

    unsafe {
      let disable = BOOL(1);
      let _ = DwmSetWindowAttribute(
        hwnd,
        DWMWA_TRANSITIONS_FORCEDISABLED,
        &disable as *const BOOL as *const c_void,
        std::mem::size_of::<BOOL>() as u32,
      );
      let _ = SendMessageW(hwnd, WM_SETREDRAW, WPARAM(0), LPARAM(0));
    }

    let result = window.set_fullscreen(fullscreen).map_err(|e| e.to_string());

    unsafe {
      let _ = SendMessageW(hwnd, WM_SETREDRAW, WPARAM(1), LPARAM(0));
      let enable = BOOL(0);
      let _ = DwmSetWindowAttribute(
        hwnd,
        DWMWA_TRANSITIONS_FORCEDISABLED,
        &enable as *const BOOL as *const c_void,
        std::mem::size_of::<BOOL>() as u32,
      );
      let _ = RedrawWindow(
        hwnd,
        None,
        HRGN::default(),
        RDW_INVALIDATE | RDW_FRAME | RDW_ALLCHILDREN | RDW_UPDATENOW,
      );
    }

    if !fullscreen {
      apply_dark_dwm_attributes(&window);
    }
    return result;
  }
  #[cfg(not(windows))]
  {
    window.set_fullscreen(fullscreen).map_err(|e| e.to_string())
  }
}

/// Opens WebView2's built-in Find bar cleanly using hardware scan codes and live physical
/// modifier state checks so Shift/Alt release never leaks a bare `F` or `Shift+F` into the app.
#[tauri::command]
fn open_webview_find(window: tauri::WebviewWindow) -> Result<(), String> {
  #[cfg(windows)]
  {
    use windows::Win32::UI::Input::KeyboardAndMouse::{
      GetAsyncKeyState, MapVirtualKeyW, SendInput, INPUT, INPUT_0, INPUT_KEYBOARD, KEYBDINPUT,
      KEYBD_EVENT_FLAGS, KEYEVENTF_KEYUP, MAP_VIRTUAL_KEY_TYPE, VIRTUAL_KEY, VK_F, VK_LCONTROL,
      VK_LMENU, VK_LSHIFT, VK_RCONTROL, VK_RMENU, VK_RSHIFT,
    };

    let _ = window.set_focus();
    let is_down = |vk: VIRTUAL_KEY| unsafe { (GetAsyncKeyState(vk.0 as i32) as u16 & 0x8000) != 0 };
    let key_input = |vk: VIRTUAL_KEY, flags: KEYBD_EVENT_FLAGS| INPUT {
      r#type: INPUT_KEYBOARD,
      Anonymous: INPUT_0 {
        ki: KEYBDINPUT {
          wVk: vk,
          wScan: unsafe { MapVirtualKeyW(vk.0 as u32, MAP_VIRTUAL_KEY_TYPE(0)) as u16 },
          dwFlags: flags,
          time: 0,
          dwExtraInfo: 0,
        },
      },
    };

    let mut inputs: Vec<INPUT> = Vec::with_capacity(8);
    if is_down(VK_LSHIFT) {
      inputs.push(key_input(VK_LSHIFT, KEYEVENTF_KEYUP));
    }
    if is_down(VK_RSHIFT) {
      inputs.push(key_input(VK_RSHIFT, KEYEVENTF_KEYUP));
    }
    if is_down(VK_LMENU) {
      inputs.push(key_input(VK_LMENU, KEYEVENTF_KEYUP));
    }
    if is_down(VK_RMENU) {
      inputs.push(key_input(VK_RMENU, KEYEVENTF_KEYUP));
    }

    let ctrl_held = is_down(VK_LCONTROL) || is_down(VK_RCONTROL);
    if !ctrl_held {
      inputs.push(key_input(VK_LCONTROL, KEYBD_EVENT_FLAGS(0)));
    }
    inputs.push(key_input(VK_F, KEYBD_EVENT_FLAGS(0)));
    inputs.push(key_input(VK_F, KEYEVENTF_KEYUP));
    if !ctrl_held {
      inputs.push(key_input(VK_LCONTROL, KEYEVENTF_KEYUP));
    }

    unsafe {
      SendInput(&inputs, std::mem::size_of::<INPUT>() as i32);
    }
    return Ok(());
  }
  #[cfg(not(windows))]
  {
    let _ = window;
    Err("WebView native find shortcut is only wired on Windows.".into())
  }
}

#[tauri::command]
fn open_windows_mic_privacy_settings() -> Result<(), String> {
  #[cfg(windows)]
  {
    use std::os::windows::process::CommandExt;

    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    std::process::Command::new("cmd")
      .args(["/C", "start", "", "ms-settings:privacy-microphone"])
      .creation_flags(CREATE_NO_WINDOW)
      .spawn()
      .map_err(|e| format!("Could not open Windows Microphone settings: {e}"))?;
    return Ok(());
  }
  #[cfg(not(windows))]
  Err("Windows Privacy settings are only available on Windows.".into())
}

#[tauri::command]
fn backend_port(state: tauri::State<'_, BackendPort>) -> Result<Option<u16>, String> {
  state.0.lock().map_err(|error| error.to_string())?.clone()
}

// Must be async and off the UI thread: calling WebviewWindowBuilder::build() from a sync
// command on Windows deadlocks WebView2's main-thread message loop.
#[tauri::command]
async fn open_logs_window(app: tauri::AppHandle) -> Result<(), String> {
  tauri::async_runtime::spawn_blocking(move || -> Result<(), String> {
    if let Some(existing) = app.get_webview_window("logs") {
      let _ = existing.unminimize();
      let _ = existing.show();
      let _ = existing.set_focus();
      return Ok(());
    }

    let mut builder = WebviewWindowBuilder::new(&app, "logs", WebviewUrl::App("logs".into()))
      .title("Kanta Developer Logs")
      .inner_size(1000.0, 650.0)
      .min_inner_size(500.0, 300.0)
      .theme(Some(tauri::Theme::Dark))
      .background_color(Color(18, 22, 29, 255));

    // Must match the active main window's browser args so WebView2 shares the environment cleanly.
    #[cfg(windows)]
    {
      let active_gpu = app.state::<ActiveUiGpuMode>().0.clone();
      builder = builder.additional_browser_args(browser_args_for_gpu_mode(&active_gpu));
    }

    let logs_win = builder.build().map_err(|error| error.to_string())?;
    #[cfg(windows)]
    {
      apply_dark_window_chrome(&logs_win);
      configure_webview_permissions(&logs_win);
    }
    Ok(())
  })
  .await
  .map_err(|error| error.to_string())?
}

// Release builds ship the FastAPI backend as a sidecar; in dev it is started manually.
fn start_backend(app: &tauri::AppHandle) {
  let folder_exe = app
    .path()
    .resource_dir()
    .ok()
    .map(|dir| {
      dir
        .join("backend")
        .join(if cfg!(windows) { "kanta-backend.exe" } else { "kanta-backend" })
    })
    .filter(|path| path.is_file());
  let command = match folder_exe {
    Some(path) => app.shell().command(path),
    None => match app.shell().sidecar("kanta-backend") {
      Ok(command) => command,
      Err(_) => {
        log::warn!("kanta-backend is not bundled");
        *app.state::<BackendPort>().0.lock().unwrap() = Err("Backend is not bundled.".into());
        return;
      }
    },
  };
  match command
    .env("KANTA_PARENT_PID", std::process::id().to_string())
    .env("KANTA_DESKTOP_PORT_DISCOVERY", "1")
    .env("KANTA_HOST", "127.0.0.1")
    .spawn()
  {
    Ok((mut rx, child)) => {
      #[cfg(windows)]
      attach_backend_to_job(app, child.pid());

      *app.state::<Backend>().0.lock().unwrap() = Some(child);
      let handle = app.clone();
      tauri::async_runtime::spawn(async move {
        while let Some(event) = rx.recv().await {
          match event {
            CommandEvent::Stdout(line) => {
              let line = String::from_utf8_lossy(&line);
              if let Some(value) = line.trim().strip_prefix("KANTA_BACKEND_PORT=") {
                match value.parse::<u16>() {
                  Ok(port) if port != 0 => {
                    *handle.state::<BackendPort>().0.lock().unwrap() = Ok(Some(port))
                  }
                  _ => {
                    *handle.state::<BackendPort>().0.lock().unwrap() =
                      Err("Backend returned an invalid port.".into())
                  }
                }
              }
            }
            CommandEvent::Error(error) => {
              *handle.state::<BackendPort>().0.lock().unwrap() =
                Err(format!("Backend process error: {error}"));
            }
            CommandEvent::Terminated(status) => {
              *handle.state::<BackendPort>().0.lock().unwrap() =
                Err(format!("Backend exited: {status:?}"));
              break;
            }
            _ => {}
          }
        }
      });
    }
    Err(error) => {
      *app.state::<BackendPort>().0.lock().unwrap() =
        Err(format!("Failed to start backend: {error}"));
    }
  }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
  #[cfg(windows)]
  register_windows_aumid();

  let mut builder = tauri::Builder::default();

  #[cfg(desktop)]
  {
    builder = builder.plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
      if let Some(main_win) = app.get_webview_window("main") {
        let _ = main_win.unminimize();
        let _ = main_win.show();
        let _ = main_win.set_focus();
      }
    }));
  }

  #[cfg(windows)]
  {
    builder = builder.manage(BackendJob(Mutex::new(None)));
  }

  let app = builder
    .plugin(tauri_plugin_shell::init())
    .plugin(tauri_plugin_dialog::init())
    .manage(Backend(Mutex::new(None)))
    .manage(BackendPort(Mutex::new(if cfg!(debug_assertions) {
      Ok(Some(8004))
    } else {
      Ok(None)
    })))
    .manage(AudioMonitorState::new())
    .invoke_handler(tauri::generate_handler![
      app_runtime_info,
      backend_port,
      get_ui_gpu_mode,
      set_ui_gpu_mode,
      restart_app,
      open_external_url,
      open_logs_window,
      open_webview_find,
      open_windows_mic_privacy_settings,
      set_keep_awake,
      set_window_fullscreen,
      mic_monitor_list_devices,
      mic_monitor_start,
      mic_monitor_stop,
      mic_monitor_set_params,
      mic_monitor_status,
    ])
    .setup(|app| {
      let active_gpu_mode = read_configured_gpu_mode(app.handle());
      app.manage(ActiveUiGpuMode(active_gpu_mode.clone()));

      let mut main_builder = WebviewWindowBuilder::new(app, "main", WebviewUrl::default())
        .title("Kanta")
        .inner_size(1280.0, 800.0)
        .min_inner_size(900.0, 600.0)
        .resizable(true)
        .fullscreen(false)
        .theme(Some(tauri::Theme::Dark))
        .background_color(Color(18, 22, 29, 255))
        .disable_drag_drop_handler();

      #[cfg(windows)]
      {
        main_builder = main_builder.additional_browser_args(browser_args_for_gpu_mode(&active_gpu_mode));
      }

      let main_win = main_builder.build()?;

      #[cfg(windows)]
      {
        apply_dark_window_chrome(&main_win);
        configure_webview_permissions(&main_win);
      }

      if cfg!(debug_assertions) {
        app.handle().plugin(
          tauri_plugin_log::Builder::default()
            .level(log::LevelFilter::Info)
            .build(),
        )?;
      } else {
        start_backend(app.handle());
      }
      Ok(())
    })
    .build(tauri::generate_context!())
    .expect("error while building tauri application");

  app.run(|handle, event| {
    if let RunEvent::Exit = event {
      let _ = set_keep_awake(false);
      if let Ok(mut mon) = handle.state::<AudioMonitorState>().0.lock() {
        mon.stop();
      }
      if let Some(child) = handle.state::<Backend>().0.lock().unwrap().take() {
        let _ = child.kill();
      }
    }
  });
}