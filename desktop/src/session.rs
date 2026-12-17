//! One local session, two long-lived worker pipes. No credentials in argv or logs.
use crate::windows::process_tree;
use regex::Regex;
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::HashSet;
use std::io::{self, BufRead, BufReader, Write};
use std::os::windows::{io::OwnedHandle, process::CommandExt};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{LazyLock, mpsc};
use std::thread;
use std::time::{Duration, Instant};
use windows_sys::Win32::System::Threading::CREATE_NO_WINDOW;

static ROOM: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^https://(?:(?:ptb|canary)\.)?discord\.com/channels/([0-9]{17,21})/([0-9]{17,21})/?(?:\?[^\s]*)?$").unwrap()
});
static ID: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[0-9]{17,21}$").unwrap());
static PRIVATE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"[0-9]{16,}|[A-Za-z0-9._-]{40,}").unwrap());

pub fn channel(link: &str) -> Option<(&str, &str)> {
    let (_, [guild, room]) = ROOM.captures(link.trim())?.extract();
    Some((guild, room))
}

#[derive(Deserialize, PartialEq, Eq, Clone, Copy)]
#[serde(rename_all = "lowercase")]
pub enum Mode {
    Pair,
    Stream,
    Watch,
}

fn default_profile() -> String {
    "badge".into()
}

#[derive(Deserialize)]
pub struct Config {
    mode: Mode,
    link: String,
    streamers: Vec<String>,
    watcher: String,
    target: String,
    minutes: u32,
    audio: bool,
    #[serde(default = "default_profile")]
    profile: String,
}

type InputError = (String, String);

impl Config {
    fn validate(&self) -> Result<(), InputError> {
        if channel(&self.link).is_none() {
            return Err(("link".into(), "Dán liên kết kênh thoại từ Discord.".into()));
        }
        let valid = |t: &str| !t.is_empty() && t.len() <= 512 && !t.contains(char::is_whitespace);
        let mut seen = HashSet::new();
        if self.mode != Mode::Watch {
            if self.streamers.is_empty() {
                return Err(("streamer-1".into(), "Cần ít nhất một Streamer.".into()));
            }
            for (index, token) in self.streamers.iter().enumerate() {
                let number = index + 1;
                if !valid(token) {
                    return Err((
                        format!("streamer-{number}"),
                        format!("Nhập token của Streamer {number}."),
                    ));
                }
                if !seen.insert(token) {
                    return Err((
                        format!("streamer-{number}"),
                        format!("Streamer {number} trùng token với tài khoản khác."),
                    ));
                }
            }
            if self.minutes > 999999 {
                return Err(("minutes".into(), "Thời lượng tối đa là 999999 phút.".into()));
            }
            if !matches!(self.profile.as_str(), "badge" | "lite" | "desktop") {
                return Err(("quality".into(), "Chất lượng phát không hợp lệ.".into()));
            }
        }
        if self.mode != Mode::Stream {
            if !valid(&self.watcher) {
                return Err(("watcher".into(), "Nhập token của Watcher.".into()));
            }
            if seen.contains(&self.watcher) {
                return Err((
                    "watcher".into(),
                    "Watcher cần tài khoản khác với các Streamer.".into(),
                ));
            }
            if self.mode == Mode::Watch && !ID.is_match(&self.target) {
                return Err((
                    "target".into(),
                    "Nhập ID người phát gồm 17 đến 21 chữ số.".into(),
                ));
            }
        }
        Ok(())
    }

    fn redact(&self, text: &str) -> String {
        let mut safe = text.to_owned();
        let mut tokens: Vec<_> = self.streamers.iter().chain([&self.watcher]).collect();
        tokens.sort_by_key(|t| std::cmp::Reverse(t.len()));
        for token in tokens {
            if !token.is_empty() {
                safe = safe.replace(token, "[ẩn]");
            }
        }
        PRIVATE
            .replace_all(&safe, "[ẩn]")
            .chars()
            .take(500)
            .collect()
    }
}

pub fn command(root: &Path, program: &str) -> Command {
    let venv = root.join(".venv/Scripts/python.exe");
    let exe = if program == "python" && venv.is_file() {
        venv
    } else {
        program.into()
    };
    let mut cmd = Command::new(exe);
    cmd.current_dir(root)
        .creation_flags(CREATE_NO_WINDOW)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    for (key, _) in std::env::vars_os() {
        if key.to_string_lossy().starts_with("SB_") {
            cmd.env_remove(key);
        }
    }
    cmd
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Worker {
    Stream,
    Watch,
}

pub enum Signal {
    Stop,
    Line(Worker, String),
    Closed(Worker),
}

struct Process {
    child: Child,
    _tree: OwnedHandle,
}

impl Process {
    fn launch(
        root: &Path,
        role: Worker,
        data: Value,
        tx: mpsc::Sender<Signal>,
    ) -> io::Result<Self> {
        let mut cmd = match role {
            Worker::Stream => {
                let mut cmd = command(root, "node");
                cmd.arg("Streamer/streamer.js");
                cmd
            }
            Worker::Watch => {
                let mut cmd = command(root, "python");
                cmd.args(["-X", "utf8", "-u", "Watcher/stream_watcher.py"]);
                cmd
            }
        };
        let mut child = cmd.stdin(Stdio::piped()).spawn()?;
        let tree = process_tree(&child).inspect_err(|_| {
            let _ = child.kill();
            let _ = child.wait();
        })?;
        let mut process = Self { child, _tree: tree };
        process.write(data)?;
        let output = process.child.stdout.take().unwrap();
        thread::spawn(move || {
            for line in BufReader::new(output).lines().map_while(Result::ok) {
                if tx.send(Signal::Line(role, line)).is_err() {
                    return;
                }
            }
            let _ = tx.send(Signal::Closed(role));
        });
        Ok(process)
    }

    fn write(&mut self, data: Value) -> io::Result<()> {
        let pipe = self.child.stdin.as_mut().unwrap();
        writeln!(pipe, "{data}")?;
        pipe.flush()
    }
}

struct Session<F> {
    root: PathBuf,
    config: Config,
    tx: mpsc::Sender<Signal>,
    emit: F,
    stream: Option<Process>,
    watch: Option<Process>,
    primary_id: String,
    watcher_id: String,
    confirmed: Vec<bool>,
}

impl<F: Fn(Value)> Session<F> {
    fn launch(&mut self, role: Worker, file: &Path) -> Result<(), &'static str> {
        let c = &self.config;
        let (guild, channel) = channel(&c.link).unwrap();
        let mut data = json!({"guild":guild, "channel":channel});
        let (slot, error) = match role {
            Worker::Stream => {
                data["tokens"] = json!(c.streamers);
                data["file"] = json!(file);
                data["wallpaper"] = json!(file.as_os_str().is_empty());
                data["minutes"] = json!(c.minutes);
                data["audio"] = json!(c.audio);
                data["profile"] = json!(c.profile);
                data["lite"] = json!(c.profile != "desktop");
                // Desktop always reports the stream's viewers: Streamer 1 for
                // the Watcher confirmation and every account for counting
                // (channel members count as viewers, like BadgeMaxxer).
                data["reportViewers"] = json!(true);
                data["capMinutes"] = json!(600);
                data["breakMinutes"] = json!(60);
                (
                    &mut self.stream,
                    "Không mở được Streamer. Kiểm tra Node.js và thư mục Streamer.",
                )
            }
            Worker::Watch => {
                let target = if c.mode == Mode::Pair {
                    &self.primary_id
                } else {
                    &c.target
                };
                if !ID.is_match(target) {
                    return Err("Chưa nhận được ID của Streamer 1.");
                }
                data["token"] = json!(c.watcher);
                data["target"] = json!(target);
                (
                    &mut self.watch,
                    "Không mở được Watcher. Kiểm tra Python và thư mục Watcher.",
                )
            }
        };
        *slot = Some(Process::launch(&self.root, role, data, self.tx.clone()).map_err(|_| error)?);
        Ok(())
    }

    fn update(&mut self, role: Worker, line: &str) -> Result<(), &'static str> {
        let Ok(frame) = serde_json::from_str::<Value>(line) else {
            return Ok(());
        };
        let Some(event) = frame["event"].as_str() else {
            return Ok(());
        };
        let user = frame["user"].as_str().unwrap_or("");
        let number = frame["number"]
            .as_u64()
            .and_then(|n| usize::try_from(n).ok());
        if role == Worker::Stream
            && !number.is_some_and(|n| (1..=self.confirmed.len()).contains(&n))
        {
            return Ok(());
        }
        if role == Worker::Stream && event == "viewer_list" {
            // Desktop: the Watcher only follows Streamer 1 (the primary
            // stream). Secondary accounts still report viewers for counting,
            // but never add a second Watcher target.
            if number != Some(1) || self.watcher_id.is_empty() {
                return Ok(());
            }
            let Some(viewers) = frame["viewers"].as_array() else {
                return Ok(());
            };
            let watching = viewers.iter().any(|v| v.as_str() == Some(&self.watcher_id));
            let old = &mut self.confirmed[0];
            if *old != watching {
                *old = watching;
                (self.emit)(json!({"type":"viewer", "number":1, "present":watching}));
            }
            return Ok(());
        }
        let source = match role {
            Worker::Watch => "watcher",
            Worker::Stream => "streamer",
        };
        let message = frame["message"].as_str().unwrap_or("");
        // Forward only non-sensitive numeric/status details (badge hours,
        // counted seconds, break resume time, consent flags, Science ack).
        let mut detail = serde_json::Map::new();
        for key in [
            "hours", "seconds", "capSec", "viewers", "minutes", "resumeAt", "off", "ok", "error",
        ] {
            if let Some(value) = frame.get(key) {
                detail.insert(key.into(), value.clone());
            }
        }
        (self.emit)(json!({
            "type":"worker", "role":source, "event":event,
            "message":self.config.redact(message), "number":number,
            "streamState":frame["stream_state"].as_str(),
            "detail": detail,
        }));
        match (role, event, number) {
            (Worker::Stream, "account", Some(1)) => self.primary_id = user.to_owned(),
            (Worker::Stream, "live", Some(1))
                if self.config.mode == Mode::Pair && self.watch.is_none() =>
            {
                self.launch(Worker::Watch, Path::new(""))?;
            }
            (Worker::Watch, "watcher_account", _) => self.watcher_id = user.to_owned(),
            _ => {}
        }
        Ok(())
    }

    fn run(&mut self, file: &Path, rx: mpsc::Receiver<Signal>) -> Result<(), &'static str> {
        let first = if self.config.mode == Mode::Watch {
            Worker::Watch
        } else {
            Worker::Stream
        };
        self.launch(first, file)?;
        while let Ok(signal) = rx.recv() {
            match signal {
                Signal::Stop => break,
                Signal::Line(role, text) => self.update(role, &text)?,
                Signal::Closed(role) => {
                    // EOF can precede process exit. Only a successful Streamer
                    // exit (e.g. its timer) is an automatic, normal session end.
                    if role == Worker::Watch {
                        return Err("Watcher đã thoát. Kiểm tra nhật ký và thư viện Python.");
                    }
                    let stream = self.stream.as_mut().unwrap();
                    if !wait_until(&mut stream.child, Instant::now() + Duration::from_secs(2)) {
                        return Err("Streamer đã thoát do lỗi. Xem nhật ký để biết chi tiết.");
                    }
                    break;
                }
            }
        }
        Ok(())
    }

    fn shutdown(&mut self) {
        let deadline = Instant::now() + Duration::from_secs(8);
        // Close both pipes before waiting on either process.
        let mut workers = [self.watch.as_mut(), self.stream.as_mut()];
        for process in workers.iter_mut().flatten() {
            process.child.stdin.take();
        }
        for process in workers.into_iter().flatten() {
            wait_until(&mut process.child, deadline);
        }
    }
}

fn wait_until(child: &mut Child, deadline: Instant) -> bool {
    while Instant::now() < deadline {
        match child.try_wait() {
            Ok(Some(status)) => return status.success(),
            Ok(None) => thread::sleep(Duration::from_millis(40)),
            Err(_) => break,
        }
    }
    let _ = child.kill();
    let _ = child.wait();
    false
}

pub fn start(
    root: PathBuf,
    config: Config,
    file: PathBuf,
    emit: impl Fn(Value) + Send + 'static,
) -> Result<mpsc::Sender<Signal>, InputError> {
    config.validate()?;
    if config.mode != Mode::Watch && !file.as_os_str().is_empty() && !file.is_file() {
        return Err((
            "pick".into(),
            "Không tìm thấy video. Vui lòng chọn lại.".into(),
        ));
    }
    let (tx, rx) = mpsc::channel();
    let commands = tx.clone();
    thread::spawn(move || {
        let mut session = Session {
            root,
            confirmed: vec![false; config.streamers.len()],
            config,
            tx,
            emit,
            stream: None,
            watch: None,
            primary_id: String::new(),
            watcher_id: String::new(),
        };
        let error = session.run(&file, rx).err();
        (session.emit)(json!({"type":"stopping"}));
        session.shutdown();
        (session.emit)(json!({"type":"end", "error":error}));
    });
    Ok(commands)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn config() -> Config {
        Config {
            mode: Mode::Pair,
            link: "https://ptb.discord.com/channels/123456789012345678/223456789012345678/?a=1"
                .into(),
            streamers: vec!["test-1".into()],
            watcher: "test-2".into(),
            target: String::new(),
            minutes: 0,
            audio: false,
            profile: "badge".into(),
        }
    }

    type Events = std::sync::Arc<std::sync::Mutex<Vec<Value>>>;

    fn session(c: Config) -> (Session<impl Fn(Value) + Send>, Events) {
        let (tx, _rx) = mpsc::channel();
        let events = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let sink = events.clone();
        let session = Session {
            root: PathBuf::new(),
            confirmed: vec![false; c.streamers.len()],
            config: c,
            tx,
            emit: move |data| sink.lock().unwrap().push(data),
            stream: None,
            watch: None,
            primary_id: String::new(),
            watcher_id: "900000000000000002".into(),
        };
        (session, events)
    }

    #[test]
    fn only_discord_voice_links_and_separate_accounts() {
        let mut c = config();
        assert!(c.validate().is_ok());
        c.streamers.push(c.watcher.clone());
        assert!(c.validate().is_err());
        c.streamers[1] = "test-3".into();
        assert!(c.validate().is_ok());
        c.link = c.link.replace("discord.com", "discord.com.example.org");
        assert!(c.validate().is_err());
    }

    #[test]
    fn watcher_only_needs_a_target_but_no_streamer_token() {
        let mut c = config();
        c.mode = Mode::Watch;
        c.streamers.clear();
        assert!(c.validate().is_err());
        c.target = "334455667788990011".into();
        assert!(c.validate().is_ok());
    }

    #[test]
    fn worker_logs_do_not_contain_tokens_or_discord_ids() {
        let mut c = config();
        c.streamers.extend(["test-12".into(), "test-123".into()]);
        assert_eq!(
            c.redact("test-123 test-12 test-2 test-1 334455667788990011"),
            "[ẩn] [ẩn] [ẩn] [ẩn] [ẩn]"
        );
    }

    #[test]
    fn validation_points_to_the_correct_dynamic_row() {
        let mut c = config();
        c.streamers = (1..=12).map(|n| format!("host-{n}")).collect();
        assert!(c.validate().is_ok());
        c.streamers[10] = c.streamers[3].clone();
        assert_eq!(c.validate().unwrap_err().0, "streamer-11");
        c.streamers[10].clear();
        assert_eq!(c.validate().unwrap_err().0, "streamer-11");
        c.streamers.clear();
        assert!(c.validate().is_err());
    }

    #[test]
    fn quality_profile_defaults_to_180p_and_rejects_unknown_values() {
        let c: Config = serde_json::from_value(json!({
            "mode": "pair", "link": "https://discord.com/channels/123456789012345678/223456789012345678",
            "streamers": ["test-1"], "watcher": "test-2", "target": "", "minutes": 0, "audio": false,
        }))
        .unwrap();
        assert_eq!(c.profile, "badge");
        let mut c = config();
        c.profile = "4k".into();
        assert_eq!(c.validate().unwrap_err().0, "quality");
        for profile in ["badge", "lite", "desktop"] {
            c.profile = profile.into();
            assert!(c.validate().is_ok());
        }
    }

    #[test]
    fn watcher_only_follows_streamer_one() {
        let mut c = config();
        c.streamers.push("test-3".into());
        let (mut s, events) = session(c);
        s.update(
            Worker::Stream,
            r#"{"event":"account","user":"900000000000000001","number":1,"message":"ready"}"#,
        )
        .unwrap();
        assert_eq!(s.primary_id, "900000000000000001");
        let watcher = "900000000000000002";
        s.update(
            Worker::Stream,
            &json!({"event":"viewer_list","number":1,"viewers":[watcher],"message":""}).to_string(),
        )
        .unwrap();
        assert_eq!(
            events.lock().unwrap().pop(),
            Some(json!({"type":"viewer","number":1,"present":true}))
        );
        // A second streamer must never move the Watcher target or produce a
        // viewer confirmation for its stream.
        s.update(
            Worker::Stream,
            r#"{"event":"account","user":"900000000000000003","number":2,"message":"ready"}"#,
        )
        .unwrap();
        s.update(
            Worker::Stream,
            &json!({"event":"viewer_list","number":2,"viewers":[watcher],"message":""}).to_string(),
        )
        .unwrap();
        assert_eq!(s.primary_id, "900000000000000001");
        assert!(
            events
                .lock()
                .unwrap()
                .iter()
                .all(|event| event["type"] != "viewer")
        );
    }

    #[test]
    fn worker_events_forward_only_safe_details() {
        let c = config();
        let (mut s, events) = session(c);
        s.update(
            Worker::Stream,
            &json!({
                "event": "counted", "number": 1, "message": "", "seconds": 300, "capSec": 36000,
                "viewers": 2, "user": "900000000000000001", "token": "secret",
            })
            .to_string(),
        )
        .unwrap();
        let value = events.lock().unwrap().pop().unwrap();
        assert_eq!(value["event"], "counted");
        assert_eq!(value["detail"]["seconds"], 300);
        assert_eq!(value["detail"]["capSec"], 36000);
        assert!(value.get("user").is_none());
        assert!(value["detail"].get("user").is_none());
        assert!(value["detail"].get("token").is_none());
    }

    #[test]
    fn secondary_round_events_are_forwarded_with_safe_details() {
        let mut c = config();
        c.streamers.push("test-3".into());
        let (mut s, events) = session(c);
        s.update(
            Worker::Stream,
            &json!({
                "event": "cap", "number": 2, "message": "Đã đủ 10 giờ tính.",
                "minutes": 60, "resumeAt": 1_800_000_000_000u64,
            })
            .to_string(),
        )
        .unwrap();
        let cap = events.lock().unwrap().pop().unwrap();
        assert_eq!(cap["event"], "cap");
        assert_eq!(cap["number"], 2);
        assert_eq!(cap["detail"]["minutes"], 60);
        assert_eq!(cap["detail"]["resumeAt"], 1_800_000_000_000u64);

        s.update(
            Worker::Stream,
            &json!({
                "event": "consent", "number": 1, "message": "Quyền riêng tư đang tắt.",
                "off": ["personalization"],
            })
            .to_string(),
        )
        .unwrap();
        let consent = events.lock().unwrap().pop().unwrap();
        assert_eq!(consent["detail"]["off"], json!(["personalization"]));

        s.update(
            Worker::Stream,
            &json!({"event": "counted", "number": 3, "message": "", "seconds": 5}).to_string(),
        )
        .unwrap();
        assert!(events.lock().unwrap().is_empty());
    }
}
