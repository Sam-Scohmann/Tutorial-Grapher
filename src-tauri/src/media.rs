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

fn ffmpeg() -> Command {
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
}

/// (chapter name, videos, images)
type Group = (String, Vec<PathBuf>, Vec<PathBuf>);

/// Images come along only from folders that also hold videos (or the dropped folder itself),
/// so texture/asset packs don't flood the canvas.
fn walk(dir: &Path, root: &Path, groups: &mut Vec<Group>) {
    let Ok(rd) = std::fs::read_dir(dir) else { return };
    let mut files = Vec::new();
    let mut images = Vec::new();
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
        }
    }
    let by_name = |p: &PathBuf| natural_key(&p.file_name().unwrap_or_default().to_string_lossy());
    files.sort_by_key(by_name);
    images.sort_by_key(by_name);
    dirs.sort_by_key(by_name);
    if files.is_empty() && dir != root {
        images.clear();
    }
    if !files.is_empty() || !images.is_empty() {
        let rel = dir.strip_prefix(root).unwrap_or(dir);
        let name = if rel.as_os_str().is_empty() {
            root.file_name().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default()
        } else {
            rel.components().map(|c| c.as_os_str().to_string_lossy().into_owned()).collect::<Vec<_>>().join(" / ")
        };
        groups.push((name, files, images));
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
        let (mut loose, mut loose_img) = (Vec::new(), Vec::new());
        for p in paths.iter().map(PathBuf::from) {
            if p.is_dir() {
                walk(&p, &p, &mut groups);
            } else if is_video(&p) {
                loose.push(p);
            } else if is_image(&p) {
                loose_img.push(p);
            }
        }
        if !loose.is_empty() || !loose_img.is_empty() {
            groups.insert(0, (String::new(), loose, loose_img));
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
            .map(|(name, files, images)| ScannedChapter {
                name,
                videos: it.by_ref().take(files.len()).collect(),
                images: it.by_ref().take(images.len()).collect(),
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
