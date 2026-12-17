#![windows_subsystem = "windows"]

mod session;
mod windows;

use base64::{Engine, engine::general_purpose::STANDARD};
use serde::Deserialize;
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::{env, sync::mpsc, thread};
use tao::{
    dpi::{LogicalSize, PhysicalPosition},
    event::{Event, WindowEvent},
    event_loop::{ControlFlow, EventLoopBuilder},
    platform::windows::{IconExtWindows, WindowBuilderExtWindows},
    window::{Icon, ResizeDirection, WindowBuilder},
};
use wry::{NewWindowResponse, WebContext, WebView, WebViewBuilder, WebViewBuilderExtWindows};

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "lowercase")]
enum Action {
    Minimize,
    Maximize,
    Resize { edge: String },
    Close,
    Paste,
    Pick,
    Reset,
    Check,
    Start { config: session::Config },
    Stop,
}

enum Message {
    Request(Action),
    Update(Value),
    Video(PathBuf, Option<String>),
}

fn send(view: &WebView, data: Value) {
    let _ = view.evaluate_script(&format!("window.receive({data})"));
}

fn root_dir() -> PathBuf {
    let exe = env::current_exe().expect("StreamBadge.exe");
    let dir = exe.parent().unwrap();
    if dir.ends_with("desktop/target/release") || dir.ends_with("desktop/target/debug") {
        return dir.ancestors().nth(3).unwrap().to_owned();
    }
    dir.to_owned()
}

fn thumbnail(root: &Path, file: &Path) -> Option<String> {
    let ext = file.extension()?.to_str()?.to_ascii_lowercase();
    if !file.is_file() || !["mp4", "mkv", "mov", "webm"].contains(&ext.as_str()) {
        return None;
    }
    let result = session::command(root, "ffmpeg")
        .args([
            "-nostdin",
            "-v",
            "error",
            "-protocol_whitelist",
            "file",
            "-i",
        ])
        .arg(file)
        .args([
            "-vf",
            "scale=800:450:force_original_aspect_ratio=decrease,pad=800:450:(ow-iw)/2:(oh-ih)/2",
            "-frames:v",
            "1",
            "-c:v",
            "mjpeg",
            "-f",
            "image2pipe",
            "pipe:1",
        ])
        .output()
        .ok()?;
    (result.status.success() && !result.stdout.is_empty())
        .then(|| format!("data:image/jpeg;base64,{}", STANDARD.encode(result.stdout)))
}

fn check(root: &Path) -> Value {
    let ok = |program, args: &[&str]| {
        session::command(root, program)
            .args(args)
            .output()
            .is_ok_and(|o| o.status.success())
    };
    let ffmpeg = ok("ffmpeg", &["-version"]);
    let watcher = root.join("Watcher/stream_watcher.py").is_file()
        && ok(
            "python",
            &[
                "-B",
                "-c",
                "import sys;sys.path.insert(0,'Watcher');from stream_watcher import StreamWatcher",
            ],
        );
    let streamer = root.join("Streamer/streamer.js").is_file()
        && session::command(&root.join("Streamer"), "node")
            .args([
                "--input-type=module",
                "-e",
                "import '@lng2004/discord.js-selfbot-v13'; import '@dank074/discord-video-stream';",
            ])
            .output()
            .is_ok_and(|o| o.status.success());
    json!({"type":"check", "ffmpeg":ffmpeg, "streamer":streamer, "watcher":watcher})
}

fn resize(edge: &str) -> Option<ResizeDirection> {
    use ResizeDirection::*;
    Some(match edge {
        "n" => North,
        "s" => South,
        "e" => East,
        "w" => West,
        "nw" => NorthWest,
        "sw" => SouthWest,
        "ne" => NorthEast,
        "se" => SouthEast,
        _ => return None,
    })
}

fn main() {
    let root = root_dir();
    let event_loop = EventLoopBuilder::<Message>::with_user_event().build();
    let icon = Icon::from_resource(32512, None).ok();
    let mut builder = WindowBuilder::new()
        .with_title("StreamBadge")
        .with_window_icon(icon.clone())
        .with_taskbar_icon(icon)
        .with_decorations(false)
        .with_undecorated_shadow(true)
        .with_visible(false)
        .with_inner_size(LogicalSize::new(1100, 734))
        .with_min_inner_size(LogicalSize::new(680, 500));
    if let Some(monitor) = event_loop.primary_monitor() {
        let scale = monitor.scale_factor();
        let screen = monitor.size().to_logical::<f64>(scale);
        let w = 1100.0_f64.min(screen.width - 40.);
        let h = 734.0_f64.min(screen.height - 82.);
        let origin = monitor.position();
        builder = builder
            .with_inner_size(LogicalSize::new(w, h))
            .with_position(PhysicalPosition::new(
                origin.x + ((screen.width - w) * scale / 2.) as i32,
                origin.y + ((screen.height - h - 44.) * scale / 2.) as i32,
            ));
    }
    let window = builder.build(&event_loop).expect("StreamBadge window");
    let html = include_str!("../ui/index.html")
        .replace("/*STYLE*/", include_str!("../ui/style.css"))
        .replace("/*SCRIPT*/", include_str!("../ui/app.js"))
        .replace(
            "{{AURORA}}",
            &STANDARD.encode(include_bytes!("../../Streamer/aurora.png")),
        );
    let data = env::var_os("LOCALAPPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(env::temp_dir);
    let mut context = WebContext::new(Some(data.join("StreamBadge/WebView2")));
    let proxy = event_loop.create_proxy();
    let view = WebViewBuilder::new_with_web_context(&mut context)
        .with_html(html)
        .with_background_color((13, 15, 21, 255))
        .with_incognito(true)
        .with_devtools(false)
        .with_general_autofill_enabled(false)
        .with_browser_accelerator_keys(false)
        .with_hotkeys_zoom(false)
        .with_default_context_menus(false)
        .with_navigation_handler({
            // NavigateToString uses a data URI for the initial navigation.
            let first = std::cell::Cell::new(true);
            move |url| first.replace(false) && (url.starts_with("data:") || url == "about:blank")
        })
        .with_new_window_req_handler(|_, _| NewWindowResponse::Deny)
        .with_ipc_handler(move |request| {
            if let Ok(action) = serde_json::from_str::<Action>(request.body()) {
                let _ = proxy.send_event(Message::Request(action));
            }
        })
        .build(&window);
    let Ok(view) = view else {
        rfd::MessageDialog::new()
            .set_title("StreamBadge")
            .set_description("Không mở được giao diện. Kiểm tra Microsoft Edge WebView2 Runtime.")
            .set_level(rfd::MessageLevel::Error)
            .show();
        return;
    };
    let proxy = event_loop.create_proxy();
    let mut active: Option<mpsc::Sender<session::Signal>> = None;
    let mut video = PathBuf::new();
    let mut closing = false;
    let mut picking = false;
    window.set_visible(true);
    event_loop.run(move |event, _, flow| {
        *flow = ControlFlow::Wait;
        let action = match event {
            Event::WindowEvent { event: WindowEvent::CloseRequested, .. } => Action::Close,
            Event::UserEvent(Message::Request(request)) => request,
            Event::UserEvent(Message::Update(data)) => {
                if data["type"] == "end" {
                    active = None;
                    if closing {
                        *flow = ControlFlow::Exit;
                        return;
                    }
                }
                send(&view, data);
                return;
            }
            Event::UserEvent(Message::Video(path, image)) => {
                picking = false;
                if let Some(image) = image {
                    video = path;
                    let name = video.file_name().unwrap().to_string_lossy();
                    send(&view, json!({"type":"video", "name":name, "image":image}));
                } else {
                    send(&view, json!({"type":"video","error":"Không đọc được video. Kiểm tra tệp và FFmpeg."}));
                }
                return;
            }
            _ => return,
        };
        match action {
            Action::Close => {
                if let Some(tx) = &active {
                    closing = true;
                    window.set_visible(false);
                    let _ = tx.send(session::Signal::Stop);
                } else {
                    *flow = ControlFlow::Exit;
                }
            }
            Action::Minimize => window.set_minimized(true),
            Action::Maximize => window.set_maximized(!window.is_maximized()),
            Action::Resize { edge } if !window.is_maximized() => {
                if let Some(direction) = resize(&edge) {
                    let _ = window.drag_resize_window(direction);
                }
            }
            Action::Paste if active.is_none() => {
                let link = windows::clipboard_text().filter(|s| session::channel(s).is_some());
                send(&view, json!({"type":"paste","link":link}));
            }
            Action::Pick if active.is_none() && !picking => {
                if let Some(file) = rfd::FileDialog::new().set_parent(&window)
                    .set_title("Chọn video để phát lặp")
                    .add_filter("Video", &["mp4","mkv","webm","mov"]).pick_file() {
                    picking = true;
                    send(&view, json!({"type":"loading"}));
                    let tx = proxy.clone();
                    let root = root.clone();
                    thread::spawn(move || {
                        let image = thumbnail(&root, &file);
                        let _ = tx.send_event(Message::Video(file, image));
                    });
                }
            }
            Action::Reset if active.is_none() && !picking => {
                video.clear();
                send(&view, json!({"type":"video"}));
            }
            Action::Check => {
                let tx = proxy.clone();
                let root = root.clone();
                thread::spawn(move || { let _ = tx.send_event(Message::Update(check(&root))); });
            }
            Action::Start { config } if active.is_none() && !picking && !closing => {
                let tx = proxy.clone();
                match session::start(root.clone(), config, video.clone(), move |data| {
                    let _ = tx.send_event(Message::Update(data));
                }) {
                    Ok(handle) => {
                        active = Some(handle);
                        send(&view, json!({"type":"started"}));
                    }
                    Err((field, message)) => send(&view, json!({"type":"invalid","field":field,"message":message})),
                }
            }
            Action::Stop => {
                if let Some(tx) = &active { let _ = tx.send(session::Signal::Stop); }
            }
            _ => {}
        }
    });
}
