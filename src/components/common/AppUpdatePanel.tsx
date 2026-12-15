import { useCallback, useEffect, useRef, useState } from "react";
import { isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { open as openExternal } from "@tauri-apps/plugin-shell";
import { CheckCircle2, Download, ExternalLink, RefreshCw, X } from "lucide-react";
import { api } from "../../api/tauri";
import { useText } from "../../store/i18n";
import { useAexusStore } from "../../store/useAexusStore";
import { CommonDialog } from "./CommonDialog";

const RELEASE_LATEST_URL = "https://github.com/Daijunfan/Aexus-Reader/releases/latest";

type UpdateInfo = Awaited<ReturnType<typeof api.checkAppUpdate>>;
type ProgressPayload = {
  stage: "downloading" | "installing" | "restarting";
  downloaded: number;
  total: number | null;
  percent: number | null;
};

type Phase =
  | { kind: "idle" }
  | { kind: "checking" }
  | { kind: "latest"; version: string }
  | { kind: "available"; info: UpdateInfo }
  | { kind: "installing"; info: UpdateInfo; progress: ProgressPayload }
  | { kind: "error"; message: string; info?: UpdateInfo };

function formatMb(bytes: number): string {
  return (bytes / (1024 * 1024)).toFixed(1) + " MB";
}

function openReleasePage(url: string) {
  if (isTauri()) {
    void openExternal(url).catch(() => window.open(url, "_blank", "noopener,noreferrer"));
  } else {
    window.open(url, "_blank", "noopener,noreferrer");
  }
}

export function AppUpdateControl({ autoCheck = false, compact = false, hideHeading = false, onInstallingChange }: { autoCheck?: boolean; compact?: boolean; hideHeading?: boolean; onInstallingChange?: (installing: boolean) => void }) {
  const t = useText();
  const [currentVersion, setCurrentVersion] = useState("");
  const [phase, setPhase] = useState<Phase>({ kind: "idle" });
  const aliveRef = useRef(true);
  const busyRef = useRef(false);

  useEffect(() => {
    aliveRef.current = true;
    if (isTauri()) {
      void api.getAppVersion().then(v => {
        if (aliveRef.current) setCurrentVersion(v);
      }).catch(() => {});
    }
    return () => { aliveRef.current = false; };
  }, []);

  const checkForUpdates = useCallback(async () => {
    if (busyRef.current) return;
    if (!isTauri()) {
      setPhase({ kind: "error", message: t("仅桌面端支持应用内一键更新。", "In-app updates are only available in the desktop app.") });
      return;
    }
    busyRef.current = true;
    setPhase({ kind: "checking" });
    try {
      const info = await api.checkAppUpdate();
      if (!aliveRef.current) return;
      setCurrentVersion(info.currentVersion);
      if (info.available && info.version) {
        setPhase({ kind: "available", info });
      } else {
        setPhase({ kind: "latest", version: info.currentVersion });
      }
    } catch (cause) {
      if (!aliveRef.current) return;
      setPhase({ kind: "error", message: cause instanceof Error ? cause.message : String(cause) });
    } finally {
      busyRef.current = false;
    }
  }, [t]);

  useEffect(() => {
    onInstallingChange?.(phase.kind === "installing");
  }, [phase.kind, onInstallingChange]);

  useEffect(() => {
    if (autoCheck) void checkForUpdates();
  }, [autoCheck, checkForUpdates]);

  const installUpdate = useCallback(async (info: UpdateInfo) => {
    if (busyRef.current) return;
    // Software updates are intentionally decoupled from workspace/mindmap/editor state
    // so an editor error or pending state can never prevent installing the latest release.
    // Rust's updater safely checkpoints SQLite WAL before restarting.
    busyRef.current = true;
    setPhase({
      kind: "installing",
      info,
      progress: { stage: "downloading", downloaded: 0, total: null, percent: 0 },
    });

    let stopListening: (() => void) | undefined;
    try {
      stopListening = await listen<ProgressPayload>("aexus://update-progress", ({ payload }) => {
        if (!aliveRef.current) return;
        setPhase(prev => prev.kind === "installing" ? { ...prev, progress: payload } : prev);
      });
      await api.installAppUpdate();
      // On Windows NSIS passive installs, installAppUpdate may return Ok(()) while NSIS takes over.
      // If the app stays alive after a short grace period (e.g. UAC cancelled), release the modal lock cleanly.
      if (aliveRef.current) {
        window.setTimeout(() => {
          if (!aliveRef.current) return;
          setPhase(prev => prev.kind === "installing"
            ? {
                kind: "error",
                info,
                message: t("安装程序已启动但应用尚未自动退出；若已取消授权，可点击重试或前往发布页下载。", "Installer launched without closing the app. If cancelled, retry or download from Releases."),
              }
            : prev);
        }, 4000);
      }
    } catch (cause) {
      if (aliveRef.current) {
        setPhase({
          kind: "error",
          info,
          message: cause instanceof Error ? cause.message : String(cause),
        });
      }
    } finally {
      stopListening?.();
      busyRef.current = false;
    }
  }, [t]);

  const isWorking = phase.kind === "checking" || phase.kind === "installing";

  return (
    <div className={compact ? "ax-updater ax-updater-compact" : "ax-updater"} data-control-id="reader.settings.updater">
      <div className="ax-updater-head">
        {!hideHeading && <h2>{t("软件更新", "Software update")}</h2>}
        {currentVersion && <span className="ax-updater-ver">{hideHeading ? t(`当前版本 v${currentVersion}`, `Current version v${currentVersion}`) : `v${currentVersion}`}</span>}
      </div>

      {phase.kind === "idle" && (
        <button
          type="button"
          className="ax-library-setting-row ax-updater-check-btn"
          data-control-id="reader.settings.checkUpdates"
          onClick={() => void checkForUpdates()}
        >
          <RefreshCw size={14.5} strokeWidth={1.6} />
          <span>{t("检查更新", "Check for updates")}</span>
        </button>
      )}

      {phase.kind === "checking" && (
        <div className="ax-updater-status" role="status">
          <RefreshCw size={13.5} className="ax-spin" />
          <span>{t("正在连接 GitHub 检查最新版本…", "Checking GitHub for updates…")}</span>
        </div>
      )}

      {phase.kind === "latest" && (
        <div className="ax-updater-latest" role="status">
          <div className="ax-updater-status ax-updater-ok">
            <CheckCircle2 size={14} />
            <span>{t(`已是最新版本 (v${phase.version})`, `Up to date (v${phase.version})`)}</span>
          </div>
          <button
            type="button"
            className="ax-updater-secondary"
            onClick={() => void checkForUpdates()}
          >
            {t("重新检查", "Check again")}
          </button>
        </div>
      )}

      {phase.kind === "available" && (
        <div className="ax-updater-card">
          <div className="ax-updater-card-title">
            <strong>{t(`发现新版本 v${phase.info.version}`, `New version v${phase.info.version}`)}</strong>
          </div>
          <p className="ax-updater-note">
            {t("将从 GitHub 拉取签名更新包并自动覆盖安装，所有笔记、脑图与复习数据均完整保留。", "Downloads the signed release from GitHub and updates in place. All local notes, mind maps, and review data stay intact.")}
          </p>
          <div className="ax-updater-actions">
            <button
              type="button"
              className="pill-btn primary ax-updater-install-btn"
              data-control-id="reader.settings.installUpdate"
              onClick={() => void installUpdate(phase.info)}
            >
              <Download size={13.5} />
              <span>{t("一键更新并重启", "Update & restart")}</span>
            </button>
            <button
              type="button"
              className="ax-updater-secondary"
              onClick={() => openReleasePage(phase.info.releaseUrl || RELEASE_LATEST_URL)}
            >
              <ExternalLink size={12.5} />
              <span>{t("发布页", "Release")}</span>
            </button>
          </div>
        </div>
      )}

      {phase.kind === "installing" && (
        <div className="ax-updater-progress-box" role="status" aria-live="polite">
          <div className="ax-updater-progress-label">
            <span>
              {phase.progress.stage === "downloading"
                ? t("正在下载更新包…", "Downloading update…")
                : phase.progress.stage === "installing"
                  ? t("正在校验签名并覆盖安装…", "Verifying signature & installing…")
                  : t("安装完成，正在重启…", "Installed, restarting…")}
            </span>
            {phase.progress.stage === "downloading" && phase.progress.percent !== null && (
              <b>{phase.progress.percent}%</b>
            )}
          </div>
          <progress
            className="ax-updater-bar"
            value={phase.progress.stage === "downloading" && phase.progress.percent !== null ? phase.progress.percent : undefined}
            max={100}
          />
          {phase.progress.stage === "downloading" && phase.progress.downloaded > 0 && (
            <small className="ax-updater-bytes">
              {phase.progress.total
                ? `${formatMb(phase.progress.downloaded)} / ${formatMb(phase.progress.total)}`
                : formatMb(phase.progress.downloaded)}
            </small>
          )}
        </div>
      )}

      {phase.kind === "error" && (
        <div className="ax-updater-error-box">
          <div role="alert" className="ax-error ax-updater-error">{phase.message}</div>
          <div className="ax-updater-actions">
            <button
              type="button"
              className="ax-updater-secondary"
              disabled={isWorking}
              onClick={() => void (phase.info ? installUpdate(phase.info) : checkForUpdates())}
            >
              <RefreshCw size={12.5} />
              <span>{t("重试", "Retry")}</span>
            </button>
            <button
              type="button"
              className="ax-updater-secondary"
              onClick={() => openReleasePage(phase.info?.releaseUrl || RELEASE_LATEST_URL)}
            >
              <ExternalLink size={12.5} />
              <span>{t("手动下载", "Manual download")}</span>
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

export function AppUpdateModal() {
  const showUpdater = useAexusStore(s => s.showUpdater);
  const setShowUpdater = useAexusStore(s => s.setShowUpdater);
  const [installing, setInstalling] = useState(false);
  const t = useText();
  if (!showUpdater) return null;
  const dismiss = () => {
    if (!installing) setShowUpdater(false);
  };
  return (
    <CommonDialog
      title={t("检查更新", "Software Update")}
      variant="updater"
      onDismiss={dismiss}
    >
      <div className="ax-head">
        <h2>{t("软件更新", "Software Update")}</h2>
        <button
          type="button"
          className="ax-icon"
          aria-label={t("关闭", "Close")}
          disabled={installing}
          onClick={dismiss}
        >
          <X size={15} />
        </button>
      </div>
      <div className="ax-updater-modal-body">
        <AppUpdateControl compact autoCheck hideHeading onInstallingChange={setInstalling} />
      </div>
    </CommonDialog>
  );
}
