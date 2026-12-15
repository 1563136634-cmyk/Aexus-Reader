import { useState } from "react";
import { BookText, Check, Globe, HardDrive, Settings, X } from "lucide-react";
import { useAexusStore, useAexusFields } from "../../store/useAexusStore";
import { useText } from "../../store/i18n";
import { THEME_OPTIONS } from "../../types/aexus";
import { CommonDialog } from "./CommonDialog";
import { AppUpdateControl } from "./AppUpdatePanel";
import { ReadingAppearancePanel, type ReadingAppearanceBindings } from "./ReadingAppearancePanel";

export interface LibrarySettingsOptions {
  showTags: boolean;
  onToggleTags: () => void;
  onOpenBackup: () => void;
}

interface Props {
  onClose: () => void;
  anchor?: "left" | "right";
  reading?: ReadingAppearanceBindings;
  libraryOptions?: LibrarySettingsOptions;
}

export function ThemePopover(props: Props) {
  const route = useAexusStore(state => state.route.kind);
  if (route === "study" || route === "document") return <ReadingAppearancePanel reading={props.reading} onClose={props.onClose}/>;
  return <LibrarySettings {...props}/>;
}

function LibrarySettings({ onClose, anchor = "left", libraryOptions }: Props) {
  const { theme, settings, setTheme, setSetting, setShowShortcuts, platform } = useAexusFields("theme", "settings", "setTheme", "setSetting", "setShowShortcuts", "platform");
  const t = useText();
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);
  const [installing, setInstalling] = useState(false);

  const preserve = settings["reader.preserve-image-colors"] !== "false";
  const algorithm = settings["review.algorithm"] || "fsrs";
  const isEnglish = /^en(?:[-_]|$)/i.test(settings.language ?? settings["ui.language"] ?? "");
  const locked = pending || installing;
  const dismiss = () => { if (!installing) onClose(); };

  async function save(action: () => Promise<unknown>) {
    if (installing) return;
    setError("");
    setPending(true);
    try {
      const res = await action();
      if (res === false) setError(t("设置保存失败，请重试", "Could not save setting. Please try again."));
    } catch (cause) { setError(String(cause)); }
    finally { setPending(false); }
  }

  return <CommonDialog title={t("设置", "Settings")} variant={anchor === "left" ? "theme-left" : "theme-right"} onDismiss={dismiss}>
    <div className="ax-head">
      <Settings size={15} strokeWidth={1.7} />
      <h2>{t("设置", "Settings")}</h2>
      <button type="button" className="ax-icon" aria-label={t("关闭", "Close")} disabled={installing} onClick={dismiss}>
        <X size={15} />
      </button>
    </div>
    <div className="ax-library-settings" data-control-id="reader.library.settingsPopover">
      <section className="ax-settings-section">
        <h2>{t("外观与语言", "Appearance & language")}</h2>
        <div className="ax-theme-list ax-theme-grid" role="group" aria-label={t("界面主题", "Interface theme")}>
          {THEME_OPTIONS.map(option => {
            const label = t(option.label, option.preset === "lightWhite" ? "White" : option.englishLabel);
            const active = theme === option.preset;
            return <button key={option.preset} type="button" disabled={locked} aria-pressed={active} onClick={() => void save(() => setTheme(option.preset))}>
              <i style={{ background: option.fill, borderColor: active ? "var(--accent)" : option.border }}>
                {active && <Check size={11} strokeWidth={2.2} />}
              </i>
              <span>{label}</span>
            </button>;
          })}
        </div>

        <div className="ax-settings-inline-row">
          <span className="ax-settings-inline-label"><Globe size={14.5} strokeWidth={1.6} />{t("界面语言", "Language")}</span>
          <div className="ax-library-algorithms ax-settings-lang" role="group" aria-label={t("界面语言", "Language")}>
            <button type="button" disabled={locked} aria-pressed={!isEnglish} onClick={() => void save(() => setSetting("language", "zh-CN"))}>简体中文</button>
            <button type="button" disabled={locked} aria-pressed={isEnglish} onClick={() => void save(() => setSetting("language", "en-US"))}>English</button>
          </div>
        </div>

        <button type="button" className="ax-library-setting-row" role="switch" aria-checked={preserve} disabled={locked} onClick={() => void save(() => setSetting("reader.preserve-image-colors", String(!preserve)))}>
          <span>{t("暗黑模式下图片颜色校正", "Correct image colors in dark mode")}</span>
          <svg width="16.5" height="16.5" viewBox="0 0 16.5 16.5" aria-hidden="true" className="ax-setting-check"><circle cx="8.25" cy="8.25" r="7" fill={preserve ? "currentColor" : "none"} stroke="currentColor" strokeWidth="1.1" />{preserve && <path d="m4.4 8.1 2.5 2.6 5.1-5.2" fill="none" stroke="var(--on-accent)" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />}</svg>
        </button>

        {libraryOptions && <button type="button" className="ax-library-setting-row" role="switch" aria-checked={libraryOptions.showTags} disabled={installing} onClick={libraryOptions.onToggleTags}>
          <span>{t("侧栏显示标签栏", "Show tags in sidebar")}</span>
          <svg width="16.5" height="16.5" viewBox="0 0 16.5 16.5" aria-hidden="true" className="ax-setting-check"><circle cx="8.25" cy="8.25" r="7" fill={libraryOptions.showTags ? "currentColor" : "none"} stroke="currentColor" strokeWidth="1.1" />{libraryOptions.showTags && <path d="m4.4 8.1 2.5 2.6 5.1-5.2" fill="none" stroke="var(--on-accent)" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />}</svg>
        </button>}
      </section>

      <hr />

      <section className="ax-settings-section">
        <h2>{t("学习与工具", "Study & tools")}</h2>
        <div className="ax-settings-inline-row">
          <span className="ax-settings-inline-label">{t("复习调度算法", "Review scheduler")}</span>
          <div className="ax-library-algorithms ax-settings-algo" role="group" aria-label={t("间隔复习调度算法", "Spaced repetition scheduler")}>
            {[["fsrs", t("FSRS v5 现代", "FSRS v5")], ["sm2", t("经典 SM-2", "SM-2")]].map(([id, label]) =>
              <button key={id} type="button" disabled={locked} aria-pressed={algorithm === id} onClick={() => void save(() => setSetting("review.algorithm", id))}>{label}</button>
            )}
          </div>
        </div>

        <button type="button" className="ax-library-setting-row" disabled={installing} onClick={() => { if (installing) return; dismiss(); setShowShortcuts(true); }}>
          <BookText size={15} strokeWidth={1.55} />
          <span>{t("快捷键列表", "Keyboard shortcuts")}</span>
          <kbd>{platform === "macos" || platform === "darwin" ? "⌘/" : "Ctrl+/"}</kbd>
        </button>

        {libraryOptions && <button type="button" className="ax-library-setting-row" disabled={installing} onClick={() => { if (!installing) libraryOptions.onOpenBackup(); }}>
          <HardDrive size={15} strokeWidth={1.55} />
          <span>{t("数据备份与恢复", "Backup and restore")}</span>
        </button>}
      </section>

      <hr />

      <section className="ax-settings-update-card">
        <AppUpdateControl compact onInstallingChange={setInstalling} />
      </section>

      {error && <div role="alert" className="ax-error">{t("保存失败", "Could not save")} · {error}</div>}
    </div>
  </CommonDialog>;
}
