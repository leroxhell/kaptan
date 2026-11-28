use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Condvar, Mutex};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, State};

pub const WINDOW: &str = "island";
pub const UI_EVENT: &str = "island://ui";
pub const SELECT_EVENT: &str = "island://select";
pub const TOGGLE_EVENT: &str = "island://toggle";
pub const HOVER_EVENT: &str = "island://hover";

const COLLAR_SIDE: f64 = 8.0;
const COLLAR_BOTTOM: f64 = 10.0;
const PANEL_WIDTH: f64 = 340.0;
const MARGIN: f64 = 28.0;
const LIST_TOP: f64 = 2.0;
const ROW_HEIGHT: f64 = 30.0;
const POLL: Duration = Duration::from_millis(40);
const LEAVE_GRACE: Duration = Duration::from_millis(200);
const CLOSE_ANIMATION: Duration = Duration::from_millis(360);
const REPLACE_EVERY: u32 = 125;

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct IslandCluster {
    pub name: String,
    pub label: String,
    pub color: String,
    pub active: bool,
    pub ok: Option<bool>,
    pub version: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
pub struct Notch {
    pub width: f64,
    pub height: f64,
}

#[derive(Clone, Debug, Serialize)]
pub struct IslandStatus {
    pub supported: bool,
    pub notch: Option<Notch>,
    pub enabled: bool,
}

#[derive(Clone, Debug, Serialize)]
pub struct IslandUi {
    pub open: bool,
    pub clusters: Vec<IslandCluster>,
    pub notch: Notch,
}

#[derive(Default)]
pub struct IslandState {
    enabled: AtomicBool,
    open: AtomicBool,
    clusters: Mutex<Vec<IslandCluster>>,
    notch: Mutex<Option<Notch>>,
    panel_height: Mutex<f64>,
    outside_since: Mutex<Option<Instant>>,
    hovered: Mutex<Option<usize>>,
    placed: Mutex<Option<Placed>>,
    gate: Mutex<()>,
    wake: Condvar,
}

#[derive(Clone, Copy, Debug)]
struct Placed {
    centre: f64,
    top: f64,
    notch: Notch,
    collar_width: f64,
    collar_height: f64,
    island_height: f64,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Layout {
    pub x: f64,
    pub width: f64,
    pub height: f64,
    pub collar_width: f64,
    pub collar_height: f64,
    pub island_height: f64,
}

pub fn layout(notch_width: f64, notch_height: f64, panel_height: f64) -> Layout {
    Layout {
        x: notch_width / 2.0 - (PANEL_WIDTH.max(notch_width + 2.0 * COLLAR_SIDE) + 2.0 * MARGIN) / 2.0,
        width: PANEL_WIDTH.max(notch_width + 2.0 * COLLAR_SIDE) + 2.0 * MARGIN,
        height: panel_height.max(notch_height + COLLAR_BOTTOM) + MARGIN,
        collar_width: notch_width + 2.0 * COLLAR_SIDE,
        collar_height: notch_height + COLLAR_BOTTOM,
        island_height: panel_height.max(notch_height + COLLAR_BOTTOM),
    }
}

pub fn window_frame(centre: f64, top: f64, layout: Layout) -> (f64, f64, f64, f64) {
    let mut x = centre - layout.width / 2.0;
    let mut width = layout.width;
    if x.fract() != 0.0 {
        x = (centre - (width + 1.0) / 2.0).round();
        width += 1.0;
    }
    (x, top - layout.height, width, layout.height)
}

pub fn row_under(pointer_x: f64, pointer_y: f64, centre: f64, top: f64, notch_height: f64, rows: usize) -> Option<usize> {
    if pointer_x < centre - PANEL_WIDTH / 2.0 || pointer_x >= centre + PANEL_WIDTH / 2.0 {
        return None;
    }
    let below_list_top = top - notch_height - LIST_TOP - pointer_y;
    if below_list_top < 0.0 {
        return None;
    }
    let row = (below_list_top / ROW_HEIGHT) as usize;
    (row < rows).then_some(row)
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum Decision {
    Nothing,
    Open,
    Close,
}

fn decide(open: bool, over_collar: bool, inside_window: bool, left_at: Option<Instant>, now: Instant) -> (Decision, Option<Instant>) {
    if !open {
        return if over_collar { (Decision::Open, None) } else { (Decision::Nothing, None) };
    }
    if inside_window {
        return (Decision::Nothing, None);
    }
    match left_at {
        Some(left) if now.duration_since(left) >= LEAVE_GRACE => (Decision::Close, None),
        Some(left) => (Decision::Nothing, Some(left)),
        None => (Decision::Nothing, Some(now)),
    }
}

fn contains(x: f64, y: f64, width: f64, height: f64, px: f64, py: f64) -> bool {
    px >= x && px < x + width && py >= y && py < y + height
}

#[tauri::command]
pub fn island_status(state: State<'_, IslandState>) -> IslandStatus {
    platform::status(&state)
}

#[tauri::command]
pub async fn island_configure(app: AppHandle, enabled: bool) -> Result<IslandStatus, String> {
    let handle = app.clone();
    let (send, receive) = tokio::sync::oneshot::channel();
    app.run_on_main_thread(move || {
        let _ = send.send(platform::set_enabled(&handle, enabled));
    })
    .map_err(|error| error.to_string())?;
    receive.await.map_err(|_| "island task was dropped".to_string())??;
    let state = app.state::<IslandState>();
    Ok(platform::status(&state))
}

#[tauri::command]
pub fn island_snapshot(state: State<'_, IslandState>) -> IslandUi {
    IslandUi {
        open: state.open.load(Ordering::SeqCst),
        clusters: state.clusters.lock().map(|clusters| clusters.clone()).unwrap_or_default(),
        notch: state.notch.lock().ok().and_then(|notch| *notch).unwrap_or(Notch { width: 180.0, height: 32.0 }),
    }
}

#[tauri::command]
pub fn island_clusters(app: AppHandle, state: State<'_, IslandState>, clusters: Vec<IslandCluster>) {
    if let Ok(mut current) = state.clusters.lock() {
        *current = clusters;
    }
    platform::refresh(&app);
}

#[tauri::command]
pub fn island_panel_height(app: AppHandle, state: State<'_, IslandState>, height: f64) {
    if !height.is_finite() || !(0.0..=2000.0).contains(&height) {
        return;
    }
    if let Ok(mut current) = state.panel_height.lock() {
        *current = height;
    }
    platform::replace(&app);
}

#[tauri::command]
pub fn island_pick(app: AppHandle, ctx: String, add: bool) {
    use tauri::Emitter;
    let _ = app.emit_to("main", if add { TOGGLE_EVENT } else { SELECT_EVENT }, ctx);
    if !add {
        if let Some(main) = app.get_webview_window("main") {
            let _ = main.show();
            let _ = main.unminimize();
            let _ = main.set_focus();
        }
        platform::close(&app);
    }
}

pub fn shutdown(app: &AppHandle) {
    if let Some(state) = app.try_state::<IslandState>() {
        state.enabled.store(false, Ordering::SeqCst);
    }
    platform::shutdown(app);
}

#[cfg(target_os = "macos")]
mod platform {
    use super::*;
    use objc2::MainThreadMarker;
    use objc2_app_kit::{NSEvent, NSScreen, NSStatusWindowLevel, NSWindow, NSWindowCollectionBehavior};
    use objc2_foundation::{NSPoint, NSRect, NSSize};
    use std::sync::Once;
    use tauri::{Emitter, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

    static POLLER: Once = Once::new();
    static TOGGLE_SCHEDULED: AtomicBool = AtomicBool::new(false);

    pub fn status(state: &IslandState) -> IslandStatus {
        IslandStatus {
            supported: true,
            notch: state.notch.lock().ok().and_then(|notch| *notch).or_else(|| notch(MainThreadMarker::new()?).map(|rect| Notch { width: rect.size.width, height: rect.size.height })),
            enabled: state.enabled.load(Ordering::SeqCst),
        }
    }

    fn notch(mtm: MainThreadMarker) -> Option<NSRect> {
        let screen = NSScreen::screens(mtm).into_iter().find(|screen| screen.safeAreaInsets().top > 0.0)?;
        let left = screen.auxiliaryTopLeftArea();
        let right = screen.auxiliaryTopRightArea();
        let frame = screen.frame();
        let height = screen.safeAreaInsets().top;
        Some(NSRect::new(
            NSPoint::new(left.origin.x + left.size.width, frame.origin.y + frame.size.height - height),
            NSSize::new(right.origin.x - (left.origin.x + left.size.width), height),
        ))
    }

    fn ns_window(window: &WebviewWindow) -> Option<&NSWindow> {
        let pointer = window.ns_window().ok()?;
        unsafe { (pointer as *mut NSWindow).as_ref() }
    }

    pub fn set_enabled(app: &AppHandle, enabled: bool) -> Result<(), String> {
        let state = app.state::<IslandState>();
        state.enabled.store(enabled, Ordering::SeqCst);
        state.wake.notify_all();
        close(app);
        if !enabled {
            shutdown(app);
            tracing::info!("island: closed");
            return Ok(());
        }
        if MainThreadMarker::new().and_then(notch).is_none() {
            return Ok(());
        }
        let window = match app.get_webview_window(WINDOW) {
            Some(window) => window,
            None => WebviewWindowBuilder::new(app, WINDOW, WebviewUrl::App("index.html".into()))
                .title("Kaptan")
                .inner_size(PANEL_WIDTH, 120.0)
                .decorations(false)
                .transparent(true)
                .shadow(false)
                .always_on_top(true)
                .visible_on_all_workspaces(true)
                .resizable(false)
                .focused(false)
                .accept_first_mouse(true)
                .visible(false)
                .build()
                .map_err(|error| error.to_string())?,
        };
        let _ = window.set_focusable(false);
        if let Some(ns) = ns_window(&window) {
            ns.setLevel(NSStatusWindowLevel + 1);
            ns.setCollectionBehavior(
                NSWindowCollectionBehavior::CanJoinAllSpaces
                    | NSWindowCollectionBehavior::FullScreenAuxiliary
                    | NSWindowCollectionBehavior::Stationary
                    | NSWindowCollectionBehavior::IgnoresCycle,
            );
            ns.setHidesOnDeactivate(false);
        }
        replace(app);
        let _ = window.set_ignore_cursor_events(true);
        let _ = window.show();
        tracing::info!("island: shown above the menu bar");
        #[cfg(debug_assertions)]
        if std::env::var_os("KAPTAN_ISLAND_OPEN").is_some() {
            open(app);
        }
        #[cfg(debug_assertions)]
        if let Some(seconds) = std::env::var("KAPTAN_ISLAND_TOGGLE").ok().and_then(|value| value.parse::<u64>().ok()) {
            if !TOGGLE_SCHEDULED.swap(true, Ordering::SeqCst) {
                let first = app.clone();
                let second = app.clone();
                tauri::async_runtime::spawn(async move {
                    tokio::time::sleep(Duration::from_secs(seconds)).await;
                    let target = first.clone();
                    let _ = first.run_on_main_thread(move || {
                        let _ = set_enabled(&target, false);
                    });
                    tokio::time::sleep(Duration::from_secs(seconds)).await;
                    let target = second.clone();
                    let _ = second.run_on_main_thread(move || {
                        let _ = set_enabled(&target, true);
                    });
                });
            }
        }
        if let Some(ns) = ns_window(&window) {
            ns.orderFrontRegardless();
        }
        refresh(app);
        start_poller(app);
        Ok(())
    }

    pub fn replace(app: &AppHandle) {
        let Some(window) = app.get_webview_window(WINDOW) else { return };
        let Some(mtm) = MainThreadMarker::new() else { return };
        let state = app.state::<IslandState>();
        let Some(rect) = notch(mtm) else { return };
        let panel = state.panel_height.lock().map(|height| *height).unwrap_or(0.0);
        let layout = layout(rect.size.width, rect.size.height, panel);
        let (x, y, width, height) = window_frame(rect.origin.x + rect.size.width / 2.0, rect.origin.y + rect.size.height, layout);
        let frame = NSRect::new(NSPoint::new(x, y), NSSize::new(width, height));
        let notch = Notch { width: rect.size.width, height: rect.size.height };
        if let Ok(mut current) = state.notch.lock() {
            *current = Some(notch);
        }
        if let Ok(mut current) = state.placed.lock() {
            *current = Some(Placed {
                centre: frame.origin.x + frame.size.width / 2.0,
                top: rect.origin.y + rect.size.height,
                notch,
                collar_width: layout.collar_width,
                collar_height: layout.collar_height,
                island_height: layout.island_height,
            });
        }
        if let Some(ns) = ns_window(&window) {
            let now = ns.frame();
            let off = |a: f64, b: f64| (a - b).abs() > 0.75;
            if off(now.origin.x, frame.origin.x) || off(now.origin.y, frame.origin.y) || off(now.size.width, frame.size.width) || off(now.size.height, frame.size.height) {
                ns.setFrame_display(frame, false);
                tracing::info!(
                    "island: notch {:.0}x{:.0} points; window {:.0}x{:.0} points centred on it",
                    rect.size.width,
                    rect.size.height,
                    frame.size.width,
                    frame.size.height
                );
            }
        }
    }

    pub fn refresh(app: &AppHandle) {
        let state = app.state::<IslandState>();
        let ui = IslandUi {
            open: state.open.load(Ordering::SeqCst),
            clusters: state.clusters.lock().map(|clusters| clusters.clone()).unwrap_or_default(),
            notch: state.notch.lock().ok().and_then(|notch| *notch).unwrap_or(Notch { width: 180.0, height: 32.0 }),
        };
        let _ = app.emit_to(WINDOW, UI_EVENT, ui);
    }

    pub fn open(app: &AppHandle) {
        let state = app.state::<IslandState>();
        state.open.store(true, Ordering::SeqCst);
        if let Some(window) = app.get_webview_window(WINDOW) {
            let _ = window.set_ignore_cursor_events(false);
        }
        refresh(app);
    }

    pub fn close(app: &AppHandle) {
        let state = app.state::<IslandState>();
        let was_open = state.open.swap(false, Ordering::SeqCst);
        if let Ok(mut since) = state.outside_since.lock() {
            *since = None;
        }
        if let Ok(mut hovered) = state.hovered.lock() {
            if hovered.take().is_some() {
                drop(hovered);
                let _ = app.emit_to(WINDOW, HOVER_EVENT, Option::<usize>::None);
            }
        }
        if !was_open {
            return;
        }
        refresh(app);
        let handle = app.clone();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(CLOSE_ANIMATION).await;
            let target = handle.clone();
            let _ = handle.run_on_main_thread(move || {
                let state = target.state::<IslandState>();
                if !state.open.load(Ordering::SeqCst) {
                    if let Some(window) = target.get_webview_window(WINDOW) {
                        let _ = window.set_ignore_cursor_events(true);
                    }
                }
            });
        });
    }

    pub fn shutdown(app: &AppHandle) {
        if let Some(state) = app.try_state::<IslandState>() {
            state.open.store(false, Ordering::SeqCst);
            state.enabled.store(false, Ordering::SeqCst);
            state.wake.notify_all();
        }
        if let Some(window) = app.get_webview_window(WINDOW) {
            let _ = window.close();
        }
    }

    fn start_poller(app: &AppHandle) {
        POLLER.call_once(|| {
            let handle = app.clone();
            std::thread::spawn(move || {
                let mut ticks: u32 = 0;
                loop {
                    {
                        let state = handle.state::<IslandState>();
                        let Ok(gate) = state.gate.lock() else { return };
                        if !state.enabled.load(Ordering::SeqCst) {
                            if state.wake.wait(gate).is_err() {
                                return;
                            }
                            continue;
                        }
                        let (gate, waited) = state.wake.wait_timeout(gate, POLL).unwrap();
                        drop(gate);
                        if !waited.timed_out() {
                            continue;
                        }
                    }
                    ticks = ticks.wrapping_add(1);
                    if ticks.is_multiple_of(REPLACE_EVERY) {
                        let app = handle.clone();
                        let target = app.clone();
                        let _ = app.run_on_main_thread(move || replace(&target));
                    }
                    look(&handle);
                }
            });
        });
    }

    fn look(app: &AppHandle) {
        let Some(state) = app.try_state::<IslandState>() else { return };
        if !state.enabled.load(Ordering::SeqCst) || app.get_webview_window(WINDOW).is_none() {
            return;
        }
        let Some(placed) = state.placed.lock().ok().and_then(|placed| *placed) else { return };
        let pointer = NSEvent::mouseLocation();
        let over_collar = contains(
            placed.centre - placed.collar_width / 2.0,
            placed.top - placed.collar_height,
            placed.collar_width,
            placed.collar_height,
            pointer.x,
            pointer.y,
        );
        let is_open = state.open.load(Ordering::SeqCst);
        let inside = contains(
            placed.centre - PANEL_WIDTH / 2.0 - 6.0,
            placed.top - placed.island_height - 6.0,
            PANEL_WIDTH + 12.0,
            placed.island_height + 12.0,
            pointer.x,
            pointer.y,
        );
        let decision = if is_open {
            let Ok(mut since) = state.outside_since.lock() else { return };
            let (decision, left_at) = decide(true, over_collar, inside, *since, Instant::now());
            *since = left_at;
            decision
        } else {
            decide(false, over_collar, false, None, Instant::now()).0
        };
        match decision {
            Decision::Open => open(app),
            Decision::Close => close(app),
            Decision::Nothing => {}
        }
        if !is_open || decision == Decision::Close {
            return;
        }
        let rows = state.clusters.lock().map(|clusters| clusters.len()).unwrap_or(0);
        let row = if inside { row_under(pointer.x, pointer.y, placed.centre, placed.top, placed.notch.height, rows) } else { None };
        let Ok(mut hovered) = state.hovered.lock() else { return };
        if *hovered != row {
            *hovered = row;
            drop(hovered);
            tracing::debug!("island: the pointer is over row {:?}", row);
            let _ = app.emit_to(WINDOW, HOVER_EVENT, row);
        }
    }
}

#[cfg(not(target_os = "macos"))]
mod platform {
    use super::*;

    pub fn status(state: &IslandState) -> IslandStatus {
        IslandStatus { supported: false, notch: None, enabled: state.enabled.load(Ordering::SeqCst) }
    }
    pub fn set_enabled(_app: &AppHandle, _enabled: bool) -> Result<(), String> {
        Ok(())
    }
    pub fn replace(_app: &AppHandle) {}
    pub fn refresh(_app: &AppHandle) {}
    pub fn close(_app: &AppHandle) {}
    pub fn shutdown(_app: &AppHandle) {}
}

#[cfg(test)]
mod tests {
    use super::{contains, layout, COLLAR_SIDE, PANEL_WIDTH};

    #[test]
    fn the_window_is_centred_on_the_notch_and_roomy_enough_for_the_shadow() {
        let shut = layout(179.0, 32.0, 0.0);
        assert_eq!(shut.collar_width, 179.0 + 2.0 * COLLAR_SIDE);
        assert_eq!(shut.collar_height, 42.0);
        assert_eq!(shut.island_height, 42.0, "shut, the island is only as tall as the collar");
        assert_eq!(shut.width, PANEL_WIDTH + 2.0 * super::MARGIN);
        assert_eq!(shut.x, 89.5 - shut.width / 2.0, "centred on the notch");
        assert_eq!(shut.height, 42.0 + super::MARGIN, "the window is the island and room for its shadow");

        let open = layout(179.0, 32.0, 212.0);
        assert_eq!(open.island_height, 212.0, "open, it is as tall as the webview asked");
        assert_eq!(open.height, 212.0 + super::MARGIN);
        assert_eq!(open.x, shut.x, "and it does not move sideways");
    }

    #[test]
    fn a_wide_notch_still_fits_in_the_window() {
        let wide = layout(420.0, 32.0, 150.0);
        assert_eq!(wide.width, 436.0 + 2.0 * super::MARGIN);
        assert!(wide.x < 0.0, "the window starts left of the notch");
        assert_eq!(wide.x + wide.width / 2.0, 210.0, "centred on the notch all the same");
    }

    #[test]
    fn shut_it_opens_only_over_the_collar_and_open_it_closes_only_after_the_pointer_has_stayed_off() {
        use super::{decide, Decision, LEAVE_GRACE};
        use std::time::Instant;
        let now = Instant::now();
        let (decision, left_at) = decide(false, true, false, None, now);
        assert_eq!((decision, left_at), (Decision::Open, None));
        assert_eq!(decide(false, false, false, Some(now), now), (Decision::Nothing, None), "shut, the pointer anywhere else does nothing");

        assert_eq!(decide(true, false, true, Some(now - LEAVE_GRACE), now), (Decision::Nothing, None), "over the island, even long after it was left once");
        assert_eq!(decide(true, true, true, None, now), (Decision::Nothing, None));
        let (decision, left_at) = decide(true, false, false, None, now);
        assert_eq!(decision, Decision::Nothing);
        assert!(left_at.is_some(), "the first look off the island only starts counting");
        assert_eq!(decide(true, false, false, Some(now - LEAVE_GRACE / 2), now).0, Decision::Nothing, "a hand passing by does not shut it");
        assert_eq!(decide(true, false, false, Some(now - LEAVE_GRACE), now), (Decision::Close, None));
    }

    #[test]
    fn the_window_lands_with_its_centre_exactly_on_the_notch_whatever_half_point_it_is_on() {
        use super::window_frame;
        let layout = layout(179.0, 32.0, 130.0);
        let (x, y, width, height) = window_frame(735.5, 956.0, layout);
        assert_eq!(x, 537.0, "a whole point, as macOS places windows");
        assert_eq!(width % 2.0, 1.0, "an odd width, so that the centre stays on the half point");
        assert_eq!(x + width / 2.0, 735.5);
        assert_eq!((y, height), (956.0 - layout.height, layout.height), "the top edge is on the top of the screen");

        let (x, _, width, _) = window_frame(736.0, 956.0, layout);
        assert_eq!((x, width), (736.0 - layout.width / 2.0, layout.width), "a whole-point centre needs no bending");
        assert_eq!(x + width / 2.0, 736.0);
    }

    #[test]
    fn the_row_under_the_pointer_follows_the_list_s_layout() {
        use super::row_under;
        let row = |x: f64, below_the_top: f64| row_under(x, 956.0 - below_the_top, 735.5, 956.0, 32.0, 3);
        assert_eq!(row(735.5, 20.0), None, "still over the notch");
        assert_eq!(row(735.5, 33.5), None, "in the gap between the notch and the list");
        assert_eq!(row(735.5, 34.5), Some(0));
        assert_eq!(row(600.0, 63.9), Some(0));
        assert_eq!(row(735.5, 64.5), Some(1));
        assert_eq!(row(870.0, 93.9), Some(1));
        assert_eq!(row(735.5, 94.5), Some(2));
        assert_eq!(row(735.5, 124.5), None, "under the last row");
        assert_eq!(row(565.0, 50.0), None, "left of the island");
        assert_eq!(row(906.5, 50.0), None, "right of it");
        assert_eq!(row(735.5, 100.5), Some(2));
        assert_eq!(row_under(735.5, 956.0 - 100.5, 735.5, 956.0, 32.0, 2), None);
        assert_eq!(row_under(735.5, 956.0 - 100.5, 735.5, 956.0, 32.0, 3), Some(2));
    }

    #[test]
    fn a_point_is_in_a_rectangle_up_to_its_far_edges_only() {
        assert!(contains(10.0, 20.0, 30.0, 40.0, 10.0, 20.0));
        assert!(contains(10.0, 20.0, 30.0, 40.0, 39.9, 59.9));
        assert!(!contains(10.0, 20.0, 30.0, 40.0, 40.0, 30.0));
        assert!(!contains(10.0, 20.0, 30.0, 40.0, 20.0, 60.0));
        assert!(!contains(10.0, 20.0, 30.0, 40.0, 9.9, 30.0));
    }
}
