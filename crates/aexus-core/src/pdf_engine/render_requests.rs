use super::{render_cache::{SourceStamp, Style}, target_width, worker, PdfPngTile};
use anyhow::{Context, Result};
use std::collections::HashMap;
use std::path::Path;
use std::sync::{atomic::AtomicBool, Arc, Condvar, Mutex, OnceLock};

type Dimensions = (f64, f64);
type SharedResult = std::result::Result<Arc<PdfPngTile>, String>;

#[derive(PartialEq, Eq, Hash)]
struct Request { source: SourceStamp, page_index: i32, scale: u32, style: Style }

impl Request {
    fn width(&self, (w, h): Dimensions) -> Option<i32> { target_width(f32::from_bits(self.scale), w, h) }
    fn same_page(&self, other: &Self) -> bool { self.page_index == other.page_index && self.source == other.source }
    fn equivalent(&self, other: &Self, size: Dimensions) -> bool {
        self.style == other.style && self.width(size).is_some_and(|width| Some(width) == other.width(size))
    }
}

#[derive(Default)]
struct Progress { size: Option<Dimensions>, result: Option<SharedResult> }

struct Flight {
    request: Arc<Request>,
    foreground: worker::Foreground,
    progress: Mutex<Progress>,
    ready: Condvar,
}

impl Flight {
    fn result(&self) -> Result<Arc<PdfPngTile>> {
        let progress = self.progress.lock().unwrap_or_else(|e| e.into_inner());
        let done = self.ready.wait_while(progress, |p| p.result.is_none()).unwrap_or_else(|e| e.into_inner());
        done.result.as_ref().expect("completed PDF request").clone().map_err(anyhow::Error::msg)
    }

    fn wait_for_size(&self) -> Result<Dimensions> {
        let progress = self.progress.lock().unwrap_or_else(|e| e.into_inner());
        let known = self.ready.wait_while(progress, |p| p.size.is_none() && p.result.is_none()).unwrap_or_else(|e| e.into_inner());
        if let Some(size) = known.size { return Ok(size); }
        match known.result.as_ref().expect("PDF geometry or result") {
            Ok(tile) => Ok((tile.page_width_pt, tile.page_height_pt)),
            Err(error) => Err(anyhow::Error::msg(error.clone())),
        }
    }
}

/// The owner publishes the actual PDFium page dimensions as soon as it opens the page.
#[derive(Clone)]
pub(super) struct Geometry(Option<Arc<Flight>>);

impl Geometry {
    pub(super) fn unshared() -> Self { Self(None) }

    pub(super) fn is_foreground(&self) -> bool {
        self.0.as_ref().is_some_and(|flight| flight.foreground.load(std::sync::atomic::Ordering::Acquire))
    }

    pub(super) fn check_source(&self, stamp: Option<&SourceStamp>) -> Result<()> {
        anyhow::ensure!(self.0.as_ref().is_none_or(|f| Some(&f.request.source) == stamp), "PDF source changed before render");
        Ok(())
    }
    pub(super) fn publish(&self, width: f64, height: f64) {
        if let Some(flight) = &self.0 {
            flight.progress.lock().unwrap_or_else(|e| e.into_inner()).size = Some((width, height));
            flight.ready.notify_all();
        }
    }
}

#[derive(Default)]
struct Registry { requests: Mutex<HashMap<Arc<Request>, Arc<Flight>>>, space: Condvar }

enum Admission { Lead(Arc<Flight>), Join(Arc<Flight>), Discover(Arc<Flight>) }

impl Registry {
    fn admit(&self, key: &Arc<Request>, background: bool, known: Option<Dimensions>) -> Result<Admission> {
        let mut requests = self.requests.lock().unwrap_or_else(|e| e.into_inner());
        let share = |flight: &Arc<Flight>| {
            if !background { worker::promote(&flight.foreground); }
            Arc::clone(flight)
        };
        loop {
            if let Some(flight) = requests.get(key) { return Ok(Admission::Join(share(flight))); }
            // Different styles cannot share pixels. Do not promote an obsolete
            // theme just to discover the size of a newly visible page.
            let mut same_page = requests.values().filter(|f| key.same_page(&f.request) && key.style == f.request.style);
            let size = known.or_else(|| same_page.clone().find_map(|f| f.progress.lock().unwrap_or_else(|e| e.into_inner()).size));
            if let Some(size) = size {
                key.width(size).context("PDF page cannot fit the raster bounds")?;
                if let Some(flight) = same_page.find(|f| key.equivalent(&f.request, size)) {
                    return Ok(Admission::Join(share(flight)));
                }
            } else if let Some(first) = same_page.next() {
                // No width guess or second queue slot for an unopened page, even across different scales.
                return Ok(Admission::Discover(share(first)));
            }
            if background && requests.len() >= worker::PREFETCH_LIMIT { anyhow::bail!("PDF prefetch capacity reached"); }
            if requests.len() < worker::CAPACITY {
                let flight = Arc::new(Flight { request: Arc::clone(key), foreground: Arc::new(AtomicBool::new(!background)),
                    progress: Mutex::new(Progress { size, result: None }), ready: Condvar::new() });
                requests.insert(Arc::clone(key), Arc::clone(&flight));
                return Ok(Admission::Lead(flight));
            }
            requests = self.space.wait(requests).unwrap_or_else(|e| e.into_inner());
        }
    }
}

struct Completion<'a> { registry: &'a Registry, flight: Option<&'a Flight> }

impl Completion<'_> {
    fn publish(&mut self, result: SharedResult) {
        let Some(flight) = self.flight.take() else { return };
        let mut requests = self.registry.requests.lock().unwrap_or_else(|e| e.into_inner());
        flight.progress.lock().unwrap_or_else(|e| e.into_inner()).result = Some(result);
        requests.remove(&flight.request);
        flight.ready.notify_all();
        self.registry.space.notify_all();
    }
}

impl Drop for Completion<'_> {
    fn drop(&mut self) {
        if self.flight.is_some() { self.publish(Err("PDF render request interrupted".into())); }
    }
}

pub(super) fn share(path: &Path, page_index: i32, scale: f32, style: Style, background: bool,
    work: impl FnOnce(worker::Foreground, Geometry) -> Result<Arc<PdfPngTile>>) -> Result<Arc<PdfPngTile>> {
    anyhow::ensure!(scale.is_finite(), "invalid PDF render geometry");
    let Some(source) = SourceStamp::read(path) else {
        return work(Arc::new(AtomicBool::new(!background)), Geometry(None));
    };
    // A warm raster never waits behind the PDFium queue. The owner still checks
    // again on a miss to cover another request completing before admission.
    if let Some(tile) = super::render_cache::get(&source, page_index, scale, style, !background) {
        return Ok(tile);
    }
    let key = Arc::new(Request { source, page_index, scale: scale.clamp(0.35, 3.5).to_bits(), style });
    static REGISTRY: OnceLock<Registry> = OnceLock::new();
    let registry = REGISTRY.get_or_init(Registry::default);
    let mut known = None;
    let flight = loop {
        match registry.admit(&key, background, known)? {
            Admission::Lead(first) => {
                let mut done = Completion { registry, flight: Some(&first) };
                done.publish(work(Arc::clone(&first.foreground), Geometry(Some(Arc::clone(&first)))).map_err(|error| format!("{error:#}")));
                break Arc::clone(&first);
            }
            Admission::Join(flight) => break flight,
            Admission::Discover(first) => {
                let size = first.wait_for_size()?;
                if key.equivalent(&first.request, size) { break first; }
                known = Some(size);
            }
        }
    };
    flight.result()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::Ordering;

    #[test]
    fn theme_switch_does_not_promote_obsolete_prefetch() -> Result<()> {
        let file = tempfile::NamedTempFile::new()?;
        let source = SourceStamp::read(file.path()).context("missing file version")?;
        let key = |dark| Arc::new(Request {
            source: source.clone(), page_index: 0, scale: 1.0_f32.to_bits(),
            style: Style::new(dark, None, true),
        });
        let registry = Registry::default();
        let Admission::Lead(light) = registry.admit(&key(false), true, None)? else { panic!("no leader") };
        assert!(matches!(registry.admit(&key(true), false, None)?, Admission::Lead(_)));
        assert!(!light.foreground.load(Ordering::Acquire));
        Ok(())
    }

    #[test]
    fn unopened_page_shares_discovery_and_equal_integer_width_without_a_second_slot() -> Result<()> {
        let file = tempfile::NamedTempFile::new()?;
        let source = SourceStamp::read(file.path()).context("missing file version")?;
        let key = |scale: f32| Arc::new(Request { source: source.clone(), page_index: 0,
            scale: scale.to_bits(), style: Style::new(false, None, true) });
        let registry = Registry::default();
        let (a, b) = (key(1.0), key(1.0001));
        let Admission::Lead(first) = registry.admit(&a, true, None)? else { panic!("missing leader") };
        let Admission::Discover(waiting) = registry.admit(&b, false, None)? else { panic!("duplicate unopened page") };
        assert!(Arc::ptr_eq(&first, &waiting));
        assert!(first.foreground.load(Ordering::Acquire));
        Geometry(Some(Arc::clone(&first))).publish(600.0, 800.0);
        assert!(b.equivalent(&first.request, waiting.wait_for_size()?));
        let Admission::Join(equal) = registry.admit(&b, false, None)? else { panic!("duplicate effective width") };
        assert!(Arc::ptr_eq(&first, &equal));
        assert!(matches!(registry.admit(&key(2.0), false, None)?, Admission::Lead(_)));
        assert_eq!(registry.requests.lock().unwrap().len(), 2);
        Ok(())
    }
}
