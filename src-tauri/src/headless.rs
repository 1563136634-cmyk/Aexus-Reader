use anyhow::{bail, ensure, Context, Result};
use std::ffi::{OsStr, OsString};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::Duration;
use tauri::Manager;

pub(super) struct Launch {
    pub hidden: bool,
    pub headless: bool,
    pub database: PathBuf,
    pub endpoint: Option<String>,
    pub explicit_database: bool,
    pub mind_workbook_path: Option<String>,
    pub open_files: Vec<PathBuf>,
    exit_on_eof: bool,
    stop: Option<PathBuf>,
}

fn nonempty(value: &OsStr) -> bool {
    !value.is_empty() && value.to_str().is_none_or(|s| !s.trim().is_empty())
}

fn argument(
    flag: &str,
    attached: Option<&str>,
    args: &mut impl Iterator<Item = OsString>,
) -> Result<OsString> {
    let value = attached
        .map(OsString::from)
        .or_else(|| args.next())
        .with_context(|| format!("{} needs a value", flag))?;
    ensure!(
        nonempty(&value) && !value.to_string_lossy().starts_with("--"),
        "{flag} needs a value"
    );
    Ok(value)
}

impl Launch {
    pub fn read() -> Result<Self> {
        let mut args = std::env::args_os().skip(1);
        let (mut headless, mut smoke) = (false, false);
        let (mut db, mut endpoint, mut stop) = (None, None, None);
        let mut workbook: Option<PathBuf> = None;
        let mut open_files: Vec<PathBuf> = Vec::new();
        let mut exit_on_eof = false;
        while let Some(arg) = args.next() {
            if arg == "--" {
                for trailing in args {
                    open_files.push(PathBuf::from(trailing));
                }
                break;
            }
            let Some(raw) = arg.to_str() else {
                open_files.push(PathBuf::from(arg));
                continue;
            };
            let (name, attached) = raw
                .split_once('=')
                .map_or((raw, None), |(k, v)| (k, Some(v)));
            match name {
                "--headless" | "--smoke-test-hidden" => {
                    ensure!(attached.is_none(), "{name} does not take a value");
                    if name == "--headless" {
                        headless = true;
                    } else {
                        smoke = true;
                    }
                }
                "--db" => {
                    ensure!(db.is_none(), "duplicate --db");
                    db = Some(PathBuf::from(argument(name, attached, &mut args)?));
                }
                "--sock" | "--socket" => {
                    ensure!(endpoint.is_none(), "duplicate --sock");
                    endpoint = Some(argument(name, attached, &mut args)?);
                }
                "--mind-workbook" => {
                    ensure!(workbook.is_none(), "duplicate --mind-workbook");
                    workbook = Some(PathBuf::from(argument(name, attached, &mut args)?));
                }
                "--exit-on-stdin-eof" => {
                    ensure!(
                        !exit_on_eof && attached.is_none(),
                        "invalid --exit-on-stdin-eof"
                    );
                    exit_on_eof = true;
                }
                "--stop-file" => {
                    ensure!(stop.is_none(), "duplicate --stop-file");
                    stop = Some(PathBuf::from(argument(name, attached, &mut args)?));
                }
                _ if name.starts_with("--") => bail!("unknown desktop option {name}"),
                _ if name.starts_with('-') => {} // macOS also passes single-dash Cocoa launch arguments (e.g. -psn_...).
                _ => open_files.push(PathBuf::from(arg)),
            }
        }
        ensure!(
            !headless || db.is_some(),
            "--headless requires an explicit --db PATH"
        );
        let env_db = std::env::var_os("AEXUS_READER_DB")
            .filter(|p| nonempty(p))
            .map(PathBuf::from);
        // The installer smoke switch has always required both Windows and an
        // explicit environment database. --db alone must not enable that mode.
        let installer_smoke = cfg!(target_os = "windows") && smoke && env_db.is_some();
        ensure!(
            !smoke || installer_smoke,
            "--smoke-test-hidden requires Windows and an isolated AEXUS_READER_DB"
        );
        ensure!(
            !(smoke && headless),
            "choose either the installed desktop smoke mode or headless mode"
        );
        let hidden = headless || installer_smoke;
        ensure!(
            headless || (workbook.is_none() && !exit_on_eof),
            "--mind-workbook and --exit-on-stdin-eof require --headless"
        );
        let mind_workbook_path = workbook
            .map(|path| -> Result<String> {
                ensure!(
                    path.is_absolute(),
                    "--mind-workbook requires an absolute workbook path"
                );
                let real = aexus_core::portable_path::canonicalize_portable(&path)
                    .with_context(|| format!("open workbook {}", path.display()))?;
                ensure!(
                    real.is_file()
                        && real
                            .extension()
                            .is_some_and(|ext| ext.eq_ignore_ascii_case("xmind")
                                || ext.eq_ignore_ascii_case("json")),
                    "standalone workbook must be a regular .xmind or .json file"
                );
                real.into_os_string()
                    .into_string()
                    .map_err(|_| anyhow::anyhow!("workbook path is not valid UTF-8"))
            })
            .transpose()?;
        let db = db.or(env_db);
        ensure!(hidden || stop.is_none(), "--stop-file requires hidden mode");
        let explicit_database = db.is_some();
        let mut database = db.unwrap_or_else(aexus_core::AexusDatabase::default_db_path);
        if hidden {
            database = isolated_database(&database)?;
            stop = stop.or_else(|| {
                std::env::var_os("AEXUS_HEADLESS_STOP_FILE")
                    .filter(|p| nonempty(p))
                    .map(PathBuf::from)
            });
            stop = stop.map(|path| stop_path(&database, &path)).transpose()?;
        }
        let endpoint = endpoint
            .or_else(|| std::env::var_os("AEXUS_READER_SOCK").filter(|n| nonempty(n)))
            .map(|s| {
                s.into_string()
                    .map_err(|_| anyhow::anyhow!("endpoint name is not valid UTF-8"))
            })
            .transpose()?;
        Ok(Self {
            hidden,
            headless,
            database,
            endpoint,
            explicit_database,
            mind_workbook_path,
            open_files: if headless { Vec::new() } else { open_files },
            exit_on_eof,
            stop,
        })
    }

    pub fn watch_stop(&mut self, app: &tauri::AppHandle) -> Result<()> {
        if self.exit_on_eof {
            let handle = app.clone();
            std::thread::Builder::new()
                .name("aexus-headless-parent".into())
                .spawn(move || {
                    let _ = std::io::copy(&mut std::io::stdin().lock(), &mut std::io::sink());
                    handle.exit(0);
                })?;
        }
        let Some(path) = self.stop.take() else {
            return Ok(());
        };
        let root = path
            .parent()
            .context("missing stop-file directory")?
            .to_path_buf();
        let handle = app.clone();
        std::thread::Builder::new()
            .name("aexus-headless-stop".to_owned())
            .spawn(move || {
                // Observe a fresh regular file only. Never open, follow or remove a marker.
                loop {
                    if aexus_core::portable_path::canonicalize_portable(&root)
                        .ok()
                        .as_deref()
                        == Some(root.as_path())
                        && fs::symlink_metadata(&path).is_ok_and(|m| ordinary_file(&m))
                    {
                        handle.exit(0);
                        break;
                    }
                    std::thread::sleep(Duration::from_millis(200));
                }
            })?;
        Ok(())
    }
}

fn ordinary_file(m: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const REPARSE_POINT: u32 = 0x400;
        if m.file_attributes() & REPARSE_POINT != 0 {
            return false;
        }
    }
    m.file_type().is_file()
}

fn isolated_database(path: &Path) -> Result<PathBuf> {
    let path = std::path::absolute(path)?;
    let name = path.file_name().context("expected a database filename")?;
    let parent = path.parent().context("missing database directory")?;
    fs::create_dir_all(parent)?;
    let parent = aexus_core::portable_path::canonicalize_portable(parent)?;
    let default_root = dirs::data_dir()
        .or_else(dirs::home_dir)
        .context("cannot resolve the default library directory")?
        .join("AexusReader");
    if let Ok(default) = aexus_core::portable_path::canonicalize_portable(&default_root) {
        ensure!(
            parent != default,
            "hidden mode requires a directory separate from the default library"
        );
    }
    let db = parent.join(name);
    match fs::symlink_metadata(&db) {
        Ok(m) => ensure!(
            ordinary_file(&m),
            "hidden mode needs a regular database file"
        ),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(e.into()),
    }
    Ok(db)
}

fn stop_path(database: &Path, path: &Path) -> Result<PathBuf> {
    let root = database.parent().context("missing isolated directory")?;
    let path = std::path::absolute(path)?;
    ensure!(
        aexus_core::portable_path::canonicalize_portable(
            path.parent().context("missing stop-file directory")?
        )? == root,
        "stop file must be a direct child of the isolated database directory"
    );
    let name = path.file_name().context("expected a stop filename")?;
    let db = database
        .file_name()
        .context("missing database filename")?
        .to_string_lossy();
    let candidate = name.to_string_lossy();
    ensure!(
        !["", "-wal", "-shm", "-journal"]
            .iter()
            .any(|suffix| candidate.eq_ignore_ascii_case(&format!("{db}{suffix}"))),
        "stop file must be separate from SQLite files"
    );
    let path = root.join(name);
    match fs::symlink_metadata(&path) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(path),
        Ok(_) => bail!("stop file must be absent at launch"),
        Err(e) => Err(e.into()),
    }
}

pub(super) fn configure(
    context: &mut tauri::Context<tauri::Wry>,
    db: &aexus_core::AexusDatabase,
    launch: &Launch,
) -> Result<Option<tempfile::TempDir>> {
    let config = context.config_mut();
    let main = config
        .app
        .windows
        .iter_mut()
        .find(|w| w.label == "main")
        .context("main window is missing")?;
    if launch.hidden {
        // Set every startup property before Tauri is allowed to construct a window.
        main.visible = false;
        main.focus = false;
        main.focusable = false;
        main.skip_taskbar = true;
        main.center = false;
        main.x = Some(-24000.);
        main.y = Some(-24000.);
        main.background_throttling =
            Some(tauri::utils::config::BackgroundThrottlingPolicy::Disabled);
        if launch.headless {
            main.on_new_window = tauri::utils::config::OnNewWindow::Deny;
            main.devtools = Some(false);
            main.incognito = true;
        }
        #[cfg(debug_assertions)]
        if let Some(port) = std::env::var_os("AEXUS_PARITY_WEB_PORT") {
            let port = port
                .to_str()
                .context("invalid fixture port")?
                .parse::<std::num::NonZeroU16>()?;
            config.build.dev_url = Some(format!("http://127.0.0.1:{port}").parse()?);
        }
        #[cfg(target_os = "windows")]
        {
            // An absolute private WebView2 folder must be applied on the builder,
            // since Tauri ignores absolute data_directory values from configuration.
            main.create = false;
            return Ok(Some(
                tempfile::Builder::new()
                    .prefix(".aexus-webview-")
                    .tempdir_in(db.storage_root())?,
            ));
        }
    } else if let Some(name) = launch.endpoint.as_deref() {
        let id = aexus_core::presentation::browser_profile_id(db, Some(name))?;
        main.profile_identifier = Some(id);
        #[cfg(target_os = "windows")]
        {
            main.data_directory = Some(
                PathBuf::from("AexusReader")
                    .join("HostProfiles")
                    .join(uuid::Uuid::from_bytes(id).to_string()),
            );
        }
    }
    Ok(None)
}

#[cfg(target_os = "macos")]
pub(super) fn prohibit_activation() -> Result<()> {
    use objc2::MainThreadMarker;
    use objc2_app_kit::{NSApplication, NSApplicationActivationPolicy};
    let pid = std::process::id();
    let caller_thread = std::thread::current().id();
    let mtm = MainThreadMarker::new().with_context(|| format!(
        "main UI thread required; pid={pid} caller_thread={caller_thread:?} marker=false policy=unread app_class=unread"
    ))?;
    let app = NSApplication::sharedApplication(mtm);
    ensure!(!app.isActive(), "Hidden desktop unexpectedly became active (pid={pid})");
    if app.activationPolicy() != NSApplicationActivationPolicy::Prohibited {
        let _ = app.setActivationPolicy(NSApplicationActivationPolicy::Prohibited);
    }
    let policy = app.activationPolicy();
    ensure!(
        policy == NSApplicationActivationPolicy::Prohibited,
        "AppKit did not prohibit hidden desktop activation; pid={pid} caller_thread={caller_thread:?} marker=true policy={} app_class={}",
        policy.0, app.class().name().to_string_lossy()
    );
    Ok(())
}

#[cfg(target_os = "macos")]
fn verify_activation<R: tauri::Runtime>(handle: &tauri::AppHandle<R>) -> Result<()> {
    use objc2::MainThreadMarker;
    use objc2_app_kit::{NSApplication, NSApplicationActivationPolicy};
    let pid = std::process::id();
    let caller_thread = std::thread::current().id();
    let actual = move |mtm: Option<MainThreadMarker>| -> Result<()> {
        let query_thread = std::thread::current().id();
        let mtm = mtm.with_context(|| format!(
            "hidden desktop has not adopted prohibited activation policy; reason=missing-main-thread-marker pid={pid} caller_thread={caller_thread:?} query_thread={query_thread:?} marker=false policy=unread app_class=unread"
        ))?;
        let app = NSApplication::sharedApplication(mtm);
        let policy = app.activationPolicy();
        ensure!(
            !app.isActive() && policy == NSApplicationActivationPolicy::Prohibited,
            "hidden desktop has not adopted prohibited activation policy; pid={pid} caller_thread={caller_thread:?} query_thread={query_thread:?} marker=true policy={} app_class={}",
            policy.0, app.class().name().to_string_lossy()
        );
        Ok(())
    };
    if let Some(mtm) = MainThreadMarker::new() {
        actual(Some(mtm))
    } else {
        let unobserved = || format!(
            "pid={pid} caller_thread={caller_thread:?} query_thread=unobserved marker=unobserved policy=unread app_class=unread"
        );
        let (tx, rx) = std::sync::mpsc::channel();
        handle.run_on_main_thread(move || {
            let _ = tx.send(actual(MainThreadMarker::new()));
        }).with_context(|| format!("AppKit activation query could not be scheduled; {}", unobserved()))?;
        rx.recv_timeout(Duration::from_secs(3))
            .with_context(|| format!("AppKit did not report its activation policy; {}", unobserved()))?
    }
}

pub(super) fn verify_hidden<R: tauri::Runtime>(app: &tauri::AppHandle<R>) -> Result<()> {
    #[cfg(target_os = "macos")]
    verify_activation(app)?;
    let window = app
        .get_webview_window("main")
        .context("hidden main window is unavailable")?;
    ensure!(
        !window.is_visible()? && !window.is_focused()?,
        "hidden main window became visible or focused"
    );
    Ok(())
}
