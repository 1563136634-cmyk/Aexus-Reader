use super::{capture_pixels, SnapshotSize};
use crate::presentation::{trusted_main, HostWindowMode};
use aexus_core::presentation::PresentationHost;
use anyhow::{ensure, Context, Result};
use serde_json::{json, Value};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Instant;
use tauri::{Manager, Runtime, State, WebviewWindow};

static SAMPLING: Mutex<()> = Mutex::new(());

fn output_stage(path: &Path, bytes: &[u8]) -> Result<tempfile::NamedTempFile> {
    let parent = path
        .parent()
        .context("motion capture requires an output directory")?;
    let mut file = tempfile::NamedTempFile::new_in(parent)?;
    file.write_all(bytes)?;
    file.as_file().sync_all()?;
    Ok(file)
}

fn absent(path: &Path) -> Result<()> {
    match fs::symlink_metadata(path) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e.into()),
        Ok(_) => anyhow::bail!(
            "motion capture destination already exists: {}",
            path.display()
        ),
    }
}

fn verify_geometry(report: &Value, size: SnapshotSize) -> Result<()> {
    let time = report["time"].as_f64().context("missing motion time")?;
    let motion = &report["motion"];
    ensure!(
        (0.0..=60.0).contains(&time) && motion["sampleTime"].as_f64() == Some(time),
        "renderer has not sampled the requested time"
    );
    ensure!(
        (motion["manualSampling"] == true || motion["manualSampling"].as_f64() == Some(1.0))
            && (motion["displayLinkRunning"] == false
                || motion["displayLinkRunning"].as_f64() == Some(0.0)),
        "motion clock is not frozen"
    );
    if report["motionScope"] == "document-navigation" {
        let state = &report["documentState"];
        let home = state["home"]
            .as_bool()
            .context("missing document Home state")?;
        let docs = state["documents"]
            .as_array()
            .context("missing mounted documents")?;
        ensure!(
            state["documentCount"].as_u64() == Some(docs.len() as u64)
                && state["namedElements"].is_object(),
            "missing document transition geometry"
        );
        let mut ids = std::collections::HashSet::new();
        for doc in docs {
            let id = doc["id"]
                .as_str()
                .filter(|s| !s.is_empty())
                .context("missing document identity")?;
            ensure!(ids.insert(id), "duplicate document in transition");
        }
        ensure!(
            state.get("activeID").is_some()
                && if home {
                    state["activeID"].is_null()
                } else {
                    state["activeID"]
                        .as_str()
                        .is_some_and(|id| ids.contains(id))
                },
            "transition refers to another document"
        );
    } else {
        ensure!(
            report["topics"].is_array()
                && report["canvasTopics"].is_array()
                && (report["decorations"].is_object() || report["decorations"].is_array()),
            "missing mounted canvas geometry"
        );
    }
    ensure!(
        report["width"]
            .as_f64()
            .is_some_and(|w| (w - f64::from(size.width)).abs() < 0.51)
            && report["height"]
                .as_f64()
                .is_some_and(|h| (h - f64::from(size.height)).abs() < 0.51),
        "rendered viewport differs from the native snapshot"
    );
    Ok(())
}

fn sample<R: Runtime>(
    window: &WebviewWindow<R>,
    host: &PresentationHost,
    expected: Option<&str>,
    path: &Path,
    scale: u32,
    mut report: Value,
) -> Result<Value> {
    let _capture = SAMPLING
        .try_lock()
        .map_err(|_| anyhow::anyhow!("native motion capture is already in progress"))?;
    ensure!(
        path.is_absolute()
            && path
                .extension()
                .is_some_and(|s| s.eq_ignore_ascii_case("png")),
        "an absolute new PNG is required"
    );
    ensure!((1..=3).contains(&scale), "motion scale must be 1, 2, or 3");
    let sidecar = path.with_extension("json");
    absent(path)?;
    absent(&sidecar)?;
    let (id, base) =
        host.with_active_mind_snapshot(expected, |id, size| Ok((id.to_owned(), size)))?;
    crate::headless::verify_hidden(window.app_handle())?;
    verify_geometry(&report, base)?;
    let native = window.inner_size()?;
    #[cfg(target_os = "windows")]
    let base_scale = base.scale;
    #[cfg(not(target_os = "windows"))]
    let base_scale = window.scale_factor()?;
    let logical = native.to_logical::<f64>(base_scale);
    ensure!(
        (logical.width - f64::from(base.width)).abs() < 0.51
            && (logical.height - f64::from(base.height)).abs() < 0.51,
        "the native window changed during motion capture"
    );
    let desired = SnapshotSize {
        scale: f64::from(scale),
        ..base
    };
    let (width, height) = desired.pixels();
    ensure!(
        width <= 12288 && height <= 6480 && u64::from(width) * u64::from(height) <= 60_000_000,
        "motion capture exceeds its pixel budget"
    );
    let start = Instant::now();
    #[cfg(target_os = "windows")]
    let result = if base.scale != desired.scale {
        let capture = super::prepare_snapshot(window, desired)
            .and_then(|_| capture_pixels(window, Some(desired)));
        super::prepare_snapshot(window, base)
            .context("could not restore WebView2 after motion sampling")?;
        capture
    } else {
        capture_pixels(window, Some(desired))
    };
    #[cfg(not(target_os = "windows"))]
    let result = capture_pixels(window, Some(desired));
    let (png, (w, h)) = result?;
    let elapsed = start.elapsed().as_secs_f64() * 1000.;
    crate::headless::verify_hidden(window.app_handle())?;
    report["png"] = json!(path);
    report["geometry"] = json!(sidecar);
    report["scale"] = json!(scale);
    report["width"] = json!(logical.width);
    report["height"] = json!(logical.height);
    report["pixelWidth"] = json!(w);
    report["pixelHeight"] = json!(h);
    report["windowVisible"] = json!(false);
    report["activationPolicy"] = json!(if cfg!(target_os = "macos") {
        "prohibited"
    } else {
        "hidden"
    });
    report["captureMilliseconds"] = json!(elapsed);
    report["captureID"] = json!(uuid::Uuid::new_v4().to_string());
    report["timingScope"] =
        json!("production interpolator update; native full-window bitmap capture and PNG encoding");
    let json_bytes = serde_json::to_vec_pretty(&report)?;
    let png_stage = output_stage(path, &png)?;
    let json_stage = output_stage(&sidecar, &json_bytes)?;
    host.with_active_mind_snapshot(Some(&id), |_, _| {
        aexus_core::portable_path::persist_noclobber_portable(json_stage, &sidecar)?;
        if let Err(e) = aexus_core::portable_path::persist_noclobber_portable(png_stage, path) {
            if fs::read(&sidecar).is_ok_and(|current| current == json_bytes) {
                let _ = fs::remove_file(&sidecar);
            }
            return Err(e.into());
        }
        Ok(())
    })?;
    Ok(report)
}

/// The outgoing layer is taken from this application's own main WebView before route replacement.
#[tauri::command]
pub async fn capture_workbook_transition_layer<R: Runtime>(
    window: WebviewWindow<R>,
    mode: State<'_, HostWindowMode>,
    snapshot_request_id: Option<String>,
) -> Result<tauri::ipc::Response, String> {
    if !trusted_main(&window) {
        return Err("transition capture requires the local main window".into());
    }
    let hidden = mode.hidden;
    if hidden
        && (!mode.headless || mode.mind_workbook_path.is_none() || snapshot_request_id.is_none())
    {
        return Err("an active isolated workbook snapshot is required".into());
    }
    if !hidden && snapshot_request_id.is_some() {
        return Err("snapshot owner does not belong to this window".into());
    }
    tauri::async_runtime::spawn_blocking(move || -> Result<tauri::ipc::Response> {
        let _capture = SAMPLING
            .try_lock()
            .map_err(|_| anyhow::anyhow!("another native capture is in progress"))?;
        let eligibility = || -> Result<Option<SnapshotSize>> {
            ensure!(
                trusted_main(&window),
                "local workbook window is no longer active"
            );
            if hidden {
                crate::headless::verify_hidden(window.app_handle())?;
                let owner = window
                    .try_state::<Arc<PresentationHost>>()
                    .context("standalone snapshot is not active")?;
                owner.with_active_mind_snapshot(snapshot_request_id.as_deref(), |_, size| {
                    Ok(Some(size))
                })
            } else {
                ensure!(
                    window.is_visible()?
                        && window
                            .try_state::<crate::menu_context::MenuContext>()
                            .is_some_and(|m| m.is_workbook()),
                    "visible standalone workbook is not mounted"
                );
                Ok(None)
            }
        };
        let spec = eligibility()?;
        let initial = window.inner_size()?;
        ensure!(
            initial.width > 0
                && initial.height > 0
                && u64::from(initial.width) * u64::from(initial.height) <= 64 * 1024 * 1024,
            "invalid transition window bounds"
        );
        let (bytes, _) = capture_pixels(&window, spec)?;
        eligibility()?;
        ensure!(
            window.inner_size()? == initial,
            "window dimensions changed during transition"
        );
        Ok(tauri::ipc::Response::new(bytes))
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn create_mind_motion_sample<R: Runtime>(
    window: WebviewWindow<R>,
    host: State<'_, Arc<PresentationHost>>,
    mode: State<'_, HostWindowMode>,
    path: PathBuf,
    scale: u32,
    report: Value,
    snapshot_request_id: Option<String>,
) -> Result<Value, String> {
    if !trusted_main(&window) || !mode.headless || mode.mind_workbook_path.is_none() {
        return Err("motion sampling requires an isolated standalone workbook".into());
    }
    let host = Arc::clone(host.inner());
    tauri::async_runtime::spawn_blocking(move || {
        sample(
            &window,
            &host,
            snapshot_request_id.as_deref(),
            &path,
            scale,
            report,
        )
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| e.to_string())
}
