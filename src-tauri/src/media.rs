//! Media work: folder scanning, probing and clip rendering — all through the bundled ffmpeg.

use serde::{Deserialize, Serialize};
use std::collections::{HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Mutex, OnceLock};
use tauri::{AppHandle, Emitter};

const VIDEO_EXT: &[&str] = &[
    "mp4", "m4v", "mkv", "webm", "mov", "avi", "wmv", "flv", "ts", "mts", "m2ts", "mpg", "mpeg", "3gp", "ogv",
];

/// Prefer the ffmpeg bundled next to the executable (sidecar), then the dev copy, then PATH.
pub fn ffmpeg_path() -> PathBuf {
    if let Ok(exe) = std::env::current_exe() {
        let p = exe.with_file_name("ffmpeg.exe");
        if p.exists() {
            return p;
        }
    }
    let dev = Path::new(env!("CARGO_MANIFEST_DIR")).join("binaries/ffmpeg-x86_64-pc-windows-msvc.exe");
    if dev.exists() {
        return dev;
    }
    PathBuf::from("ffmpeg")
}

pub fn ffmpeg() -> Command {
    let mut c = Command::new(ffmpeg_path());
    c.stdin(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        c.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    c
}

#[tauri::command]
pub async fn ffmpeg_info() -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(|| {
        let out = ffmpeg().arg("-version").output().map_err(|e| format!("ffmpeg not found: {e}"))?;
        let text = String::from_utf8_lossy(&out.stdout);
        Ok(format!("{} — {}", text.lines().next().unwrap_or("ffmpeg"), ffmpeg_path().display()))
    })
    .await
    .map_err(|e| e.to_string())?
}

// ───────────────────────────── probing ─────────────────────────────

#[derive(Serialize, Clone, Default)]
pub struct Probe {
    pub path: String,
    pub name: String,
    pub duration: f64,
    pub width: u32,
    pub height: u32,
    /// Sidecar subtitle files (videos only).
    pub subs: Vec<String>,
}

/// Parse `ffmpeg -i` banner output for duration and display dimensions.
fn probe(path: &Path) -> Probe {
    let mut p = Probe {
        path: path.to_string_lossy().into_owned(),
        name: path.file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default(),
        ..Default::default()
    };
    let Ok(out) = ffmpeg().arg("-hide_banner").arg("-i").arg(path).output() else { return p };
    let text = String::from_utf8_lossy(&out.stderr);
    let mut rotated = false;
    for line in text.lines() {
        let l = line.trim();
        if let Some(rest) = l.strip_prefix("Duration:") {
            let ts = rest.trim().split(',').next().unwrap_or("");
            let parts: Vec<f64> = ts.split(':').filter_map(|x| x.trim().parse().ok()).collect();
            if parts.len() == 3 {
                p.duration = parts[0] * 3600.0 + parts[1] * 60.0 + parts[2];
            }
        } else if p.width == 0 && l.starts_with("Stream #") && l.contains("Video:") {
            for tok in l.split(|c: char| c == ',' || c == ' ') {
                if let Some((w, h)) = tok.split_once('x') {
                    if w.len() >= 2 && h.len() >= 2 && w.bytes().all(|b| b.is_ascii_digit()) && h.bytes().all(|b| b.is_ascii_digit()) {
                        p.width = w.parse().unwrap_or(0);
                        p.height = h.parse().unwrap_or(0);
                        break;
                    }
                }
            }
        } else if l.contains("rotation of -90") || l.contains("rotation of 90") || l.contains("rotate          : 90") || l.contains("rotate          : 270") {
            rotated = true;
        }
    }
    if rotated {
        std::mem::swap(&mut p.width, &mut p.height);
    }
    p
}

const IMAGE_EXT: &[&str] = &["png", "jpg", "jpeg", "webp", "gif", "bmp", "avif", "svg", "tif", "tiff"];

fn has_ext(p: &Path, list: &[&str]) -> bool {
    p.extension()
        .and_then(|e| e.to_str())
        .map(|e| list.contains(&e.to_ascii_lowercase().as_str()))
        .unwrap_or(false)
}

fn is_video(p: &Path) -> bool {
    has_ext(p, VIDEO_EXT)
}

fn is_image(p: &Path) -> bool {
    has_ext(p, IMAGE_EXT)
}

const DOC_EXT: &[&str] = &["pdf", "epub", "cbz"];

fn is_doc(p: &Path) -> bool {
    has_ext(p, DOC_EXT)
}

fn natural_key(s: &str) -> Vec<(u8, u64, String)> {
    // Split into digit / non-digit runs so "2 intro" sorts before "10 outro".
    let mut out = Vec::new();
    let mut buf = String::new();
    let mut digit = None;
    for ch in s.chars() {
        let d = ch.is_ascii_digit();
        if digit.is_some() && digit != Some(d) {
            out.push(run(&buf, digit.unwrap()));
            buf.clear();
        }
        digit = Some(d);
        buf.push(ch);
    }
    if let Some(d) = digit {
        out.push(run(&buf, d));
    }
    fn run(b: &str, d: bool) -> (u8, u64, String) {
        if d { (0, b.parse().unwrap_or(u64::MAX), String::new()) } else { (1, 0, b.to_lowercase()) }
    }
    out
}

#[derive(Serialize)]
pub struct ScannedChapter {
    /// Folder name relative to the scanned root ("" for loose files / the root itself).
    pub name: String,
    pub videos: Vec<Probe>,
    pub images: Vec<Probe>,
    /// PDF / EPUB / CBZ documents.
    pub docs: Vec<Probe>,
}

/// (chapter name, videos, images)
/// (chapter name, videos, images, documents)
type Group = (String, Vec<PathBuf>, Vec<PathBuf>, Vec<PathBuf>);

/// Images come along only from folders that also hold videos (or the dropped folder itself),
/// so texture/asset packs don't flood the canvas.
fn walk(dir: &Path, root: &Path, groups: &mut Vec<Group>) {
    let Ok(rd) = std::fs::read_dir(dir) else { return };
    let mut files = Vec::new();
    let mut images = Vec::new();
    let mut docs = Vec::new();
    let mut dirs = Vec::new();
    for e in rd.flatten() {
        let p = e.path();
        let hidden = e.file_name().to_string_lossy().starts_with('.');
        if hidden {
            continue;
        }
        if p.is_dir() {
            dirs.push(p);
        } else if is_video(&p) {
            files.push(p);
        } else if is_image(&p) {
            images.push(p);
        } else if is_doc(&p) {
            docs.push(p);
        }
    }
    let by_name = |p: &PathBuf| natural_key(&p.file_name().unwrap_or_default().to_string_lossy());
    files.sort_by_key(by_name);
    images.sort_by_key(by_name);
    dirs.sort_by_key(by_name);
    docs.sort_by_key(by_name);
    if files.is_empty() && docs.is_empty() && dir != root {
        images.clear();
    }
    if !files.is_empty() || !images.is_empty() || !docs.is_empty() {
        let rel = dir.strip_prefix(root).unwrap_or(dir);
        let name = if rel.as_os_str().is_empty() {
            root.file_name().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default()
        } else {
            rel.components().map(|c| c.as_os_str().to_string_lossy().into_owned()).collect::<Vec<_>>().join(" / ")
        };
        groups.push((name, files, images, docs));
    }
    for d in dirs {
        walk(&d, root, groups);
    }
}

#[derive(Serialize, Clone)]
struct ScanProgress {
    done: usize,
    total: usize,
}

/// Scan dropped/chosen paths. Folders become chapters (one per subfolder containing videos);
/// loose files are returned in a chapter with an empty name.
#[tauri::command]
pub async fn scan_paths(app: AppHandle, paths: Vec<String>) -> Result<Vec<ScannedChapter>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut groups: Vec<Group> = Vec::new();
        let (mut loose, mut loose_img, mut loose_doc) = (Vec::new(), Vec::new(), Vec::new());
        for p in paths.iter().map(PathBuf::from) {
            if p.is_dir() {
                walk(&p, &p, &mut groups);
            } else if is_video(&p) {
                loose.push(p);
            } else if is_image(&p) {
                loose_img.push(p);
            } else if is_doc(&p) {
                loose_doc.push(p);
            }
        }
        if !loose.is_empty() || !loose_img.is_empty() || !loose_doc.is_empty() {
            groups.insert(0, (String::new(), loose, loose_img, loose_doc));
        }
        let all: Vec<PathBuf> = groups.iter().flat_map(|g| g.1.iter().chain(g.2.iter()).cloned()).collect();
        let total = all.len();
        let results: Vec<Mutex<Probe>> = (0..total).map(|_| Mutex::new(Probe::default())).collect();
        let next = AtomicUsize::new(0);
        let done = AtomicUsize::new(0);
        let workers = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(4).clamp(2, 8);
        std::thread::scope(|s| {
            for _ in 0..workers {
                s.spawn(|| loop {
                    let i = next.fetch_add(1, Ordering::SeqCst);
                    if i >= total {
                        break;
                    }
                    *results[i].lock().unwrap() = probe(&all[i]);
                    let d = done.fetch_add(1, Ordering::SeqCst) + 1;
                    let _ = app.emit("scan-progress", ScanProgress { done: d, total });
                });
            }
        });
        let mut it = results.into_iter().map(|m| m.into_inner().unwrap()).map(|mut p| {
            if is_video(Path::new(&p.path)) {
                p.subs = subs_for(Path::new(&p.path));
            }
            p
        });
        Ok(groups
            .into_iter()
            .map(|(name, files, images, docs)| ScannedChapter {
                name,
                videos: it.by_ref().take(files.len()).collect(),
                images: it.by_ref().take(images.len()).collect(),
                // documents aren't probed by ffmpeg; the reader inspects them
                docs: docs
                    .iter()
                    .map(|p| Probe {
                        path: p.to_string_lossy().into_owned(),
                        name: p.file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default(),
                        ..Default::default()
                    })
                    .collect(),
            })
            .collect())
    })
    .await
    .map_err(|e| e.to_string())?
}

// ───────────────────────────── clip rendering ─────────────────────────────

#[derive(Deserialize, Clone, Copy)]
pub struct Crop {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

#[derive(Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ClipJob {
    pub strip_id: String,
    pub src: String,
    pub start: f64,
    pub end: f64,
    pub crop: Option<Crop>,
    pub src_w: u32,
    pub src_h: u32,
    pub key: String,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct ClipProgress {
    project_id: String,
    strip_id: String,
    key: String,
    state: &'static str, // "running" | "done" | "error"
    path: String,
    error: String,
    queued: usize,
}

struct Queue {
    jobs: VecDeque<(String, PathBuf, ClipJob)>,
    keys: HashSet<String>,
    running: bool,
}

fn queue() -> &'static Mutex<Queue> {
    static Q: OnceLock<Mutex<Queue>> = OnceLock::new();
    Q.get_or_init(|| Mutex::new(Queue { jobs: VecDeque::new(), keys: HashSet::new(), running: false }))
}

fn even(v: f64) -> u32 {
    ((v.max(2.0) as u32) / 2) * 2
}

fn render(job: &ClipJob, out: &Path) -> Result<(), String> {
    let (sw, sh) = (job.src_w as f64, job.src_h as f64);
    let mut filters = Vec::new();
    let (mut w, mut h) = (sw, sh);
    if let (Some(c), true) = (job.crop, sw > 0.0 && sh > 0.0) {
        let cw = even(c.w * sw);
        let ch = even(c.h * sh);
        let cx = ((c.x * sw) as u32).min(job.src_w.saturating_sub(cw));
        let cy = ((c.y * sh) as u32).min(job.src_h.saturating_sub(ch));
        filters.push(format!("crop={cw}:{ch}:{cx}:{cy}"));
        w = cw as f64;
        h = ch as f64;
    }
    if w > 0.0 && h > 0.0 {
        // Cap the longest edge so dozens of clips can loop at once on the canvas.
        let s = (1280.0 / w.max(h)).min(1.0);
        filters.push(format!("scale={}:{}", even(w * s), even(h * s)));
    } else {
        filters.push("scale=trunc(iw/2)*2:trunc(ih/2)*2".into());
    }
    let part = out.with_extension("part.mp4");
    let dur = (job.end - job.start).max(0.1);
    let status = ffmpeg()
        .args(["-y", "-hide_banner", "-loglevel", "error"])
        .args(["-ss", &format!("{:.3}", job.start.max(0.0))])
        .arg("-i")
        .arg(&job.src)
        .args(["-t", &format!("{dur:.3}")])
        .args(["-vf", &filters.join(",")])
        .args(["-an", "-c:v", "libx264", "-preset", "veryfast", "-crf", "21", "-pix_fmt", "yuv420p", "-g", "24"])
        .args(["-movflags", "+faststart"])
        .arg(&part)
        .stderr(Stdio::piped())
        .output()
        .map_err(|e| format!("could not start ffmpeg: {e}"))?;
    if !status.status.success() {
        let _ = std::fs::remove_file(&part);
        let err = String::from_utf8_lossy(&status.stderr);
        return Err(err.lines().last().unwrap_or("ffmpeg failed").to_string());
    }
    std::fs::rename(&part, out).map_err(|e| e.to_string())
}

/// Queue clip renders. Jobs whose output already exists complete immediately.
/// Progress is reported through `clip-progress` events.
#[tauri::command]
pub fn generate_clips(app: AppHandle, project_id: String, jobs: Vec<ClipJob>) -> Result<(), String> {
    let dir = crate::store::render_root(&app, &project_id)?.join("clips");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let spawn = {
        let mut q = queue().lock().unwrap();
        for job in jobs {
            if job.key.is_empty() || !job.key.chars().all(|c| c.is_ascii_alphanumeric()) {
                continue;
            }
            if q.keys.insert(job.key.clone()) {
                q.jobs.push_back((project_id.clone(), dir.clone(), job));
            }
        }
        let s = !q.running && !q.jobs.is_empty();
        if s {
            q.running = true;
        }
        s
    };
    if spawn {
        std::thread::spawn(move || loop {
            let (pid, dir, job, queued) = {
                let mut q = queue().lock().unwrap();
                match q.jobs.pop_front() {
                    Some((p, d, j)) => {
                        let n = q.jobs.len();
                        (p, d, j, n)
                    }
                    None => {
                        q.running = false;
                        break;
                    }
                }
            };
            let out = dir.join(format!("{}.mp4", job.key));
            let path = out.to_string_lossy().into_owned();
            let mk = |state, error: String| ClipProgress {
                project_id: pid.clone(),
                strip_id: job.strip_id.clone(),
                key: job.key.clone(),
                state,
                path: path.clone(),
                error,
                queued,
            };
            let result = if out.exists() {
                Ok(())
            } else {
                let _ = app.emit("clip-progress", mk("running", String::new()));
                render(&job, &out)
            };
            queue().lock().unwrap().keys.remove(&job.key);
            let _ = match result {
                Ok(()) => app.emit("clip-progress", mk("done", String::new())),
                Err(e) => app.emit("clip-progress", mk("error", e)),
            };
        });
    }
    Ok(())
}

// ───────────────────────────── playable copies ─────────────────────────────
//
// WebView2 rejects some files outright (e.g. MP2 audio inside MP4, HEVC, WMV). For those we make a
// playback proxy: video stream copied when the browser can decode it (else re-encoded to H.264).
// Two tiers: video-only (a remux, seconds — enough for muted canvas nodes) and with audio converted
// to AAC (slower — made only when the editor needs sound). Renders and stills keep the original.

fn proxies_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let base = match crate::store::load_settings(app).render_dir {
        Some(d) if !d.trim().is_empty() => PathBuf::from(d),
        _ => crate::store::library_dir(app)?,
    };
    Ok(base.join("proxies"))
}

static PROXY_LOCK_V: Mutex<()> = Mutex::new(());
static PROXY_LOCK_A: Mutex<()> = Mutex::new(());

/// The editor only shows one video, so the latest editor request wins: each new one bumps the
/// generation, kills the running editor job and makes queued older ones bail out.
static EDITOR_GEN: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
static EDITOR_PID: Mutex<Option<u32>> = Mutex::new(None);

pub fn kill_pid(pid: u32) {
    let mut c = Command::new("taskkill");
    c.args(["/F", "/T", "/PID", &pid.to_string()]).stdout(Stdio::null()).stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        c.creation_flags(0x0800_0000);
    }
    let _ = c.status();
}

/// PIDs of long-running ffmpeg jobs, killed when the app exits so nothing is left orphaned.
static CHILDREN: Mutex<Vec<u32>> = Mutex::new(Vec::new());

pub fn track_child(pid: u32) {
    CHILDREN.lock().unwrap_or_else(|e| e.into_inner()).push(pid);
}

pub fn untrack_child(pid: u32) {
    CHILDREN.lock().unwrap_or_else(|e| e.into_inner()).retain(|p| *p != pid);
}

/// Stop every ffmpeg job we started (called on app exit).
pub fn kill_children() {
    let pids = std::mem::take(&mut *CHILDREN.lock().unwrap_or_else(|e| e.into_inner()));
    for pid in pids {
        let mut c = Command::new("taskkill");
        c.args(["/F", "/T", "/PID", &pid.to_string()]).stdout(Stdio::null()).stderr(Stdio::null());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            c.creation_flags(0x0800_0000);
        }
        let _ = c.status();
    }
}

/// Decode the first seconds and look for stream damage that browsers refuse to play
/// (ffmpeg tolerates it, Chromium aborts).
fn stream_is_broken(src: &str) -> bool {
    let Ok(out) = ffmpeg()
        .args(["-hide_banner", "-v", "warning", "-t", "10", "-i"])
        .arg(src)
        .args(["-map", "0:v:0", "-f", "null", "-"])
        .output()
    else {
        return false;
    };
    let err = String::from_utf8_lossy(&out.stderr).to_lowercase();
    ["non-intra slice", "error while decoding", "invalid data", "corrupt", "concealing", "decode_slice_header error"]
        .iter()
        .any(|k| err.contains(k))
}

#[derive(Serialize, Clone)]
struct ProxyProgress {
    src: String,
    audio: bool,
    pct: f64,
}

#[derive(Serialize)]
pub struct ProxyResult {
    path: String,
    /// "copy" (stream copied), "preview" (first minutes, small, for canvas) or "full" (re-encoded, editor)
    kind: &'static str,
}

const PREVIEW_SECS: f64 = 90.0;

/// Make a copy WebView2 can play.
/// - canvas (`audio` false): a stream copy when the video is intact, otherwise a short small preview.
/// - editor (`audio` true): copy + AAC audio when intact, otherwise a full re-encode.
/// `reencode` forces the damaged-stream path (a copy was made but still wouldn't play).
#[tauri::command]
pub async fn make_proxy(app: AppHandle, src: String, audio: bool, reencode: bool) -> Result<ProxyResult, String> {
    let dir = proxies_dir(&app)?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    tauri::async_runtime::spawn_blocking(move || {
        use std::hash::{Hash, Hasher};
        use std::io::BufRead;
        let gen = if audio {
            let g = EDITOR_GEN.fetch_add(1, Ordering::SeqCst) + 1;
            if let Some(pid) = EDITOR_PID.lock().unwrap_or_else(|e| e.into_inner()).take() {
                kill_pid(pid);
            }
            g
        } else {
            0
        };
        let superseded = || audio && EDITOR_GEN.load(Ordering::SeqCst) != gen;
        let lock = if audio { &PROXY_LOCK_A } else { &PROXY_LOCK_V };
        let _one_at_a_time = lock.lock().unwrap_or_else(|e| e.into_inner());
        if superseded() {
            return Err("superseded".into());
        }
        let meta = std::fs::metadata(&src).map_err(|e| e.to_string())?;
        let mut hasher = std::collections::hash_map::DefaultHasher::new();
        (&src, meta.len(), meta.modified().ok()).hash(&mut hasher);
        let base = format!("{:016x}", hasher.finish());

        // reuse anything already made for this tier
        let cands: &[(&str, &'static str)] =
            if audio { &[("avr", "full"), ("av", "copy")] } else { &[("p", "preview"), ("v", "copy")] };
        for (suf, kind) in cands {
            if reencode && *kind == "copy" {
                continue;
            }
            let p = dir.join(format!("{base}-{suf}.mp4"));
            if p.exists() {
                return Ok(ProxyResult { path: p.to_string_lossy().into_owned(), kind });
            }
        }

        let info = probe(Path::new(&src));
        let banner = ffmpeg().arg("-hide_banner").arg("-i").arg(&src).output().map(|o| String::from_utf8_lossy(&o.stderr).into_owned()).unwrap_or_default();
        let vcodec = banner
            .lines()
            .find_map(|l| l.split_once("Video: ").map(|(_, r)| r.split(|c: char| c == ' ' || c == ',').next().unwrap_or("").to_string()))
            .unwrap_or_default();
        let copyable = matches!(vcodec.as_str(), "h264" | "vp9" | "av1");
        let damaged = reencode || (copyable && stream_is_broken(&src));
        let kind: &'static str = if copyable && !damaged { "copy" } else if audio { "full" } else { "preview" };
        let suf = match (audio, kind) {
            (true, "copy") => "av",
            (true, _) => "avr",
            (false, "copy") => "v",
            _ => "p",
        };
        let out = dir.join(format!("{base}-{suf}.mp4"));
        if out.exists() {
            return Ok(ProxyResult { path: out.to_string_lossy().into_owned(), kind });
        }

        let part = out.with_extension("part.mp4");
        let mut cmd = ffmpeg();
        cmd.args(["-y", "-hide_banner", "-loglevel", "error", "-nostats", "-progress", "pipe:1"]);
        if kind == "preview" {
            cmd.args(["-t", &PREVIEW_SECS.to_string()]);
        }
        cmd.arg("-i").arg(&src).args(["-map", "0:v:0"]);
        match kind {
            "copy" => {
                cmd.args(["-c:v", "copy"]);
            }
            "preview" => {
                cmd.args(["-vf", "scale='min(480,iw)':-2", "-c:v", "libx264", "-preset", "ultrafast", "-crf", "26", "-pix_fmt", "yuv420p"]);
            }
            _ => {
                // leave cores free for canvas previews and the UI
                // the editor is waiting on this one: fastest preset, all cores
                cmd.args(["-vf", "scale='min(1280,iw)':-2", "-c:v", "libx264", "-preset", "ultrafast", "-crf", "22", "-pix_fmt", "yuv420p"]);
            }
        }
        if audio {
            cmd.args(["-map", "0:a:0?", "-c:a", "aac", "-b:a", "160k", "-ac", "2"]);
        } else {
            cmd.arg("-an");
        }
        cmd.args(["-movflags", "+faststart"]).arg(&part).stdout(Stdio::piped()).stderr(Stdio::piped());
        #[cfg(windows)]
        if !audio {
            // canvas copies run in the background: below-normal priority so the UI and editor stay snappy
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x0800_0000 | 0x0000_4000);
        }
        let mut child = cmd.spawn().map_err(|e| format!("could not start ffmpeg: {e}"))?;
        let pid = child.id();
        track_child(pid);
        if audio {
            *EDITOR_PID.lock().unwrap_or_else(|e| e.into_inner()) = Some(pid);
        }
        let total = if kind == "preview" { PREVIEW_SECS.min(info.duration.max(1.0)) } else { info.duration };
        if let Some(stdout) = child.stdout.take() {
            for line in std::io::BufReader::new(stdout).lines().map_while(Result::ok) {
                if let Some(us) = line.strip_prefix("out_time_us=").and_then(|v| v.trim().parse::<f64>().ok()) {
                    if total > 0.0 {
                        let pct = (us / 1e6 / total * 100.0).clamp(0.0, 100.0);
                        let _ = app.emit("proxy-progress", ProxyProgress { src: src.clone(), audio, pct });
                    }
                }
            }
        }
        let status = child.wait_with_output();
        untrack_child(pid);
        if audio {
            let mut cur = EDITOR_PID.lock().unwrap_or_else(|e| e.into_inner());
            if *cur == Some(pid) {
                *cur = None;
            }
        }
        let status = status.map_err(|e| e.to_string())?;
        if superseded() {
            let _ = std::fs::remove_file(&part);
            return Err("superseded".into());
        }
        if !status.status.success() || !part.exists() {
            let _ = std::fs::remove_file(&part);
            let err = String::from_utf8_lossy(&status.stderr);
            return Err(err.lines().last().unwrap_or("ffmpeg failed").to_string());
        }
        std::fs::rename(&part, &out).map_err(|e| e.to_string())?;
        Ok(ProxyResult { path: out.to_string_lossy().into_owned(), kind })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn proxies_info(app: AppHandle) -> Result<serde_json::Value, String> {
    let dir = proxies_dir(&app)?;
    let (mut bytes, mut count) = (0u64, 0u32);
    if let Ok(rd) = std::fs::read_dir(&dir) {
        for e in rd.flatten() {
            if let Ok(m) = e.metadata() {
                bytes += m.len();
                count += 1;
            }
        }
    }
    Ok(serde_json::json!({ "dir": dir.to_string_lossy(), "bytes": bytes, "count": count }))
}

#[tauri::command]
pub fn clear_proxies(app: AppHandle) -> Result<(), String> {
    let dir = proxies_dir(&app)?;
    let _v = PROXY_LOCK_V.lock().unwrap_or_else(|e| e.into_inner());
    let _a = PROXY_LOCK_A.lock().unwrap_or_else(|e| e.into_inner());
    if dir.exists() {
        std::fs::remove_dir_all(&dir).map_err(|e| e.to_string())?;
    }
    Ok(())
}

// ───────────────────────────── subtitles ─────────────────────────────

const SUB_EXT: &[&str] = &["srt", "vtt"];

/// Subtitle files next to a video: same stem, optionally with a language tag ("Lesson 1.en.srt").
fn subs_for(video: &Path) -> Vec<String> {
    let (Some(dir), Some(stem)) = (video.parent(), video.file_stem()) else { return Vec::new() };
    let stem = stem.to_string_lossy().to_lowercase();
    let Ok(rd) = std::fs::read_dir(dir) else { return Vec::new() };
    let mut out: Vec<String> = rd
        .flatten()
        .map(|e| e.path())
        .filter(|p| has_ext(p, SUB_EXT))
        .filter(|p| {
            let s = p.file_stem().map(|s| s.to_string_lossy().to_lowercase()).unwrap_or_default();
            s == stem || s.starts_with(&format!("{stem}."))
        })
        .map(|p| p.to_string_lossy().into_owned())
        .collect();
    // exact match first, then English, then the rest
    out.sort_by_key(|p| {
        let s = Path::new(p).file_stem().map(|s| s.to_string_lossy().to_lowercase()).unwrap_or_default();
        (s != stem, !(s.ends_with(".en") || s.ends_with(".eng") || s.contains("english")), p.clone())
    });
    out
}

/// Find sidecar subtitles for already-imported videos (older shelves).
#[tauri::command]
pub async fn find_subtitles(paths: Vec<String>) -> Vec<Vec<String>> {
    tauri::async_runtime::spawn_blocking(move || paths.iter().map(|p| subs_for(Path::new(p))).collect())
        .await
        .unwrap_or_default()
}

/// Read a subtitle file as text (UTF-8, or UTF-16 with BOM).
#[tauri::command]
pub async fn read_subtitle(path: String) -> Result<String, String> {
    if !has_ext(Path::new(&path), SUB_EXT) {
        return Err("not a subtitle file".into());
    }
    let bytes = std::fs::read(&path).map_err(|e| e.to_string())?;
    let utf16 = |le: bool| {
        let units: Vec<u16> = bytes[2..]
            .chunks_exact(2)
            .map(|c| if le { u16::from_le_bytes([c[0], c[1]]) } else { u16::from_be_bytes([c[0], c[1]]) })
            .collect();
        String::from_utf16_lossy(&units)
    };
    Ok(match bytes.as_slice() {
        [0xFF, 0xFE, ..] => utf16(true),
        [0xFE, 0xFF, ..] => utf16(false),
        [0xEF, 0xBB, 0xBF, rest @ ..] => String::from_utf8_lossy(rest).into_owned(),
        _ => String::from_utf8_lossy(&bytes).into_owned(),
    })
}

// ───────────────────────────── page region capture ─────────────────────────────

/// Ask WebView2 to render a region of the page itself (DevTools `Page.captureScreenshot`).
/// Unlike a screen grab this works when the window is covered, and can render above 1×.
#[cfg(windows)]
fn webview_capture(window: &tauri::WebviewWindow, params: String) -> Result<String, String> {
    use webview2_com::CallDevToolsProtocolMethodCompletedHandler;
    use windows::core::HSTRING;
    let (tx, rx) = std::sync::mpsc::channel::<Result<String, String>>();
    let fail = tx.clone();
    window
        .with_webview(move |wv| {
            let run = || -> windows::core::Result<()> {
                // SAFETY: COM calls on the WebView2 objects, made on the UI thread as required.
                unsafe {
                    let core = wv.controller().CoreWebView2()?;
                    let handler = CallDevToolsProtocolMethodCompletedHandler::create(Box::new(move |hr, json| {
                        let _ = tx.send(hr.map(|_| json).map_err(|e| e.to_string()));
                        Ok(())
                    }));
                    core.CallDevToolsProtocolMethod(&HSTRING::from("Page.captureScreenshot"), &HSTRING::from(params.as_str()), &handler)
                }
            };
            if let Err(e) = run() {
                let _ = fail.send(Err(e.to_string()));
            }
        })
        .map_err(|e| e.to_string())?;
    rx.recv_timeout(std::time::Duration::from_secs(20)).map_err(|_| "capture timed out".to_string())?
}

#[cfg(not(windows))]
fn webview_capture(_window: &tauri::WebviewWindow, _params: String) -> Result<String, String> {
    Err("page capture is only implemented on Windows".into())
}

/// Capture a rectangle of the app's page as a PNG in the shelf's assets folder.
/// Used for EPUB snips, whose live HTML can't be rasterised from inside the page.
/// x, y, w, h are CSS pixels; `scale` renders sharper than the screen (e.g. 2).
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn capture_region(
    app: AppHandle,
    window: tauri::WebviewWindow,
    project_id: String,
    x: f64,
    y: f64,
    w: f64,
    h: f64,
    scale: Option<f64>,
) -> Result<serde_json::Value, String> {
    use base64::Engine;
    let scale = scale.unwrap_or(2.0).clamp(1.0, 4.0).min(4000.0 / w.max(h).max(1.0)).max(1.0);
    let dir = crate::store::project_dir(&app, &project_id)?.join("assets");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let params = serde_json::json!({
        "format": "png",
        "clip": { "x": x, "y": y, "width": w, "height": h, "scale": scale },
        "captureBeyondViewport": false,
    })
    .to_string();
    tauri::async_runtime::spawn_blocking(move || {
        let json = webview_capture(&window, params)?;
        let v: serde_json::Value = serde_json::from_str(&json).map_err(|e| e.to_string())?;
        let b64 = v["data"].as_str().ok_or("no image data returned")?;
        let bytes = base64::engine::general_purpose::STANDARD.decode(b64).map_err(|e| e.to_string())?;
        let name = format!(
            "snip-{:x}.png",
            std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0)
        );
        let out = dir.join(name);
        std::fs::write(&out, &bytes).map_err(|e| e.to_string())?;
        Ok(serde_json::json!({
            "path": out.to_string_lossy(),
            "width": (w * scale).round() as u32,
            "height": (h * scale).round() as u32,
        }))
    })
    .await
    .map_err(|e| e.to_string())?
}

// ───────────────────────────── stills ─────────────────────────────

#[derive(Serialize)]
pub struct Still {
    pub path: String,
    pub width: u32,
    pub height: u32,
}

/// Grab one frame at `time` (optionally cropped) as a full-resolution PNG in the shelf's stills folder.
#[tauri::command]
pub async fn extract_still(
    app: AppHandle,
    project_id: String,
    src: String,
    time: f64,
    crop: Option<Crop>,
    src_w: u32,
    src_h: u32,
) -> Result<Still, String> {
    let dir = crate::store::render_root(&app, &project_id)?.join("stills");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    tauri::async_runtime::spawn_blocking(move || {
        use std::hash::{Hash, Hasher};
        let (mut w, mut h) = (src_w, src_h);
        let mut vf = None;
        if let (Some(c), true) = (crop, src_w > 0 && src_h > 0) {
            let cw = ((c.w * src_w as f64).round() as u32).clamp(2, src_w);
            let ch = ((c.h * src_h as f64).round() as u32).clamp(2, src_h);
            let cx = ((c.x * src_w as f64) as u32).min(src_w - cw);
            let cy = ((c.y * src_h as f64) as u32).min(src_h - ch);
            vf = Some(format!("crop={cw}:{ch}:{cx}:{cy}"));
            (w, h) = (cw, ch);
        }
        let mut hasher = std::collections::hash_map::DefaultHasher::new();
        (&src, format!("{time:.3}"), &vf).hash(&mut hasher);
        let out = dir.join(format!("{:016x}.png", hasher.finish()));
        if !out.exists() {
            let mut cmd = ffmpeg();
            cmd.args(["-y", "-hide_banner", "-loglevel", "error", "-ss", &format!("{:.3}", time.max(0.0))])
                .arg("-i")
                .arg(&src)
                .args(["-frames:v", "1"]);
            if let Some(f) = &vf {
                cmd.args(["-vf", f]);
            }
            let r = cmd.arg(&out).stderr(Stdio::piped()).output().map_err(|e| format!("could not start ffmpeg: {e}"))?;
            if !r.status.success() || !out.exists() {
                let err = String::from_utf8_lossy(&r.stderr);
                return Err(err.lines().last().unwrap_or("ffmpeg failed").to_string());
            }
        }
        Ok(Still { path: out.to_string_lossy().into_owned(), width: w, height: h })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_dir() -> Option<PathBuf> {
        std::env::var("TG_SAMPLE").ok().map(PathBuf::from).filter(|p| p.exists())
    }

    #[test]
    fn natural_order() {
        let mut v = vec!["10 Advanced", "2 Basics", "1 Intro"];
        v.sort_by_key(|s| natural_key(s));
        assert_eq!(v, ["1 Intro", "2 Basics", "10 Advanced"]);
    }

    #[test]
    fn scan_probe_and_render() {
        let Some(root) = sample_dir() else { return };
        let mut groups = Vec::new();
        walk(&root, &root, &mut groups);
        let names: Vec<_> = groups.iter().map(|g| g.0.clone()).collect();
        println!("chapters: {names:?}");
        assert_eq!(names[0], "01 Intro");
        assert!(names.iter().any(|n| n == "10 Advanced / Part A"));
        let first = &groups[0].1[0];
        let p = probe(first);
        println!("probe: {} {}x{} {}s", p.name, p.width, p.height, p.duration);
        assert_eq!((p.width, p.height), (1280, 720));
        assert!((p.duration - 20.0).abs() < 0.2);

        let out = std::env::temp_dir().join("tg_test_clip.mp4");
        let _ = std::fs::remove_file(&out);
        let job = ClipJob {
            strip_id: "s".into(), src: first.to_string_lossy().into(), start: 3.0, end: 7.5,
            crop: Some(Crop { x: 0.25, y: 0.1, w: 0.5, h: 0.6 }), src_w: 1280, src_h: 720, key: "k".into(),
        };
        render(&job, &out).expect("render");
        let c = probe(&out);
        println!("clip: {}x{} {}s", c.width, c.height, c.duration);
        assert_eq!((c.width, c.height), (640, 432));
        assert!((c.duration - 4.5).abs() < 0.2);
    }
}
