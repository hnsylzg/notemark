use notify::{Config, Event, EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use std::collections::hash_map::DefaultHasher;
use std::collections::HashMap;
use std::hash::{Hash, Hasher};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::Duration;
use tauri::Manager;
use tauri::{PhysicalPosition, PhysicalSize};
use tauri_plugin_fs::FsExt;
use tauri_plugin_opener::OpenerExt;

mod persistence;

/// 每个窗口待打开的 Markdown 文件（窗口 label -> 绝对路径）。
///
/// 为什么用「拉取」而不是「推送」：进程刚启动时前端还没加载完，此时 emit 事件会丢。
/// 这里先按窗口 label 存起来，等前端 ready 后自己取走。
struct PendingFiles(Mutex<HashMap<String, String>>);

/// 各窗口当前显示的文档，按登记先后排列，一个窗口只保留一条。
///
/// 只负责记录「哪个窗口正显示哪个文件」，查重与开窗去向见 `resolve_open_target`。
#[derive(Default)]
struct OpenDocRegistry {
  entries: Vec<WindowDoc>,
}

/// 登记表里的一条：某个窗口当前显示的文档。
struct WindowDoc {
  label: String,
  /// 文档路径（已转小写，比较时忽略大小写）；`None` 表示新建的未保存文档。
  path: Option<String>,
}

/// 前端登记的各窗口当前文档（见 `OpenDocRegistry`）。
/// 用于重复双击同一文件时聚焦既有窗口，而不是再开一个内容相同的窗口。
struct OpenDocs(Mutex<OpenDocRegistry>);

impl OpenDocRegistry {
  /// 登记或更新某个窗口的当前文档；`None` 表示新建的未保存文档。
  fn set(&mut self, label: &str, path: Option<&str>) {
    let path = path.map(|value| value.to_lowercase());
    let existing = self.entries.iter().position(|entry| entry.label == label);
    match existing {
      Some(index) => self.entries[index].path = path,
      None => self.entries.push(WindowDoc {
        label: label.to_string(),
        path,
      }),
    }
  }

  fn remove(&mut self, label: &str) {
    self.entries.retain(|entry| entry.label != label);
  }

  /// 正在显示该文件的窗口；`path` 须已转小写。
  /// 多个窗口各自通过「打开」载入了同一文件时，取条目顺序里的最后一个。
  fn label_showing(&self, path: &str) -> Option<&str> {
    self
      .entries
      .iter()
      .rev()
      .find(|entry| entry.path.as_deref() == Some(path))
      .map(|entry| entry.label.as_str())
  }

  /// 前端是否登记过该窗口的当前文档。
  fn is_reported(&self, label: &str) -> bool {
    self.entries.iter().any(|entry| entry.label == label)
  }
}

/// 各窗口正在监听的文档监听器（窗口 label -> watcher）。
///
/// 本应用每个文档一个窗口，监听必须按窗口隔离，否则 A 窗口的文件变化会
/// 通知到 B 窗口。notify 的 watcher 被 drop 即停止监听，因此直接持有实例。
struct DocWatchers(Mutex<HashMap<String, RecommendedWatcher>>);

/// Last known non-maximized bounds for each window.
///
/// A maximized window reports the maximized geometry through Tauri, which is
/// not the size Windows will restore to when the user unmaximizes it. Keep the
/// last normal bounds separately and persist those alongside the maximized flag.
struct WindowGeometries(Mutex<HashMap<String, persistence::WindowState>>);

/// 主窗口 label。tauri.conf.json 的首个窗口未显式指定 label，Tauri 默认用 "main"。
const MAIN_LABEL: &str = "main";

/// 空白窗口 label 序号。双击桌面图标（无 .md 参数）且应用已在运行时，
/// 每次为新的空白窗口分配唯一 label，避免与既有窗口（含已关闭的）冲突。
static BLANK_WINDOW_SEQ: AtomicU64 = AtomicU64::new(0);

/// 从命令行参数里挑出第一个真实存在的 Markdown 文件。
///
/// Windows 双击关联文件时系统把路径作为 argv[1] 传入，但参数里也可能夹杂
/// --flag 之类，故只接受扩展名匹配且确实存在的文件。
///
/// skip(1)：argv[0] 是程序自身路径。
fn pick_md_path(args: &[String]) -> Option<String> {
  args
    .iter()
    .skip(1)
    .find(|a| {
      let lower = a.to_lowercase();
      (lower.ends_with(".md") || lower.ends_with(".markdown")) && std::path::Path::new(a).is_file()
    })
    .cloned()
}

/// 由文件路径派生稳定的窗口 label。
///
/// 同一文件复用同一 label，SQLite 窗口状态也按 label 恢复。
/// 派生出的 label 若已被别的窗口占用（那个窗口后来切到了其他文档），
/// 调用方会改用加序号的 label，见 `resolve_open_target`。
fn window_label_for(path: &str) -> String {
  let mut hasher = DefaultHasher::new();
  path.to_lowercase().hash(&mut hasher);
  format!("doc-{:016x}", hasher.finish())
}

/// 前端调用：取走本窗口待打开的文件（取走即清空，避免重复打开）。
#[tauri::command]
fn take_window_file(label: String, state: tauri::State<PendingFiles>) -> Option<String> {
  state.0.lock().ok()?.remove(&label)
}

/// 前端调用：登记本窗口当前显示的文档，使重复双击同一文件时聚焦本窗口而非重复开窗口。
///
/// 一个窗口只保留一条记录：窗口内切换文档（打开 / 另存为 / 重命名）后再次登记，
/// 会顶掉它原先的路径，不留下指向「已不显示该文件的窗口」的失效条目。
/// 路径转小写做比较，忽略大小写差异。
#[tauri::command]
fn register_open_doc(path: String, label: String, state: tauri::State<OpenDocs>) {
  if let Ok(mut docs) = state.0.lock() {
    docs.set(&label, Some(path.as_str()));
  }
}

/// 前端调用：本窗口切到了新建的未保存文档（不对应任何文件）。
/// 之后双击它原先打开的文件会新开窗口，而不是聚焦这个已不显示该文件的窗口。
#[tauri::command]
fn unregister_open_doc(label: String, state: tauri::State<OpenDocs>) {
  if let Ok(mut docs) = state.0.lock() {
    docs.set(&label, None);
  }
}

/// Explicitly grant access to a path selected outside a native file dialog.
///
/// Tauri dialogs add selected paths to both the plugin fs scope and the asset
/// protocol scope automatically. Drag/drop, command-line files, persisted
/// workspaces and recovery drafts need the same treatment. Opening a document
/// also grants its parent directory so Markdown-relative images and `assets/`
/// imports remain usable without granting the entire filesystem. Folder
/// navigation may grant the direct parent of an already authorized path one
/// level at a time, which keeps the file panel's ".." action functional.
fn grant_path_access_impl(app: &tauri::AppHandle, path: &std::path::Path) -> Result<(), String> {
  if path.as_os_str().is_empty() {
    return Err("路径不能为空".to_string());
  }

  let fs_scope = app.fs_scope();
  let asset_scope = app.asset_protocol_scope();
  if path.is_dir() {
    fs_scope
      .allow_directory(path, true)
      .map_err(|e| e.to_string())?;
    asset_scope
      .allow_directory(path, true)
      .map_err(|e| e.to_string())?;
    return Ok(());
  }

  fs_scope.allow_file(path).map_err(|e| e.to_string())?;
  asset_scope.allow_file(path).map_err(|e| e.to_string())?;
  if let Some(parent) = path.parent() {
    fs_scope
      .allow_directory(parent, true)
      .map_err(|e| e.to_string())?;
    asset_scope
      .allow_directory(parent, true)
      .map_err(|e| e.to_string())?;
  }
  Ok(())
}

fn remember_authorized_path(app: &tauri::AppHandle, path: &std::path::Path) {
  if let Err(error) = app
    .state::<persistence::PersistenceDb>()
    .remember_authorized_path(path)
  {
    log::warn!("[NoteMark] remember authorized path failed: {error}");
  }
}

fn restore_authorized_paths(app: &tauri::AppHandle) {
  match app.state::<persistence::PersistenceDb>().authorized_paths() {
    Ok(paths) => {
      for path in paths {
        let target = std::path::Path::new(&path);
        if target.exists() {
          let _ = grant_path_access_impl(app, target);
        }
      }
    }
    Err(error) => log::warn!("[NoteMark] restore authorized paths failed: {error}"),
  }
}

#[tauri::command]
fn grant_path_access(
  app: tauri::AppHandle,
  path: String,
  include_parent: bool,
) -> Result<(), String> {
  let target = std::path::Path::new(&path);
  let can_navigate_parent =
    include_parent && target.is_dir() && is_direct_parent_of_authorized_path(&app, target);
  if !is_path_allowed(&app, target) && !can_navigate_parent {
    return Err("路径尚未获得用户授权".to_string());
  }
  if include_parent {
    grant_path_access_impl(&app, target)?;
    remember_authorized_path(&app, target);
    return Ok(());
  }
  let fs_scope = app.fs_scope();
  let asset_scope = app.asset_protocol_scope();
  fs_scope.allow_file(target).map_err(|e| e.to_string())?;
  asset_scope.allow_file(target).map_err(|e| e.to_string())?;
  remember_authorized_path(&app, target);
  Ok(())
}

#[derive(serde::Serialize)]
struct RootLocation {
  name: String,
  path: String,
}

#[cfg(windows)]
fn root_locations_impl() -> Vec<RootLocation> {
  let mask = unsafe { windows_sys::Win32::Storage::FileSystem::GetLogicalDrives() };
  (0..26)
    .filter(|index| mask & (1 << index) != 0)
    .map(|index| {
      let letter = char::from(b'A' + index as u8);
      RootLocation {
        name: format!("{letter}:"),
        path: format!("{letter}:\\"),
      }
    })
    .collect()
}

#[cfg(not(windows))]
fn root_locations_impl() -> Vec<RootLocation> {
  vec![RootLocation {
    name: "文件系统".to_string(),
    path: "/".to_string(),
  }]
}

#[tauri::command]
fn list_root_locations() -> Vec<RootLocation> {
  root_locations_impl()
}

#[tauri::command]
fn grant_root_access(app: tauri::AppHandle, path: String) -> Result<(), String> {
  let target = std::path::Path::new(&path);
  let is_root = root_locations_impl()
    .iter()
    .any(|root| paths_equivalent(std::path::Path::new(&root.path), target));
  if !is_root {
    return Err("只能授权系统枚举到的根目录".to_string());
  }
  grant_path_access_impl(&app, target)?;
  remember_authorized_path(&app, target);
  Ok(())
}

fn is_path_allowed(app: &tauri::AppHandle, path: &std::path::Path) -> bool {
  let scope = app.fs_scope();
  if scope.is_allowed(path) {
    return true;
  }
  path
    .canonicalize()
    .map(|resolved| scope.is_allowed(resolved))
    .unwrap_or(false)
}

fn canonical_path(path: &std::path::Path) -> PathBuf {
  path.canonicalize().unwrap_or_else(|_| path.to_path_buf())
}

fn paths_equivalent(left: &std::path::Path, right: &std::path::Path) -> bool {
  #[cfg(windows)]
  {
    left
      .to_string_lossy()
      .eq_ignore_ascii_case(&right.to_string_lossy())
  }
  #[cfg(not(windows))]
  {
    left == right
  }
}

fn is_direct_parent_path(parent: &std::path::Path, child: &std::path::Path) -> bool {
  let parent = canonical_path(parent);
  let child = canonical_path(child);
  child
    .parent()
    .map(|child_parent| paths_equivalent(&parent, child_parent))
    .unwrap_or(false)
}

fn is_direct_parent_of_authorized_path(app: &tauri::AppHandle, target: &std::path::Path) -> bool {
  app
    .state::<persistence::PersistenceDb>()
    .authorized_paths()
    .map(|paths| {
      paths
        .iter()
        .any(|path| is_direct_parent_path(target, std::path::Path::new(path)))
    })
    .unwrap_or(false)
}

const DEFAULT_WINDOW_WIDTH: u32 = 1000;
const DEFAULT_WINDOW_HEIGHT: u32 = 720;
const MAXIMIZED_SIZE_TOLERANCE: u32 = 64;

fn bounds_match_maximized_size(
  width: u32,
  height: u32,
  monitor_width: u32,
  monitor_height: u32,
) -> bool {
  width.abs_diff(monitor_width) <= MAXIMIZED_SIZE_TOLERANCE
    && height.abs_diff(monitor_height) <= MAXIMIZED_SIZE_TOLERANCE
}

fn remembered_window_state(window: &tauri::Window) -> Option<persistence::WindowState> {
  window
    .state::<WindowGeometries>()
    .0
    .lock()
    .ok()?
    .get(window.label())
    .copied()
}

fn remember_window_state(window: &tauri::Window, state: persistence::WindowState) {
  if let Ok(mut geometries) = window.state::<WindowGeometries>().0.lock() {
    geometries.insert(window.label().to_string(), state);
  }
}

fn capture_live_window_state(
  window: &tauri::Window,
  maximized: bool,
) -> Option<persistence::WindowState> {
  let position = window.outer_position().ok()?;
  let size = window.inner_size().ok()?;
  Some(persistence::WindowState {
    x: position.x,
    y: position.y,
    width: size.width,
    height: size.height,
    maximized,
    normal_bounds_valid: !maximized,
  })
}

fn maximized_window_state() -> persistence::WindowState {
  persistence::WindowState {
    x: 0,
    y: 0,
    width: DEFAULT_WINDOW_WIDTH,
    height: DEFAULT_WINDOW_HEIGHT,
    maximized: true,
    normal_bounds_valid: false,
  }
}

fn window_geometry_is_maximized(window: &tauri::Window) -> bool {
  if window.is_maximized().unwrap_or(false) {
    return true;
  }
  let Some(size) = window.inner_size().ok() else {
    return false;
  };
  window
    .available_monitors()
    .unwrap_or_default()
    .iter()
    .any(|monitor| {
      let monitor_size = monitor.size();
      bounds_match_maximized_size(
        size.width,
        size.height,
        monitor_size.width,
        monitor_size.height,
      )
    })
}

fn remember_window_geometry_event(window: &tauri::Window) {
  if window.is_minimized().unwrap_or(false) {
    return;
  }
  if window_geometry_is_maximized(window) {
    remember_window_state(window, maximized_window_state());
    return;
  }
  if let Some(state) = capture_live_window_state(window, false) {
    remember_window_state(window, state);
  }
}

fn capture_window_state(window: &tauri::Window) -> Option<persistence::WindowState> {
  if window.is_minimized().unwrap_or(false) {
    return remembered_window_state(window);
  }
  if window_geometry_is_maximized(window) {
    return Some(maximized_window_state());
  }
  capture_live_window_state(window, false)
}

fn save_window_state(window: &tauri::Window) {
  let Some(state) = capture_window_state(window) else {
    return;
  };
  remember_window_state(window, state);
  if let Err(error) = window
    .app_handle()
    .state::<persistence::PersistenceDb>()
    .window_state_set(window.label(), state)
  {
    log::warn!("[NoteMark] save window state failed: {error}");
  }
}

fn restore_window_state(window: &tauri::WebviewWindow) {
  let state = match window
    .app_handle()
    .state::<persistence::PersistenceDb>()
    .window_state_get(window.label())
  {
    Ok(Some(state)) => state,
    Ok(None) => return,
    Err(error) => {
      log::warn!("[NoteMark] load window state failed: {error}");
      return;
    }
  };
  let monitors = window.available_monitors().unwrap_or_default();
  let width = if state.maximized {
    DEFAULT_WINDOW_WIDTH
  } else {
    state.width.max(480)
  };
  let height = if state.maximized {
    DEFAULT_WINDOW_HEIGHT
  } else {
    state.height.max(360)
  };
  let _ = window.set_size(PhysicalSize::new(width, height));

  let visible = monitors.iter().any(|monitor| {
    let position = monitor.position();
    let size = monitor.size();
    state.x < position.x + size.width as i32
      && state.x + width as i32 > position.x
      && state.y < position.y + size.height as i32
      && state.y + height as i32 > position.y
  });
  if visible && !state.maximized {
    let _ = window.set_position(PhysicalPosition::new(state.x, state.y));
  } else {
    let _ = window.center();
  }
  let position = window
    .outer_position()
    .unwrap_or(PhysicalPosition::new(state.x, state.y));
  let size = window
    .inner_size()
    .unwrap_or(PhysicalSize::new(width, height));
  let restored_state = if state.maximized {
    maximized_window_state()
  } else {
    persistence::WindowState {
      x: position.x,
      y: position.y,
      width: size.width,
      height: size.height,
      maximized: false,
      normal_bounds_valid: true,
    }
  };
  if let Ok(mut geometries) = window.state::<WindowGeometries>().0.lock() {
    geometries.insert(window.label().to_string(), restored_state);
  }
  if state.maximized {
    let _ = window.maximize();
  }
}

/// Open a validated local path with the system default application.
/// The opener plugin is deliberately not granted path access from the WebView.
#[tauri::command]
fn open_authorized_path(app: tauri::AppHandle, path: String) -> Result<(), String> {
  let target = std::path::Path::new(&path);
  if !is_path_allowed(&app, target) {
    return Err("路径不在当前文档授权范围内".to_string());
  }
  app
    .opener()
    .open_path(&path, None::<&str>)
    .map_err(|e| e.to_string())
}

/// Reveal a validated local path in the system file manager.
#[tauri::command]
fn reveal_authorized_path(app: tauri::AppHandle, path: String) -> Result<(), String> {
  let target = std::path::Path::new(&path);
  if !is_path_allowed(&app, target) {
    return Err("路径不在当前文档授权范围内".to_string());
  }
  app
    .opener()
    .reveal_item_in_dir(target)
    .map_err(|e| e.to_string())
}

/// Persist editor text without ever truncating the destination in place.
///
/// The new content is flushed to a sibling temporary file, then atomically
/// moved over the destination. Windows uses MoveFileExW so the replacement
/// also flushes metadata (`MOVEFILE_WRITE_THROUGH`).
#[tauri::command]
fn atomic_write_text(app: tauri::AppHandle, path: String, content: String) -> Result<(), String> {
  let target = PathBuf::from(&path);
  if !target.is_absolute() {
    return Err("保存路径必须是绝对路径".to_string());
  }
  if !is_path_allowed(&app, &target) {
    return Err("保存路径不在当前文档授权范围内".to_string());
  }
  write_file_atomically(&target, content.as_bytes())
}

#[tauri::command]
fn atomic_write_file(app: tauri::AppHandle, path: String, data: Vec<u8>) -> Result<(), String> {
  let target = PathBuf::from(&path);
  if !target.is_absolute() {
    return Err("保存路径必须是绝对路径".to_string());
  }
  if !is_path_allowed(&app, &target) {
    return Err("保存路径不在当前文档授权范围内".to_string());
  }
  write_file_atomically(&target, &data)
}

/// 读取文件原始字节（二进制 IPC 响应）。
///
/// fs 插件的 readFile 把字节以 JSON 数字数组传输：每个字节被展开成
/// “123,” 这样的文本，几 MB 的文件会膨胀数倍并逐项解析，是打开大文件
/// 的主要开销。这里直接返回原始字节，前端拿到 ArrayBuffer 后交给
/// TextDecoder 解码（仍保留 GBK 回退），传输与解析都接近零开销。
#[tauri::command]
fn read_file_bytes(app: tauri::AppHandle, path: String) -> Result<tauri::ipc::Response, String> {
  let target = std::path::Path::new(&path);
  if !is_path_allowed(&app, target) {
    return Err("读取路径不在当前文档授权范围内".to_string());
  }
  let bytes = std::fs::read(target).map_err(|e| e.to_string())?;
  Ok(tauri::ipc::Response::new(bytes))
}

fn write_file_atomically(target: &std::path::Path, content: &[u8]) -> Result<(), String> {
  let parent = target
    .parent()
    .ok_or_else(|| "无法取得保存目录".to_string())?;
  std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
  let file_name = target
    .file_name()
    .ok_or_else(|| "无法取得文件名".to_string())?
    .to_string_lossy();
  let nonce = std::time::SystemTime::now()
    .duration_since(std::time::UNIX_EPOCH)
    .map(|d| d.as_nanos())
    .unwrap_or(0);
  let temp_path = parent.join(format!(
    ".{file_name}.notemark-{}-{nonce}.tmp",
    std::process::id()
  ));

  let write_result = (|| -> Result<(), String> {
    let mut file = std::fs::OpenOptions::new()
      .write(true)
      .create_new(true)
      .open(&temp_path)
      .map_err(|e| e.to_string())?;
    use std::io::Write;
    file.write_all(content).map_err(|e| e.to_string())?;
    file.sync_all().map_err(|e| e.to_string())?;
    replace_file_atomically(&temp_path, target)
  })();

  if write_result.is_err() {
    let _ = std::fs::remove_file(&temp_path);
  }
  write_result
}

#[cfg(windows)]
fn replace_file_atomically(
  source: &std::path::Path,
  target: &std::path::Path,
) -> Result<(), String> {
  use std::os::windows::ffi::OsStrExt;
  use windows_sys::Win32::Storage::FileSystem::{
    MoveFileExW, MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH,
  };

  let source_wide: Vec<u16> = source
    .as_os_str()
    .encode_wide()
    .chain(std::iter::once(0))
    .collect();
  let target_wide: Vec<u16> = target
    .as_os_str()
    .encode_wide()
    .chain(std::iter::once(0))
    .collect();
  let ok = unsafe {
    MoveFileExW(
      source_wide.as_ptr(),
      target_wide.as_ptr(),
      MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
    )
  };
  if ok == 0 {
    Err(std::io::Error::last_os_error().to_string())
  } else {
    Ok(())
  }
}

#[cfg(not(windows))]
fn replace_file_atomically(
  source: &std::path::Path,
  target: &std::path::Path,
) -> Result<(), String> {
  std::fs::rename(source, target).map_err(|e| e.to_string())
}

/// watch_doc 的去抖静默期：一次外部保存会连发多个事件（写入 / rename / 权限
/// 变更），静默期内的后续事件只顺延等待，期满补发一次。
const WATCH_DEBOUNCE: Duration = Duration::from_millis(300);

/// 等 `quiet` 时长的静默期：期间的新事件让等待重新计时（trailing-edge 去抖），
/// 静默期满返回 true（应当补发一次通知）。
/// 通道关闭（watcher 被移除，发送端已 drop）返回 false，调用方应结束线程。
fn wait_until_quiet(rx: &std::sync::mpsc::Receiver<()>, quiet: Duration) -> bool {
  use std::sync::mpsc::RecvTimeoutError;
  loop {
    match rx.recv_timeout(quiet) {
      Ok(()) => continue,
      Err(RecvTimeoutError::Timeout) => return true,
      Err(RecvTimeoutError::Disconnected) => return false,
    }
  }
}

/// 设置当前窗口标题。
/// 由前端在打开/切换文档时调用，避免依赖前端 `webview` 变量的初始化时机
///（它要等到 onMounted 末尾才赋值，而拉取待打开文件的代码更早执行）。
#[tauri::command]
fn set_window_title(window: tauri::WebviewWindow, title: String) {
  let _ = window.set_title(&title);
}

/// 让后端监听当前窗口打开的文档；文件被外部程序改动时通知【该窗口】。
///
/// 监听【文件所在目录】而不是文件本身：多数编辑器（VSCode / Typora 等）保存
/// 采用“写临时文件 + rename”的原子替换，替换后原 inode 失效，直接 watch 文件
/// 会在第一次外部保存后就失灵；监听目录则能稳定捕获 rename / create。
/// 代价是同目录其它文件的事件也会进来，故回调里按文件名过滤。
///
/// 只负责“通知有变化”，不做内容比对——是否真的变了、要不要重载由前端
/// 结合 mtime 与脏标记判断（前端还负责过滤自己保存造成的事件）。
#[tauri::command]
fn watch_doc(
  window: tauri::WebviewWindow,
  path: String,
  state: tauri::State<DocWatchers>,
) -> Result<(), String> {
  use tauri::Emitter;

  let file = PathBuf::from(&path);
  if !is_path_allowed(window.app_handle(), &file) {
    return Err("监听路径不在当前文档授权范围内".to_string());
  }
  let dir = file
    .parent()
    .filter(|p| !p.as_os_str().is_empty())
    .ok_or_else(|| "无法取得文件所在目录".to_string())?
    .to_path_buf();
  let file_name = file
    .file_name()
    .ok_or_else(|| "无法取得文件名".to_string())?
    .to_os_string();

  // label 提前取出：window 稍后要 move 进回调闭包，之后就不可再借用了
  let label = window.label().to_string();
  // 切换文档（同一窗口重复调用）：先停掉上一个监听
  if let Ok(mut watchers) = state.0.lock() {
    watchers.remove(&label);
  }

  // 去抖（trailing-edge）：一次外部保存会连发多个事件（写入 / rename / 权限
  // 变更），由独立的静默补发线程合并成一次通知。旧实现是「首个立即发、
  // 300ms 内的后续丢弃」——外部编辑器紧接第一发之后的真实改动会被漏掉，
  // 界面停在旧内容直到下一次事件。
  let (event_tx, event_rx) = std::sync::mpsc::channel::<()>();
  let emit_window = window.clone();

  // 分离式线程：句柄立即 drop（detached），线程靠「发送端关闭」自行退出
  let _ = std::thread::spawn(move || {
    while event_rx.recv().is_ok() {
      if !wait_until_quiet(&event_rx, WATCH_DEBOUNCE) {
        break; // 发送端已 drop：watcher 被移除，线程收工
      }
      if let Err(e) = emit_window.emit("doc-external-changed", ()) {
        log::warn!("[NoteMark] emit doc-external-changed failed: {e}");
      }
    }
  });

  let mut watcher = RecommendedWatcher::new(
    move |res: Result<Event, notify::Error>| {
      let Ok(event) = res else { return };
      // 监听目录会带来同目录其它文件的事件，只认目标文件
      if !event
        .paths
        .iter()
        .any(|p| p.file_name() == Some(file_name.as_os_str()))
      {
        return;
      }
      // Access / Other 是读取之类的噪声，忽略
      match event.kind {
        EventKind::Modify(_) | EventKind::Create(_) | EventKind::Remove(_) => {}
        _ => return,
      }
      // 时间判断都在静默补发线程里做，回调只负责把合格事件递过去
      let _ = event_tx.send(());
    },
    Config::default(),
  )
  .map_err(|e| e.to_string())?;

  watcher
    .watch(&dir, RecursiveMode::NonRecursive)
    .map_err(|e| e.to_string())?;

  if let Ok(mut watchers) = state.0.lock() {
    watchers.insert(label, watcher);
  }
  Ok(())
}

/// 停止当前窗口的文档监听（关闭 / 切换文档时调用）。watcher 被移除即 drop。
#[tauri::command]
fn unwatch_doc(window: tauri::WebviewWindow, state: tauri::State<DocWatchers>) {
  if let Ok(mut watchers) = state.0.lock() {
    watchers.remove(&window.label().to_string());
  }
}

/// 双击某个文件时的去向：聚焦已有窗口，或用给定的 label 新开窗口。
#[derive(Debug, PartialEq, Eq)]
enum OpenTarget {
  Focus(String),
  Open(String),
}

/// 决定应用已在运行时、在资源管理器里双击 `path` 的去向。
///
/// - 有窗口正显示该文件：聚焦它，不再开内容相同的窗口。
/// - 按路径派生的 `base_label` 已有窗口，但前端还没登记过它的当前文档：
///   那个窗口正要打开的就是这个文件（建窗到前端登记之间的竞态，比如连点两次），
///   聚焦即可。
/// - 派生 label 被已切到其他文档（或新建了空白文档）的窗口占用：Tauri 不允许
///   窗口同名，改用加序号的 label（`doc-xxxx-1`）新开窗口。
///
/// `window_exists`：该 label 的窗口当前是否存在。
fn resolve_open_target(
  registry: &OpenDocRegistry,
  path: &str,
  base_label: &str,
  window_exists: impl Fn(&str) -> bool,
) -> OpenTarget {
  if let Some(label) = registry.label_showing(&path.to_lowercase()) {
    if window_exists(label) {
      return OpenTarget::Focus(label.to_string());
    }
  }
  let mut candidate = base_label.to_string();
  let mut suffix = 0;
  while window_exists(&candidate) {
    if !registry.is_reported(&candidate) {
      return OpenTarget::Focus(candidate);
    }
    suffix += 1;
    candidate = format!("{base_label}-{suffix}");
  }
  OpenTarget::Open(candidate)
}

/// 在新窗口打开指定文件；已有窗口正显示（或正要打开）该文件时直接聚焦。
///
/// `base_label` 由调用方按路径派生（window_label_for），被占用时会换成加序号的
/// label（见 `resolve_open_target`）。最终使用的 label 即 PendingFiles 的 key，
/// 前端用自己窗口的 label 去 State 里拉取该文件。
fn open_in_new_window(app: &tauri::AppHandle, base_label: &str, path: &str) {
  let unregistered = OpenDocRegistry::default();
  let target = {
    // State 的 Deref 借用的是它自己，先绑定到变量，锁的借用才能延续到后面的语句
    let state = app.state::<OpenDocs>();
    let docs = state.0.lock();
    // 登记表的锁若已损坏，按「没有任何窗口开着文档」处理：照常新开窗口，不影响打开文件
    let registry = match &docs {
      Ok(docs) => &**docs,
      Err(_) => &unregistered,
    };
    resolve_open_target(registry, path, base_label, |label| {
      app.get_webview_window(label).is_some()
    })
  };
  let label = match target {
    OpenTarget::Focus(label) => {
      if let Some(win) = app.get_webview_window(&label) {
        let _ = win.unminimize();
        let _ = win.set_focus();
      }
      return;
    }
    OpenTarget::Open(label) => label,
  };

  if let Ok(mut pending) = app.state::<PendingFiles>().0.lock() {
    pending.insert(label.clone(), path.to_string());
  }

  // 窗口标题先带文件名（多窗口时任务栏 / Alt+Tab 可辨）；
  // 前端 ready 后由 updateTitle 接管（补未保存圆点）。
  let file_name = std::path::Path::new(path)
    .file_name()
    .map(|name| name.to_string_lossy().to_string())
    .unwrap_or_else(|| "untitled".to_string());
  let title = format!("{file_name} - NoteMark");

  // visible(false)：与主窗口一致，由前端 revealWindow 在首帧渲染后显示，避免白窗闪烁
  match tauri::WebviewWindowBuilder::new(app, label, tauri::WebviewUrl::App("index.html".into()))
    .title(title)
    .inner_size(1000.0, 720.0)
    .min_inner_size(480.0, 360.0)
    .resizable(true)
    .center()
    .visible(false)
    .build()
  {
    Ok(window) => restore_window_state(&window),
    Err(e) => log::warn!("[NoteMark] open window for {path} failed: {e}"),
  }
}

/// 打开一个空白新窗口（应用已在运行、双击桌面图标且 argv 里没有 .md 文件时）。
///
/// 与 open_in_new_window 的差别：没有关联文件，不参与 OpenDocs 去重，
/// 每次调用都新开一个窗口（类似 Typora 双击图标新开空窗的行为）。
fn open_blank_window(app: &tauri::AppHandle) {
  let seq = BLANK_WINDOW_SEQ.fetch_add(1, Ordering::Relaxed);
  let label = format!("blank-{seq}");
  match tauri::WebviewWindowBuilder::new(app, label, tauri::WebviewUrl::App("index.html".into()))
    .title("NoteMark")
    .inner_size(1000.0, 720.0)
    .min_inner_size(480.0, 360.0)
    .resizable(true)
    .center()
    .visible(false)
    .build()
  {
    Ok(window) => restore_window_state(&window),
    Err(e) => log::warn!("[NoteMark] open blank window failed: {e}"),
  }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
  // 冷启动参数：应用未运行时双击 .md，系统会把文件路径放进 argv
  let startup_args: Vec<String> = std::env::args().collect();
  let startup_file = pick_md_path(&startup_args);

  tauri::Builder::default()
    .manage(PendingFiles(Mutex::new(HashMap::new())))
    .manage(OpenDocs(Mutex::new(OpenDocRegistry::default())))
    .manage(DocWatchers(Mutex::new(HashMap::new())))
    .manage(WindowGeometries(Mutex::new(HashMap::new())))
    // 第二个进程：把文件路径交给已运行的实例开新窗口，本进程随即退出。
    //
    // callback 运行在「第一个实例」的窗口过程（WndProc）里，第一个实例的 GUI
    // 线程此刻正被第二个进程的 SendMessageW 同步阻塞。绝对不能在此调用链内
    // 同步建 WebView 窗口——run_on_main_thread / emit 在主线程都会同步执行，
    // 而此刻消息循环被 SendMessageW 阻塞，WebView2 初始化会死锁（表现为
    // 单实例「失效」、第二个进程既不开窗也不退出）。
    // 因此把建窗交给 async 运行时（非主线程）：它 run_on_main_thread 时是把
    // 任务投递到主线程消息队列，在 SendMessageW 返回、消息循环恢复后的迭代里
    // 异步执行，建窗安全。callback 立即返回 → SendMessageW 返回 → 第二进程 exit。
    .plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
      let handle = app.clone();
      if let Some(path) = pick_md_path(&argv) {
        let _ = grant_path_access_impl(app, std::path::Path::new(&path));
        let label = window_label_for(&path);
        // 待打开的文件由 open_in_new_window 在确定最终 label 之后才登记。
        // 这里若提前按派生 label 写入，走到「聚焦已有窗口」的分支时就会留下
        // 一条永远没人取走的记录。
        tauri::async_runtime::spawn(async move {
          let task = handle.clone();
          let window_handle = task.clone();
          let _ = task.run_on_main_thread(move || {
            open_in_new_window(&window_handle, &label, &path);
          });
        });
      } else {
        // 双击桌面图标启动（应用已在运行）：argv 无文件参数，开一个空白新窗口
        tauri::async_runtime::spawn(async move {
          let task = handle.clone();
          let window_handle = task.clone();
          let _ = task.run_on_main_thread(move || {
            open_blank_window(&window_handle);
          });
        });
      }
    }))
    .setup(move |app| {
      let persistence = persistence::PersistenceDb::open(app.handle())?;
      app.manage(persistence);
      if cfg!(debug_assertions) {
        app.handle().plugin(
          tauri_plugin_log::Builder::default()
            .level(log::LevelFilter::Info)
            .build(),
        )?;
      }
      // 冷启动带文件时挂到主窗口，前端 ready 后取走
      if let Some(path) = startup_file {
        let _ = grant_path_access_impl(app.handle(), std::path::Path::new(&path));
        if let Ok(mut pending) = app.state::<PendingFiles>().0.lock() {
          pending.insert(MAIN_LABEL.to_string(), path);
        }
      }
      restore_authorized_paths(app.handle());
      if let Some(main_window) = app.get_webview_window(MAIN_LABEL) {
        restore_window_state(&main_window);
      }
      let themes_dir = app.path().app_data_dir()?.join("themes");
      std::fs::create_dir_all(&themes_dir)?;
      let _ = grant_path_access_impl(app.handle(), &themes_dir);
      Ok(())
    })
    .plugin(tauri_plugin_dialog::init())
    .plugin(tauri_plugin_clipboard_manager::init())
    .plugin(tauri_plugin_fs::init())
    .plugin(tauri_plugin_opener::init())
    .on_window_event(|window, event| {
      use tauri::DragDropEvent;
      use tauri::Emitter;
      if matches!(
        event,
        tauri::WindowEvent::Resized(_) | tauri::WindowEvent::Moved(_)
      ) {
        remember_window_geometry_event(window);
      }
      if matches!(event, tauri::WindowEvent::CloseRequested { .. }) {
        save_window_state(window);
      }
      // 窗口关闭时移除它的登记，避免登记表里留着已销毁窗口的条目
      if matches!(event, tauri::WindowEvent::Destroyed) {
        if let Ok(mut docs) = window.state::<OpenDocs>().0.lock() {
          docs.remove(window.label());
        }
      }
      // 拖放统一由原生层接管，把「真实路径 + 落点坐标」转发给前端。
      //
      // 为什么不走前端的 HTML5 拖放：HTML5 的 File 对象出于安全限制拿不到
      // 文件在磁盘上的真实路径，只能读到内容与文件名，
      // 于是拖进来的 .md 无法「打开」（打开后还要能存回原处）。
      // 原生 DragDrop 事件的 paths 是完整路径，图片与文档都能处理。
      //
      // 代价与补偿：dragDropEnabled=true 在 Windows 上会劫持 HTML5 拖放
      // （编辑器内部拖动图片失效，tauri issue #15138）。
      // 内部拖图片改由 image-view.ts 的鼠标模拟实现，互不干扰。
      //
      // Over / Leave 驱动前端拖放反馈：拖动过程中前端收不到 HTML5 dragover，
      // 看不到「会插到哪」。原生 Over 随鼠标移动持续触发，转发过去后前端
      // 实时画插入位置指示线（图片）或全窗提示（文档）。
      if let tauri::WindowEvent::DragDrop(drag_event) = event {
        let emit_paths =
          |event_name: &str, paths: &[String], position: &tauri::PhysicalPosition<f64>| {
            let payload = serde_json::json!({
              "paths": paths,
              "x": position.x,
              "y": position.y,
            });
            if let Err(e) = window.emit(event_name, payload) {
              log::warn!("[NoteMark] emit {event_name} failed: {e}");
            }
          };
        match drag_event {
          // Enter 带文件路径，进入窗口瞬间转发一次（前端用它记住拖的是什么）；
          // 之后的 Over 只带坐标，路径以 Enter 的为准。
          DragDropEvent::Enter { paths, position } => {
            let paths: Vec<String> = paths
              .iter()
              .map(|p| p.to_string_lossy().to_string())
              .collect();
            emit_paths("file-drag-over", &paths, position);
          }
          DragDropEvent::Over { position } => {
            emit_paths("file-drag-over", &[], position);
          }
          DragDropEvent::Drop { paths, position } => {
            let app = window.app_handle();
            for path in paths.iter() {
              let _ = grant_path_access_impl(app, path);
            }
            let paths: Vec<String> = paths
              .iter()
              .map(|p| p.to_string_lossy().to_string())
              .collect();
            emit_paths("file-drop", &paths, position);
          }
          DragDropEvent::Leave => {
            if let Err(e) = window.emit("file-drag-leave", ()) {
              log::warn!("[NoteMark] emit file-drag-leave failed: {e}");
            }
          }
          _ => {}
        }
      }
    })
    .invoke_handler(tauri::generate_handler![
      trash_delete,
      export_pdf,
      grant_path_access,
      list_root_locations,
      grant_root_access,
      atomic_write_text,
      atomic_write_file,
      read_file_bytes,
      persistence::state_get,
      persistence::state_set,
      persistence::state_delete,
      persistence::recovery_get,
      persistence::recovery_set,
      persistence::recovery_delete,
      open_authorized_path,
      reveal_authorized_path,
      take_window_file,
      register_open_doc,
      unregister_open_doc,
      set_window_title,
      watch_doc,
      unwatch_doc
    ])
    .run(tauri::generate_context!())
    .expect("error while running tauri application");
}

/// 把文件/目录移入系统回收站（可恢复），而不是直接删除。
///
/// 前端 fs 插件只有 remove（直接删除、不可恢复），因此回收站能力放在后端：
/// trash crate 分别使用 Windows 的 SHFileOperationW、macOS 的 NSWorkspace、
/// Linux 的 XDG trash 规范实现。
#[tauri::command]
fn trash_delete(app: tauri::AppHandle, path: String) -> Result<(), String> {
  let target = std::path::Path::new(&path);
  if !is_path_allowed(&app, target) {
    return Err("删除路径不在当前文档授权范围内".to_string());
  }
  trash::delete(&path).map_err(|e| e.to_string())
}

/// 导出 PDF 的 command：只负责把耗时工作交给阻塞线程池。
///
/// 浏览器打印要等好几秒，而同步 command 是在主线程上执行的：原地等待期间，
/// 所有窗口都拖不动、关不掉。声明成 async 并用 spawn_blocking 之后，主线程
/// 照常处理窗口消息；前端仍然 await 这次调用，拿到的结果和报错与原来一致。
#[tauri::command]
async fn export_pdf(app: tauri::AppHandle, html: String, pdf_path: String) -> Result<(), String> {
  tauri::async_runtime::spawn_blocking(move || export_pdf_blocking(&app, &html, &pdf_path))
    .await
    .map_err(|error| format!("PDF 导出任务失败: {error}"))?
}

/// 用系统浏览器（Edge / Chrome）以无头模式把 HTML 打印成 PDF。
/// 运行在阻塞线程池上，见 `export_pdf`。
///
/// 先写临时 HTML，再交给浏览器 --print-to-pdf 输出，属于静默导出（无弹窗）。
/// 失败时返回错误文本，由前端直接提示用户重试。
///
/// 注意：浏览器以成功状态退出后，PDF 文件未必已落盘（--headless=new 偶发
/// "先退出、后写盘"），因此退出后轮询一小段时间再判定，避免误判"未生成文件"
/// 而误报失败。每次调用使用独立 user-data-dir，避免重复 / 并发导出时默认
/// profile 锁竞争导致偶发失败。
fn export_pdf_blocking(app: &tauri::AppHandle, html: &str, pdf_path: &str) -> Result<(), String> {
  let pdf_target = std::path::Path::new(pdf_path);
  if !is_path_allowed(app, pdf_target) {
    return Err("PDF 导出路径不在当前授权范围内".to_string());
  }
  let html_path = std::env::temp_dir().join(format!(
    "notemark-export-{}-{}.html",
    std::process::id(),
    std::time::SystemTime::now()
      .duration_since(std::time::UNIX_EPOCH)
      .map(|d| d.as_nanos())
      .unwrap_or(0)
  ));
  // 临时 PDF 必须与目标文件位于同一卷。Windows 的 MoveFileExW 在没有
  // COPY_ALLOWED 标志时不能跨卷移动，否则从系统临时目录导出到其他盘会报
  // "系统无法将文件移到不同的磁盘驱动器"。
  let temp_pdf = pdf_temp_path(pdf_target)?;
  std::fs::write(&html_path, html).map_err(|e| e.to_string())?;
  let html_path = html_path.to_string_lossy().to_string();
  let temp_pdf_string = temp_pdf.to_string_lossy().to_string();
  let result = export_pdf_file(&html_path, &temp_pdf_string)
    .and_then(|_| replace_file_atomically(&temp_pdf, pdf_target));
  let _ = std::fs::remove_file(&html_path);
  let _ = std::fs::remove_file(&temp_pdf);
  result
}

fn pdf_temp_path(pdf_target: &std::path::Path) -> Result<PathBuf, String> {
  let parent = pdf_target
    .parent()
    .filter(|path| !path.as_os_str().is_empty())
    .ok_or_else(|| "PDF 导出路径缺少目标目录".to_string())?;
  Ok(parent.join(format!(
    ".notemark-export-{}-{}.pdf",
    std::process::id(),
    std::time::SystemTime::now()
      .duration_since(std::time::UNIX_EPOCH)
      .map(|d| d.as_nanos())
      .unwrap_or(0)
  )))
}

fn export_pdf_file(html_path: &str, pdf_path: &str) -> Result<(), String> {
  let browser = find_browser().ok_or_else(|| "未找到 Edge 或 Chrome 浏览器".to_string())?;
  // file:/// 需要正斜杠路径
  let url = format!("file:///{}", html_path.replace('\\', "/"));

  // 每次导出用独立临时 profile，规避并发 / 重复调用的锁竞争
  let user_data_dir = std::env::temp_dir().join(format!(
    "notemark-pdf-{}-{}",
    std::process::id(),
    std::time::SystemTime::now()
      .duration_since(std::time::UNIX_EPOCH)
      .map(|d| d.as_nanos())
      .unwrap_or(0)
  ));

  let mut last_err = String::new();
  // 新版 headless（--headless=new）优先，旧版回退；virtual-time-budget 保证
  // 字体与 SVG（KaTeX / Mermaid）渲染完成后再打印
  for headless_flag in ["--headless=new", "--headless"] {
    let output = std::process::Command::new(&browser)
      .args([
        headless_flag,
        "--disable-gpu",
        "--no-sandbox",
        "--no-pdf-header-footer",
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-extensions",
        "--run-all-compositor-stages-before-draw",
        "--virtual-time-budget=10000",
        &format!("--user-data-dir={}", user_data_dir.to_string_lossy()),
        &format!("--print-to-pdf={}", pdf_path),
        &url,
      ])
      .output();

    match output {
      Ok(out) if out.status.success() => {
        // 浏览器已退出，但 PDF 可能尚未刷盘：轮询最多 3 秒，确认文件存在且非空
        if wait_for_pdf(pdf_path, std::time::Duration::from_secs(3)) {
          let _ = std::fs::remove_dir_all(&user_data_dir);
          return Ok(());
        }
        last_err = "浏览器已退出但未生成 PDF 文件".to_string();
      }
      Ok(out) => {
        last_err = String::from_utf8_lossy(&out.stderr).trim().to_string();
        if last_err.is_empty() {
          last_err = String::from_utf8_lossy(&out.stdout).trim().to_string();
        }
      }
      Err(e) => last_err = e.to_string(),
    }
  }

  let _ = std::fs::remove_dir_all(&user_data_dir);

  Err(if last_err.is_empty() {
    "生成 PDF 失败".to_string()
  } else {
    last_err
  })
}

/// 轮询等待 PDF 文件出现且非空（规避浏览器退出后文件延迟落盘的竞态）。
fn wait_for_pdf(pdf_path: &str, timeout: std::time::Duration) -> bool {
  let start = std::time::Instant::now();
  loop {
    if let Ok(meta) = std::fs::metadata(pdf_path) {
      if meta.len() > 0 {
        return true;
      }
    }
    if start.elapsed() >= timeout {
      return false;
    }
    std::thread::sleep(std::time::Duration::from_millis(100));
  }
}

/// 按常见安装位置探测 Edge / Chrome（Windows 为主，兼顾 macOS / Linux）
fn find_browser() -> Option<String> {
  let candidates = [
    r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
    r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
    r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
    r"C:\Program Files\Google\Chrome\Application\chrome.exe",
    "/usr/bin/microsoft-edge",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  ];
  candidates
    .iter()
    .map(|p| p.to_string())
    .find(|p| std::path::Path::new(p).exists())
}

#[cfg(test)]
mod tests {
  use super::*;

  fn unique_temp_dir(name: &str) -> PathBuf {
    std::env::temp_dir().join(format!(
      "notemark-{name}-{}-{}",
      std::process::id(),
      std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0)
    ))
  }

  #[test]
  fn atomic_write_replaces_without_document_backup() {
    let dir = unique_temp_dir("atomic-write");
    std::fs::create_dir_all(&dir).unwrap();
    let target = dir.join("note.md");

    write_file_atomically(&target, b"first").unwrap();
    assert_eq!(std::fs::read_to_string(&target).unwrap(), "first");

    write_file_atomically(&target, b"second").unwrap();
    assert_eq!(std::fs::read_to_string(&target).unwrap(), "second");
    assert!(!dir.join(".note.md.notemark-bak").exists());

    let _ = std::fs::remove_dir_all(dir);
  }

  #[test]
  fn atomic_export_write_does_not_create_document_backup() {
    let dir = unique_temp_dir("atomic-export");
    std::fs::create_dir_all(&dir).unwrap();
    let target = dir.join("export.html");

    write_file_atomically(&target, b"v1").unwrap();
    write_file_atomically(&target, b"v2").unwrap();
    assert_eq!(std::fs::read(&target).unwrap(), b"v2");
    assert!(!dir.join(".export.html.notemark-bak").exists());

    let _ = std::fs::remove_dir_all(dir);
  }

  #[test]
  fn pdf_temporary_file_uses_the_target_directory() {
    let dir = unique_temp_dir("pdf-temp");
    std::fs::create_dir_all(&dir).unwrap();
    let target = dir.join("document.pdf");
    let temp = pdf_temp_path(&target).unwrap();

    assert_eq!(temp.parent(), Some(dir.as_path()));
    assert_ne!(temp, target);
    assert_eq!(
      temp.extension().and_then(|value| value.to_str()),
      Some("pdf")
    );

    let _ = std::fs::remove_dir_all(dir);
  }

  #[test]
  fn pick_md_path_ignores_flags_and_missing_files() {
    let dir = unique_temp_dir("pick-md");
    std::fs::create_dir_all(&dir).unwrap();
    let note = dir.join("note.md");
    std::fs::write(&note, "# Note").unwrap();
    let args = vec![
      "notemark.exe".to_string(),
      "--flag".to_string(),
      dir.join("missing.md").to_string_lossy().to_string(),
      note.to_string_lossy().to_string(),
    ];

    assert_eq!(
      pick_md_path(&args),
      Some(note.to_string_lossy().to_string())
    );
    let _ = std::fs::remove_dir_all(dir);
  }

  #[test]
  fn only_the_direct_parent_matches_for_folder_navigation() {
    let dir = unique_temp_dir("parent-navigation");
    let child = dir.join("child");
    let grandchild = child.join("grandchild");
    std::fs::create_dir_all(&grandchild).unwrap();

    assert!(is_direct_parent_path(&dir, &child));
    assert!(is_direct_parent_path(&child, &grandchild));
    assert!(!is_direct_parent_path(&dir, &grandchild));

    let _ = std::fs::remove_dir_all(dir);
  }

  #[test]
  fn root_locations_are_available() {
    let roots = root_locations_impl();
    assert!(!roots.is_empty());
    assert!(roots
      .iter()
      .all(|root| !root.name.is_empty() && !root.path.is_empty()));
  }

  #[test]
  fn detects_legacy_maximized_window_bounds() {
    assert!(bounds_match_maximized_size(1920, 1040, 1920, 1080));
    assert!(bounds_match_maximized_size(1930, 1080, 1920, 1080));
    assert!(!bounds_match_maximized_size(1000, 720, 1920, 1080));
  }

  #[test]
  fn open_doc_registry_keeps_one_entry_per_window() {
    let mut registry = OpenDocRegistry::default();
    registry.set("doc-a", Some(r"E:\Notes\A.md"));
    assert_eq!(registry.label_showing(r"e:\notes\a.md"), Some("doc-a"));

    // 同一窗口切到别的文档：原路径的登记被顶掉，不留下失效条目
    registry.set("doc-a", Some(r"E:\Notes\B.md"));
    assert_eq!(registry.label_showing(r"e:\notes\a.md"), None);
    assert_eq!(registry.label_showing(r"e:\notes\b.md"), Some("doc-a"));

    // 新建的未保存文档：窗口仍算「已登记」，但不对应任何文件
    registry.set("doc-a", None);
    assert!(registry.is_reported("doc-a"));
    assert_eq!(registry.label_showing(r"e:\notes\b.md"), None);

    registry.remove("doc-a");
    assert!(!registry.is_reported("doc-a"));
  }

  const NOTE_A: &str = r"E:\Notes\A.md";
  const NOTE_B: &str = r"E:\Notes\B.md";

  #[test]
  fn double_click_focuses_the_window_showing_the_file() {
    // 主窗口的 label 与路径没有派生关系，只能靠前端登记找到它
    let mut registry = OpenDocRegistry::default();
    registry.set("main", Some(NOTE_A));
    let target = resolve_open_target(&registry, NOTE_A, "doc-a", |_| true);
    assert_eq!(target, OpenTarget::Focus("main".to_string()));
  }

  #[test]
  fn double_click_reuses_the_derived_window_while_it_is_loading() {
    // doc-a 窗口刚建好、前端还没登记：它打开的正是这个文件，聚焦即可
    let registry = OpenDocRegistry::default();
    let target = resolve_open_target(&registry, NOTE_A, "doc-a", |label| label == "doc-a");
    assert_eq!(target, OpenTarget::Focus("doc-a".to_string()));
  }

  #[test]
  fn double_click_takes_a_fresh_label_when_the_derived_window_moved_on() {
    let mut registry = OpenDocRegistry::default();
    let only_doc_a = |label: &str| label == "doc-a";

    // doc-a 窗口已切到别的文档：label 被占用，换名新开
    registry.set("doc-a", Some(NOTE_B));
    let target = resolve_open_target(&registry, NOTE_A, "doc-a", only_doc_a);
    assert_eq!(target, OpenTarget::Open("doc-a-1".to_string()));

    // 新建了空白文档的窗口同样不再显示 A
    registry.set("doc-a", None);
    let target = resolve_open_target(&registry, NOTE_A, "doc-a", only_doc_a);
    assert_eq!(target, OpenTarget::Open("doc-a-1".to_string()));
  }

  #[test]
  fn double_click_skips_labels_taken_by_other_documents() {
    let mut registry = OpenDocRegistry::default();
    registry.set("doc-a", Some(NOTE_B));
    registry.set("doc-a-1", Some(r"E:\Notes\C.md"));
    let taken = ["doc-a", "doc-a-1"];
    let exists = |label: &str| taken.contains(&label);
    let target = resolve_open_target(&registry, NOTE_A, "doc-a", exists);
    assert_eq!(target, OpenTarget::Open("doc-a-2".to_string()));
  }

  #[test]
  fn double_click_ignores_entries_of_closed_windows() {
    // 窗口已销毁但登记还没清理：不能因此去聚焦一个不存在的窗口
    let mut registry = OpenDocRegistry::default();
    registry.set("doc-gone", Some(NOTE_A));
    let target = resolve_open_target(&registry, NOTE_A, "doc-a", |_| false);
    assert_eq!(target, OpenTarget::Open("doc-a".to_string()));
  }

  #[test]
  fn quiet_window_merges_an_event_burst_into_one_emission() {
    let (tx, rx) = std::sync::mpsc::channel::<()>();
    let start = std::time::Instant::now();
    // 模拟一次保存的事件连发：50ms 间隔连发三次
    for _ in 0..3 {
      tx.send(()).unwrap();
      std::thread::sleep(Duration::from_millis(50));
    }
    assert!(rx.recv().is_ok()); // 外层取走首个事件
                                // 静默期被后续事件顺延，期满返回 true；合并后通道已空
    assert!(wait_until_quiet(&rx, Duration::from_millis(150)));
    assert!(rx.try_recv().is_err());
    // 返回时刻 ≈ 最后一个事件 + 静默期（至少跨过整个连发再加一次静默）
    assert!(start.elapsed() >= Duration::from_millis(250));
  }

  #[test]
  fn quiet_window_ends_when_the_watcher_is_dropped() {
    let (tx, rx) = std::sync::mpsc::channel::<()>();
    drop(tx); // watcher 被移除，发送端关闭
    assert!(!wait_until_quiet(&rx, Duration::from_millis(150)));
  }
}
