import { useLayoutEffect, useState } from "react";
import { Check, BookText } from "lucide-react";
import { useAexusStore, useAexusFields } from "../../store/useAexusStore";
import { useText } from "../../store/i18n";
import { THEME_OPTIONS } from "../../types/aexus";
import { CommonDialog } from "./CommonDialog";
import { AppUpdateControl } from "./AppUpdatePanel";
import { ReadingAppearancePanel, type ReadingAppearanceBindings } from "./ReadingAppearancePanel";

interface Props {
  onClose: () => void;
  anchor?: "left" | "right";
  reading?: ReadingAppearanceBindings;
}

export function ThemePopover(props: Props) {
  const route = useAexusStore(state => state.route.kind);
  if (route === "study" || route === "document") return <ReadingAppearancePanel reading={props.reading} onClose={props.onClose}/>;
  return <LibrarySettings {...props}/>;
}

function LibrarySettings({ onClose, anchor = "left" }: Props) {
  const { theme, settings, setTheme, setSetting, setShowShortcuts, platform } = useAexusFields("theme", "settings", "setTheme", "setSetting", "setShowShortcuts", "platform");
  const t = useText();
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);
  const [position,setPosition]=useState<{left:number;top:number}>();
  useLayoutEffect(()=>{
    const place=()=>{
      const rect=document.querySelector('[data-control-id="reader.sidebar.libraryMenu"]')?.getBoundingClientRect();
      const visible = rect && rect.width > 0 && rect.height > 0 && rect.right > 0;
      const left = visible ? Math.max(8, Math.min(window.innerWidth - 284, rect.left + rect.width / 2 - 138)) : 14;
      setPosition({left, top: (visible ? rect.bottom : 62) + 8});
    };
    place();window.addEventListener("resize",place);return()=>window.removeEventListener("resize",place);
  },[]);
  const preserve = settings["reader.preserve-image-colors"] !== "false";
  const algorithm = settings["review.algorithm"] || "fsrs";

  async function save(action: () => Promise<unknown>) {
    setError("");
    setPending(true);
    try {
      const res = await action();
      if (res === false) setError(t("设置保存失败，请重试", "Could not save setting. Please try again."));
    } catch (cause) { setError(String(cause)); }
    finally { setPending(false); }
  }
  return <CommonDialog title={t("外观与设置", "Appearance & settings")} variant={anchor === "left" ? "theme-left" : "theme-right"} position={position} onDismiss={onClose}>
    <div className="ax-library-settings" data-control-id="reader.library.settingsPopover">
      <h2>{t("界面模板", "Interface theme")}</h2>
      <div className="ax-theme-list" role="group" aria-label={t("界面主题","Interface theme")}>
        {THEME_OPTIONS.map(option => {
          const label = t(option.label, option.preset === "lightWhite" ? "White" : option.englishLabel);
          return <button key={option.preset} disabled={pending} aria-pressed={theme===option.preset} onClick={()=>void save(()=>setTheme(option.preset))}>
            <i style={{background:option.fill,borderColor:theme===option.preset?"var(--accent)":option.border}}/><span>{label}</span>
            {theme===option.preset&&<Check size={14} strokeWidth={1.6}/>}
          </button>;
        })}
      </div>
      <hr/>
      <button className="ax-library-setting-row" role="switch" aria-checked={preserve} disabled={pending} onClick={()=>void save(()=>setSetting("reader.preserve-image-colors",String(!preserve)))}>
        <span>{t("暗黑模式下图片颜色校正","Correct image colors in dark mode")}</span>
        <svg width="16.5" height="16.5" viewBox="0 0 16.5 16.5" aria-hidden="true" className="ax-setting-check"><circle cx="8.25" cy="8.25" r="7" fill={preserve?"currentColor":"none"} stroke="currentColor" strokeWidth="1.1"/>{preserve&&<path d="m4.4 8.1 2.5 2.6 5.1-5.2" fill="none" stroke="var(--on-accent)" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round"/>}</svg>
      </button>
      <hr/>
      <h2>{t("间隔复习调度算法", "Spaced repetition scheduler")}</h2>
      <div className="ax-library-algorithms" role="group" aria-label={t("间隔复习调度算法","Spaced repetition scheduler")}>
        {[["fsrs",t("FSRS v5 现代算法","FSRS v5")],["sm2",t("经典 SM-2 算法","Classic SM-2")]].map(([id,label])=><button key={id} disabled={pending} aria-pressed={algorithm===id} onClick={()=>void save(()=>setSetting("review.algorithm",id))}>{label}</button>)}
      </div>
      <hr/>
      <button className="ax-library-setting-row" onClick={()=>{onClose();setShowShortcuts(true);}}>
        <BookText size={15.5} strokeWidth={1.55}/><span>{t("快捷键列表","Keyboard shortcuts")}</span><kbd>{platform==="macos"||platform==="darwin"?"⌘/":"Ctrl+/"}</kbd>
      </button>
      <hr/>
      <AppUpdateControl compact/>
      {error&&<div role="alert" className="ax-error">{t("保存失败","Could not save")} · {error}</div>}
    </div>
  </CommonDialog>;
}
