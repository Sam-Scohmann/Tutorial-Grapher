//! Saving canvas items to user-chosen files: full-quality clip renders, copies, and raw bytes (PNGs).

use crate::media::{ffmpeg, kill_pid, track_child, untrack_child, Crop};
use serde::Serialize;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Mutex;
use tauri::{AppHandle, Emitter};

/// Running exports by job id, so the UI can cancel them.
static RUNNING: Mutex<Option<HashMap<String, u32>>> = Mutex::new(None);

fn set_running(id: &str, pid: Option<u32>) {
    let mut g = RUNNING.lock().unwrap_or_else(|e| e.into_inner());
    let m = g.get_or_insert_with(HashMap::new);
    match pid {
        Some(p) => {
            m.insert(id.to_string(), p);
        }
        None => {
            m.remove(id);
        }
    }
}

#[derive(Serialize, Clone)]
struct ExportProgress {
    id: String,
    pct: f64,
}

fn even(v: f64) -> u32 {
    ((v.max(2.0) as u32) / 2) * 2
}

/// Temp name next to the destination, so a cancelled or failed export never leaves a half file under the real name.
fn part_path(dest: &Path) -> PathBuf {
    let name = dest.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    dest.with_file_name(format!(".{name}.part.mp4"))
}

/// Render `start..end` of `src` at full quality: optional crop, optional audio, optional subtitles burned in.
/// `srt` is SRT text already shifted so 0 s = `start`. Progress goes out as `export-progress` events.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn export_video(
    app: AppHandle,
    id: String,
    src: String,
    start: f64,
    end: f64,
    full: bool,
    crop: Option<Crop>,
    src_w: u32,
    src_h: u32,
    srt: Option<String>,
    audio: bool,
    dest: String,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        use std::io::BufRead;
        let dest = PathBuf::from(&dest);
        let part = part_path(&dest);
        let mut filters = Vec::new();
        if let (Some(c), true) = (crop, src_w > 0 && src_h > 0) {
            let (sw, sh) = (src_w as f64, src_h as f64);
            let cw = even(c.w * sw).min(src_w);
            let ch = even(c.h * sh).min(src_h);
            let cx = ((c.x * sw) as u32).min(src_w.saturating_sub(cw));
            let cy = ((c.y * sh) as u32).min(src_h.saturating_sub(ch));
            filters.push(format!("crop={cw}:{ch}:{cx}:{cy}"));
        }
        filters.push("scale=trunc(iw/2)*2:trunc(ih/2)*2".into());

        // subtitles: written to a private temp folder and referenced by a bare file name (ffmpeg's
        // filter syntax makes Windows paths with drive colons painful to escape)
        let tmp = std::env::temp_dir().join(format!("tg-export-{id}"));
        if let Some(s) = srt.as_deref().filter(|s| !s.trim().is_empty()) {
            std::fs::create_dir_all(&tmp).map_err(|e| e.to_string())?;
            std::fs::write(tmp.join("subs.srt"), s).map_err(|e| e.to_string())?;
            filters.push("subtitles=subs.srt".into());
        }

        let dur = (end - start).max(0.1);
        let mut cmd = ffmpeg();
        cmd.args(["-y", "-hide_banner", "-loglevel", "error", "-nostats", "-progress", "pipe:1"]);
        if !full {
            cmd.args(["-ss", &format!("{:.3}", start.max(0.0))]);
        }
        cmd.arg("-i").arg(&src);
        if !full {
            cmd.args(["-t", &format!("{dur:.3}")]);
        }
        cmd.args(["-map", "0:v:0", "-vf", &filters.join(",")])
            .args(["-c:v", "libx264", "-preset", "medium", "-crf", "18", "-pix_fmt", "yuv420p"]);
        if audio {
            cmd.args(["-map", "0:a:0?", "-c:a", "aac", "-b:a", "192k"]);
        } else {
            cmd.arg("-an");
        }
        cmd.args(["-movflags", "+faststart", "-f", "mp4"]).arg(&part).stdout(Stdio::piped()).stderr(Stdio::piped());
        if tmp.exists() {
            cmd.current_dir(&tmp);
        }
        let mut child = cmd.spawn().map_err(|e| format!("could not start ffmpeg: {e}"))?;
        let pid = child.id();
        track_child(pid);
        set_running(&id, Some(pid));
        if let Some(stdout) = child.stdout.take() {
            for line in std::io::BufReader::new(stdout).lines().map_while(Result::ok) {
                if let Some(us) = line.strip_prefix("out_time_us=").and_then(|v| v.trim().parse::<f64>().ok()) {
                    let pct = (us / 1e6 / dur * 100.0).clamp(0.0, 100.0);
                    let _ = app.emit("export-progress", ExportProgress { id: id.clone(), pct });
                }
            }
        }
        let out = child.wait_with_output();
        untrack_child(pid);
        let cancelled = RUNNING.lock().unwrap_or_else(|e| e.into_inner()).as_ref().map_or(true, |m| !m.contains_key(&id));
        set_running(&id, None);
        let _ = std::fs::remove_dir_all(&tmp);
        let out = out.map_err(|e| e.to_string())?;
        if cancelled || !out.status.success() || !part.exists() {
            let _ = std::fs::remove_file(&part);
            if cancelled {
                return Err("cancelled".into());
            }
            let err = String::from_utf8_lossy(&out.stderr);
            return Err(err.lines().last().unwrap_or("ffmpeg failed").to_string());
        }
        let _ = std::fs::remove_file(&dest);
        std::fs::rename(&part, &dest).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Stop a running `export_video`.
#[tauri::command]
pub fn cancel_export(id: String) {
    let pid = RUNNING.lock().unwrap_or_else(|e| e.into_inner()).as_mut().and_then(|m| m.remove(&id));
    if let Some(pid) = pid {
        kill_pid(pid);
    }
}

#[tauri::command]
pub async fn copy_file(src: String, dest: String) -> Result<(), String> {
    if Path::new(&src) == Path::new(&dest) {
        return Ok(());
    }
    tauri::async_runtime::spawn_blocking(move || std::fs::copy(&src, &dest).map(|_| ()).map_err(|e| e.to_string()))
        .await
        .map_err(|e| e.to_string())?
}

fn percent_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() {
            if let Ok(v) = u8::from_str_radix(&s[i + 1..i + 3], 16) {
                out.push(v);
                i += 3;
                continue;
            }
        }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Write raw bytes to a user-chosen path. Body: the bytes. Header `x-path`: the URI-encoded destination.
#[tauri::command]
pub fn write_file(request: tauri::ipc::Request<'_>) -> Result<(), String> {
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else { return Err("expected raw bytes".into()) };
    let path = request.headers().get("x-path").and_then(|v| v.to_str().ok()).map(percent_decode).unwrap_or_default();
    if path.is_empty() {
        return Err("no destination".into());
    }
    std::fs::write(&path, bytes).map_err(|e| e.to_string())
}

/// Draw a transparent PNG (the request body, already at the image's size) over an image file and save the result.
/// Headers `x-base` / `x-dest`: URI-encoded source image and destination.
#[tauri::command]
pub async fn compose_image(request: tauri::ipc::Request<'_>) -> Result<(), String> {
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else { return Err("expected raw bytes".into()) };
    let header = |k: &str| request.headers().get(k).and_then(|v| v.to_str().ok()).map(percent_decode).unwrap_or_default();
    let (base, dest) = (header("x-base"), header("x-dest"));
    if base.is_empty() || dest.is_empty() {
        return Err("missing paths".into());
    }
    let bytes = bytes.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let ov = std::env::temp_dir().join(format!("tg-overlay-{}.png", std::process::id()));
        std::fs::write(&ov, &bytes).map_err(|e| e.to_string())?;
        let jpg = matches!(Path::new(&dest).extension().and_then(|e| e.to_str()).map(|e| e.to_ascii_lowercase()).as_deref(), Some("jpg" | "jpeg"));
        let mut cmd = ffmpeg();
        cmd.args(["-y", "-hide_banner", "-loglevel", "error", "-i"])
            .arg(&base)
            .arg("-i")
            .arg(&ov)
            // overlay sized to the base in case of rounding; keep the base's alpha for PNG
            .args(["-filter_complex", "[1][0]scale2ref[o][b];[b][o]overlay=format=auto", "-frames:v", "1"]);
        if jpg {
            cmd.args(["-q:v", "2", "-pix_fmt", "yuvj444p"]);
        }
        let out = cmd.arg(&dest).stderr(Stdio::piped()).output().map_err(|e| format!("could not start ffmpeg: {e}"));
        let _ = std::fs::remove_file(&ov);
        let out = out?;
        if !out.status.success() {
            let err = String::from_utf8_lossy(&out.stderr);
            return Err(err.lines().last().unwrap_or("ffmpeg failed").to_string());
        }
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// First free name in `dir`: `name` itself (unless `always`), then `stem 001.ext`, `stem 002.ext` …
#[tauri::command]
pub fn free_path(dir: String, name: String, always: bool) -> String {
    let dir = PathBuf::from(dir);
    let p = Path::new(&name);
    let stem = p.file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_else(|| name.clone());
    let ext = p.extension().map(|e| format!(".{}", e.to_string_lossy())).unwrap_or_default();
    if !always && !dir.join(&name).exists() {
        return dir.join(&name).to_string_lossy().into_owned();
    }
    let mut n = if always { 1 } else { 2 };
    loop {
        let cand = dir.join(format!("{stem} {n:03}{ext}"));
        if !cand.exists() {
            return cand.to_string_lossy().into_owned();
        }
        n += 1;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decodes_percent_paths() {
        assert_eq!(percent_decode("E%3A%5Cclips%5Cna%C3%AFve%20one.png"), "E:\\clips\\naïve one.png");
        assert_eq!(percent_decode("100%"), "100%");
    }

    #[test]
    fn numbers_names() {
        let d = std::env::temp_dir().join(format!("tg-free-{}", std::process::id()));
        std::fs::create_dir_all(&d).unwrap();
        let dir = d.to_string_lossy().into_owned();
        assert!(free_path(dir.clone(), "a.png".into(), true).ends_with("a 001.png"));
        assert!(free_path(dir.clone(), "a.png".into(), false).ends_with("a.png"));
        std::fs::write(d.join("a.png"), b"").unwrap();
        std::fs::write(d.join("a 001.png"), b"").unwrap();
        assert!(free_path(dir.clone(), "a.png".into(), true).ends_with("a 002.png"));
        assert!(free_path(dir.clone(), "a.png".into(), false).ends_with("a 002.png"));
        let _ = std::fs::remove_dir_all(&d);
    }
}
