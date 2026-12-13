#[cfg(target_os = "macos")] mod mac;
#[cfg(target_os = "macos")] mod macos_chrome;
#[cfg(target_os = "windows")] mod windows;
#[cfg(target_os = "macos")] use mac as platform;
#[cfg(target_os = "windows")] use self::windows as platform;

use anyhow::{ensure, Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::cell::RefCell;
use std::collections::HashMap;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::rc::Rc;
use std::sync::{mpsc,Arc,atomic::{AtomicU64,Ordering}};
use std::time::{Duration,Instant};
use tauri::{Manager, Runtime, WebviewWindow};
use wry::{WebView, WebViewBuilder};

#[derive(Clone, Deserialize)]
pub struct Bounds { x:f64, y:f64, width:f64, height:f64 }

impl Bounds {
    fn rect<R:Runtime>(&self, parent:&WebviewWindow<R>) -> Result<wry::Rect> {
        ensure!([self.x,self.y,self.width,self.height].iter().all(|n|n.is_finite()),"网页区域无效");
        let size=parent.inner_size()?.to_logical::<f64>(parent.scale_factor()?);
        let left=self.x.max(0.0); let top=self.y.max(0.0);
        let width=(self.x+self.width).min(size.width)-left;
        let height=(self.y+self.height).min(size.height)-top;
        ensure!(width>=1.0 && height>=1.0,"网页区域位于窗口之外");
        Ok(wry::Rect { position:wry::dpi::LogicalPosition::new(left,top).into(),
            size:wry::dpi::LogicalSize::new(width,height).into() })
    }
}

#[derive(Clone,Default,Serialize)]
#[serde(rename_all="camelCase")]
pub struct WebState {
    url:Option<String>, title:String, loading:bool, can_go_back:bool, can_go_forward:bool, loaded:bool, error:Option<String>,
    #[serde(skip)] requested_at:Option<Instant>,
}

struct Page { view:WebView, state:Rc<RefCell<WebState>>, revision:Arc<AtomicU64> }
impl Drop for Page {fn drop(&mut self){self.revision.fetch_add(1,Ordering::SeqCst);}}
thread_local! { static PAGES: RefCell<HashMap<String,Page>> = RefCell::new(HashMap::new()); }

pub(crate) fn close_all<R: Runtime>(app: &tauri::AppHandle<R>) {
    let _ = app.run_on_main_thread(|| {
        PAGES.with(|pages| {
            pages.borrow_mut().clear();
        });
    });
}

fn external(raw:&str)->bool {
    let Ok(url)=tauri::Url::parse(raw) else {return false};
    if !matches!(url.scheme(),"http"|"https") || !url.username().is_empty() || url.password().is_some() {return false;}
    let Some(host)=url.host_str() else {return false};
    let host=host.trim_end_matches('.').trim_matches(['[',']']);
    if let Ok(ip)=host.parse::<std::net::Ipv6Addr>() {
        if let Some(v4)=ip.to_ipv4_mapped() { return public_v4(v4); }
        return !(ip.is_loopback()||ip.is_unspecified()||ip.is_unique_local()||ip.is_unicast_link_local()||ip.is_multicast());
    }
    if let Ok(ip)=host.parse::<std::net::Ipv4Addr>() {return public_v4(ip);}
    host.contains('.') && !host.ends_with(".localhost") && !host.ends_with(".local") && !host.ends_with(".internal")
}
fn public_v4(ip:std::net::Ipv4Addr)->bool {
    !(ip.is_loopback()||ip.is_unspecified()||ip.is_private()||ip.is_link_local()||ip.is_multicast()||ip.is_broadcast()||ip.octets()[0]==0)
}

impl Page {
    fn new<R:Runtime>(window:&WebviewWindow<R>, url:&str, bounds:&Bounds)->Result<Self> {
        ensure!(external(url),"仅支持公众 HTTP(S) 网址");
        let state=Rc::new(RefCell::new(WebState {url:Some(url.to_owned()),loading:true,requested_at:Some(Instant::now()),..Default::default()}));
        let nav=state.clone(); let title=state.clone(); let load=state.clone();
        let revision=Arc::new(AtomicU64::new(0));let navigation=Arc::clone(&revision);
        // This child is created directly by Wry. It has no app IPC handler, Tauri initialization or asset scheme.
        let view=WebViewBuilder::new().with_incognito(true).with_url(url).with_bounds(bounds.rect(window)?)
            .with_clipboard(false).with_devtools(false)
            .with_navigation_handler(move |url| {
                let ok=external(&url);
                if ok {navigation.fetch_add(1,Ordering::SeqCst);let mut s=nav.borrow_mut();s.url=Some(url);s.loaded=false;s.loading=true;s.error=None;s.requested_at=Some(Instant::now());}
                else {nav.borrow_mut().error=Some("该地址不允许在研究网页中打开".into());}
                ok
            })
            .with_permission_handler(|_|wry::PermissionResponse::Deny)
            .with_download_started_handler(|_,_|false)
            .with_new_window_req_handler(|_,_|wry::NewWindowResponse::Deny)
            .with_document_title_changed_handler(move |s|title.borrow_mut().title=s)
            .with_on_page_load_handler(move |event,url| {
                if !external(&url) {return}
                let mut s=load.borrow_mut(); s.url=Some(url);
                s.loading=matches!(event,wry::PageLoadEvent::Started); s.loaded = !s.loading;
                if s.loading {s.error=None;}
            }).build_as_child(window).map_err(|e|anyhow::anyhow!("{e}"))?;
        #[cfg(target_os="windows")]
        platform::watch_failures(&view,Rc::clone(&state))?;
        Ok(Self{view,state,revision})
    }
    fn navigate(&self, destination:Option<&str>, run:impl FnOnce()->wry::Result<()>)->Result<()> {
        self.revision.fetch_add(1,Ordering::SeqCst);
        {
            let mut s=self.state.borrow_mut();
            s.loaded=false;s.loading=true;s.error=None;s.requested_at=Some(Instant::now());
            if let Some(url)=destination{s.url=Some(url.to_owned());}
        }
        if let Err(error)=run(){
            let mut s=self.state.borrow_mut();s.loading=false;s.error=Some(error.to_string());
            anyhow::bail!("{error}");
        }
        Ok(())
    }
    fn status(&self)->Result<WebState> {
        let mut s=self.state.borrow().clone();
        if let Ok(url)=self.view.url() {if external(&url) {s.url=Some(url);}}
        s.can_go_back=self.view.can_go_back()?; s.can_go_forward=self.view.can_go_forward()?;
        platform::status(&self.view,&mut s)?;
        Ok(s)
    }
}

type Bytes = mpsc::Sender<Result<Vec<u8>>>;
enum Reply { State(WebState), Pdf(WebState,PathBuf,mpsc::Receiver<Result<Vec<u8>>>,Arc<AtomicU64>,u64) }

#[tauri::command]
pub async fn research_web<R:Runtime>(window:WebviewWindow<R>, session_id:String, action:String, url:Option<String>, bounds:Option<Bounds>, output_path:Option<String>) -> Result<WebState,String> {
    if !super::presentation::trusted_main(&window) {return Err("仅本地主界面可控制研究网页".into());}
    if session_id.is_empty()||session_id.len()>100||!session_id.bytes().all(|c|c.is_ascii_alphanumeric()||b"-_".contains(&c)){
        return Err("网页会话编号无效".into());
    }
    #[cfg(target_os = "windows")]
    let pdf_stage = if action == "savePdf" {
        Some(Arc::new(crate::commands::blocking(|| {
            platform::PdfStage::new().map_err(crate::commands::map_err)
        }).await?))
    } else {
        None
    };
    #[cfg(target_os = "windows")]
    let native_pdf_stage = pdf_stage.clone();
    let handle=window.app_handle().clone();
    let (send,recv)=mpsc::sync_channel(1);
    handle.run_on_main_thread(move || {
        let result=PAGES.with(|pages| -> Result<Reply> {
            let mut pages=pages.borrow_mut();
            if action=="close" {pages.remove(&session_id); return Ok(Reply::State(WebState::default()));}
            if action=="navigate" && !pages.contains_key(&session_id) {
                ensure!(pages.len()<16,"打开的研究网页过多");
                let page=Page::new(&window,url.as_deref().context("缺少网址")?,bounds.as_ref().context("缺少窗口区域")?)?;
                let state=page.status()?; pages.insert(session_id,page);return Ok(Reply::State(state));
            }
            let page=pages.get(&session_id).context("网页会话已关闭")?;
            match action.as_str() {
                "navigate" => {let url=url.as_deref().context("缺少网址")?;ensure!(external(url),"无效的研究网址");page.navigate(Some(url),||page.view.load_url(url))?;}
                "bounds"=>page.view.set_bounds(bounds.context("缺少窗口区域")?.rect(&window)?)?,
                "hide"=>page.view.set_visible(false)?, "show"=>page.view.set_visible(true)?,
                "back"=>{ensure!(page.view.can_go_back()?,"没有更早的网页");page.navigate(None,||page.view.go_back())?;}
                "forward"=>{ensure!(page.view.can_go_forward()?,"没有更晚的网页");page.navigate(None,||page.view.go_forward())?;}
                "reload"=>page.navigate(None,||page.view.reload())?, "stop"=>{platform::stop(&page.view)?;page.revision.fetch_add(1,Ordering::SeqCst);let mut s=page.state.borrow_mut();s.loading=false;if !s.loaded{s.error=Some("网页载入已取消".into());}}
                "print"=>{ensure!(page.status()?.loaded,"网页尚未加载");page.view.print()?;}
                "savePdf"=>{
                    let path=PathBuf::from(output_path.context("缺少 PDF 目的路径")?);
                    ensure!(path.is_absolute()&&path.extension().is_some_and(|e|e.eq_ignore_ascii_case("pdf")),"需要绝对 PDF 输出路径");
                    let state=page.status()?;ensure!(state.loaded && !state.loading,"网页尚未加载");
                    let revision=page.revision.load(Ordering::SeqCst);
                    let (tx,rx)=mpsc::channel();
                    #[cfg(target_os = "macos")]
                    platform::pdf(&page.view, tx)?;
                    #[cfg(target_os = "windows")]
                    platform::pdf(&page.view, tx, native_pdf_stage.context("missing PDF staging directory")?)?;
                    return Ok(Reply::Pdf(state,path,rx,Arc::clone(&page.revision),revision));
                }
                "status"=>{}, _=>anyhow::bail!("未知的网页操作"),
            }
            Ok(Reply::State(page.status()?))
        });
        let _=send.send(result);
    }).map_err(|e|e.to_string())?;
    tauri::async_runtime::spawn_blocking(move || -> Result<WebState> {
        // Keep temporary output alive through native completion, including dispatch errors.
        #[cfg(target_os = "windows")]
        let _pdf_stage = pdf_stage;
        match recv.recv_timeout(Duration::from_secs(20))?? {
            Reply::State(s)=>Ok(s),
            Reply::Pdf(s,path,rx,generation,revision)=>{
                let bytes=rx.recv_timeout(Duration::from_secs(90))??;
                ensure!(generation.load(Ordering::SeqCst)==revision,"保存期间网页已切换，请重试");
                ensure!(bytes.starts_with(b"%PDF-"),"原生网页输出不是有效 PDF");
                publish(&path,&bytes)?;Ok(s)
            }
        }
    }).await.map_err(|e|e.to_string())?.map_err(|e|e.to_string())
}

fn publish(path:&Path, bytes:&[u8])->Result<()> {
    let parent=path.parent().context("缺少输出目录")?;
    std::fs::create_dir_all(parent)?;
    let mut stage=tempfile::NamedTempFile::new_in(parent)?;
    stage.write_all(bytes)?; stage.as_file().sync_all()?; stage.persist(path)?; Ok(())
}

use aexus_core::presentation::SnapshotSize;

pub(crate) fn prepare_snapshot<R:Runtime>(window:&WebviewWindow<R>,spec:SnapshotSize)->Result<()> {
    window.set_min_size(None::<tauri::LogicalSize<f64>>)?;
    #[cfg(target_os="macos")]
    window.set_size(tauri::LogicalSize::new(f64::from(spec.width),f64::from(spec.height)))?;
    #[cfg(target_os="windows")]
    {
        let (width,height)=spec.pixels();
        window.set_size(tauri::PhysicalSize::new(width,height))?;
        let (tx,rx)=mpsc::channel();
        window.with_webview(move |native| { let _=tx.send(platform::configure_snapshot(native,spec)); })?;
        rx.recv_timeout(Duration::from_secs(3)).context("WebView2 did not confirm snapshot bounds")??;
    }
    Ok(())
}

fn native_capture<R:Runtime>(window:&WebviewWindow<R>,width_points:Option<f64>)->Result<(Vec<u8>,(u32,u32))>{
    let (tx,rx)=mpsc::channel();
    window.with_webview(move |native| {
        if let Err(e)=platform::capture(native,width_points,tx.clone()) {let _=tx.send(Err(e));}
    })?;
    let bytes=rx.recv_timeout(Duration::from_secs(10)).context("等待原生窗口截图超时")??;
    let size=image::ImageReader::with_format(std::io::Cursor::new(&bytes),image::ImageFormat::Png).into_dimensions()?;
    Ok((bytes,size))
}

pub(crate) mod motion;
pub(crate) mod lifecycle;

fn capture_pixels<R:Runtime>(window:&WebviewWindow<R>,spec:Option<SnapshotSize>)->Result<(Vec<u8>,(u32,u32))> {
    let desired=spec.map(|s|s.pixels());
    let scale=window.scale_factor()?;
    let width_points=desired.map(|(w,_)| f64::from(w)/scale);
    let captured=native_capture(window,width_points)?;
    #[cfg(target_os="macos")]
    let captured=match (desired,width_points) {
        (Some(wanted),Some(points)) if captured.1!=wanted && captured.1.0>0 =>
            native_capture(window,Some(points*f64::from(wanted.0)/f64::from(captured.1.0)))?,
        _=>captured,
    };
    let (bytes,size)=captured;
    if let Some(wanted)=desired { ensure!(size==wanted,"native PNG is {}x{}, expected {}x{}",size.0,size.1,wanted.0,wanted.1); }
    Ok((bytes,size))
}

struct WindowFrame {
    png: Vec<u8>,
    size: (u32, u32),
    chrome: Value,
}

fn capture_window_frame<R: Runtime>(window: &WebviewWindow<R>, spec: Option<SnapshotSize>) -> Result<WindowFrame> {
    let (bytes, size) = capture_pixels(window, spec)?;
    #[cfg(target_os = "macos")]
    let (png, chrome) = macos_chrome::composite(window, bytes, size)?;
    #[cfg(not(target_os = "macos"))]
    let (png, chrome) = (bytes, json!({
        "platform": std::env::consts::OS,
        "decorated": window.is_decorated()?,
        "windowVisible": window.is_visible()?,
        "elements": []
    }));
    Ok(WindowFrame { png, size, chrome })
}

pub(crate) fn capture_main<R: Runtime>(
    window: &WebviewWindow<R>,
    path: &Path,
    spec: Option<SnapshotSize>,
    content_only: bool,
) -> Result<Value> {
    // Both content and window captures must preserve an isolated host's visibility
    // and native dimensions. Standalone workbooks normally request content only.
    let hidden = window.try_state::<crate::presentation::HostWindowMode>().is_some_and(|mode| mode.hidden);
    if hidden {
        crate::headless::verify_hidden(window.app_handle())
            .map_err(|error| anyhow::anyhow!("capture-before: {error:#}"))?;
    }
    let initial = window.inner_size()?;
    let (png, size, chrome) = if content_only {
        let (png, size) = capture_pixels(window, spec)?;
        (png, size, None)
    } else {
        let frame = capture_window_frame(window, spec)?;
        (frame.png, frame.size, Some(frame.chrome))
    };
    ensure!(window.inner_size()? == initial, "window size changed during native capture");
    if hidden {
        crate::headless::verify_hidden(window.app_handle())
            .map_err(|error| anyhow::anyhow!("capture-after: {error:#}"))?;
    }
    publish(path, &png)?;
    let mut receipt = json!({"ok":true,"outputPath":path,"width":size.0,"height":size.1,
        "byteCount":png.len(),"source":"renderer","captureScope":if content_only {"content"} else {"window"}});
    if let Some(chrome) = chrome { receipt["windowChrome"] = chrome; }
    Ok(receipt)
}

#[tauri::command]
pub async fn research_dictionary<R: Runtime>(
    window: WebviewWindow<R>,
    term: String,
) -> Result<Value, String> {
    if !super::presentation::trusted_main(&window) {
        return Err("仅本地主界面可查词".into());
    }
    let term = dictionary_term(&term)?.to_owned();
    crate::commands::blocking(move || Ok(platform::dictionary(&term))).await
}

fn dictionary_term(term: &str) -> Result<&str, String> {
    let term = term.trim();
    if term.is_empty() || term.encode_utf16().count() > 2048 {
        return Err("词条长度无效".into());
    }
    Ok(term)
}

#[tauri::command]
pub async fn present_reader_definition<R: Runtime>(
    window: WebviewWindow<R>,
    mode: tauri::State<'_, crate::presentation::HostWindowMode>,
    term: String,
) -> Result<(), String> {
    if !super::presentation::trusted_main(&window) {
        return Err("仅本地主界面可打开系统词典".into());
    }
    if mode.hidden || mode.headless || mode.mind_workbook_path.is_some() {
        return Err("静默或回放会话不可打开系统词典面板".into());
    }
    if !window.is_visible().map_err(crate::commands::map_err)? {
        return Err("系统词典需要可见的主工作区".into());
    }
    let term = dictionary_term(&term)?;
    #[cfg(target_os = "macos")]
    {
        let term = term.to_owned();
        let current_window = window.clone();
        let (sender, receiver) = tokio::sync::oneshot::channel();
        window.with_webview(move |native| {
            if sender.is_closed() {
                return;
            }
            let result = if super::presentation::trusted_main(&current_window) {
                platform::present_definition(native, &term).map_err(crate::commands::map_err)
            } else {
                Err("词典请求的阅读器宿主已离开本地工作区".into())
            };
            let _ = sender.send(result);
        }).map_err(crate::commands::map_err)?;
        receiver.await.map_err(|_| "词典请求的阅读器宿主已关闭".to_owned())?
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = term;
        Err("当前平台未提供系统词典面板".into())
    }
}
