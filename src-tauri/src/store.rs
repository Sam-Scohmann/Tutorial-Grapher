//! Project ("bookshelf") persistence. The frontend owns the schema; we store opaque JSON.

use serde_json::{json, Value};
use std::fs;
use std::path::PathBuf;
use std::time::UNIX_EPOCH;
use tauri::{AppHandle, Manager};

pub fn data_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir)
}

/// Root of the user's library (shelves, layout, proxies). Defaults to the app-data folder;
/// can be moved via Settings so it survives reinstalls or lives on a synced drive.
pub fn library_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = match load_settings(app).library_dir {
        Some(d) if !d.trim().is_empty() => PathBuf::from(d),
        _ => data_dir(app)?,
    };
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir)
}

pub fn project_dir(app: &AppHandle, id: &str) -> Result<PathBuf, String> {
    if id.is_empty() || !id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') {
        return Err(format!("invalid project id: {id}"));
    }
    Ok(library_dir(app)?.join("projects").join(id))
}

#[tauri::command]
pub fn list_projects(app: AppHandle) -> Result<Vec<Value>, String> {
    let dir = library_dir(&app)?.join("projects");
    let mut out = Vec::new();
    let Ok(entries) = fs::read_dir(&dir) else { return Ok(out) };
    for entry in entries.flatten() {
        let file = entry.path().join("project.json");
        let Ok(text) = fs::read_to_string(&file) else { continue };
        let Ok(p) = serde_json::from_str::<Value>(&text) else { continue };
        let modified = fs::metadata(&file)
            .and_then(|m| m.modified())
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        let count = |k: &str| match &p[k] {
            Value::Array(a) => a.len(),
            Value::Object(o) => o.len(),
            _ => 0,
        };
        let docs_kind = p["kind"].as_str() == Some("docs");
        let (thumbs, thumbs_stale) = if docs_kind { (Vec::new(), false) } else { cached_thumbs(&entry.path(), &p) };
        let previews: Vec<Value> = if docs_kind {
            p["docs"].as_object().map(|o| o.values().filter(|d| d["cover"].is_string()).take(3).map(|d| d["cover"].clone()).collect()).unwrap_or_default()
        } else {
            thumbs.into_iter().map(Value::from).collect()
        };
        out.push(json!({
            "id": p["id"], "name": p["name"], "created": p["created"], "modified": modified,
            "sources": count("sources"), "strips": count("strips"),
            "nodes": p["graph"]["nodes"].as_array().map(|a| a.len()).unwrap_or(0),
            "previews": previews,
            "kind": if docs_kind { "docs" } else { "video" },
            "docs": count("docs"),
            "thumbsStale": thumbs_stale,
            "theme": p["theme"],
        }));
    }
    out.sort_by(|a, b| b["modified"].as_u64().cmp(&a["modified"].as_u64()));
    Ok(out)
}

// ───────────────────────────── shelf thumbnails ─────────────────────────────
//
// Video shelf cards show stills of up to four videos. They're small JPGs made once with ffmpeg and kept in
// the shelf's `thumbs` folder with a manifest; a card keeps showing the last set until a new one is ready.

/// The videos a shelf card shows: (path, frame time, cache key). The key changes when the file does.
fn thumb_plan(p: &Value) -> Vec<(String, f64, String)> {
    use std::hash::{Hash, Hasher};
    let Some(sources) = p["sources"].as_object() else { return Vec::new() };
    sources
        .values()
        .take(4)
        .filter_map(|s| {
            let path = s["path"].as_str()?.to_string();
            let meta = fs::metadata(&path).ok()?;
            let mtime = meta.modified().ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map(|d| d.as_secs()).unwrap_or(0);
            let dur = s["duration"].as_f64().unwrap_or(0.0);
            let t = if dur > 12.0 { 6.0 } else { dur * 0.3 };
            let mut h = std::collections::hash_map::DefaultHasher::new();
            (&path, meta.len(), mtime, format!("{t:.2}")).hash(&mut h);
            Some((path, t, format!("{:016x}", h.finish())))
        })
        .collect()
}

fn plan_key(plan: &[(String, f64, String)]) -> String {
    plan.iter().map(|x| x.2.as_str()).collect::<Vec<_>>().join("-")
}

/// Last thumbnails made for a shelf (absolute paths) and whether its videos have changed since.
fn cached_thumbs(project: &std::path::Path, p: &Value) -> (Vec<String>, bool) {
    let dir = project.join("thumbs");
    let manifest: Value = fs::read_to_string(dir.join("thumbs.json")).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or(Value::Null);
    let files: Vec<String> = manifest["files"]
        .as_array()
        .map(|a| a.iter().filter_map(|f| f.as_str()).map(|f| dir.join(f)).filter(|f| f.exists()).map(|f| f.to_string_lossy().into_owned()).collect())
        .unwrap_or_default();
    let plan = thumb_plan(p);
    let stale = manifest["key"].as_str() != Some(plan_key(&plan).as_str()) && !plan.is_empty();
    (files, stale)
}

/// (Re)make a shelf's card thumbnails; returns their paths. Unchanged videos reuse their existing still.
#[tauri::command]
pub async fn make_shelf_thumbs(app: AppHandle, id: String) -> Result<Vec<String>, String> {
    let project = project_dir(&app, &id)?;
    tauri::async_runtime::spawn_blocking(move || {
        let p: Value = serde_json::from_str(&fs::read_to_string(project.join("project.json")).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
        let dir = project.join("thumbs");
        fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        let plan = thumb_plan(&p);
        let mut files = Vec::new();
        for (path, t, key) in &plan {
            let name = format!("{key}.jpg");
            let out = dir.join(&name);
            // damaged starts are common: fall back to the first frame
            for at in [*t, 0.0] {
                if out.exists() {
                    break;
                }
                let _ = crate::media::ffmpeg()
                    .args(["-y", "-hide_banner", "-loglevel", "error", "-ss", &format!("{at:.2}")])
                    .arg("-i")
                    .arg(path)
                    .args(["-frames:v", "1", "-vf", "scale=480:-2", "-q:v", "4"])
                    .arg(&out)
                    .output();
            }
            if out.exists() {
                files.push(name);
            }
        }
        fs::write(dir.join("thumbs.json"), json!({ "key": plan_key(&plan), "files": files }).to_string()).map_err(|e| e.to_string())?;
        // drop stills no longer shown
        if let Ok(entries) = fs::read_dir(&dir) {
            for e in entries.flatten() {
                let n = e.file_name().to_string_lossy().into_owned();
                if n.ends_with(".jpg") && !files.contains(&n) {
                    let _ = fs::remove_file(e.path());
                }
            }
        }
        Ok(files.iter().map(|f| dir.join(f).to_string_lossy().into_owned()).collect())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn load_project(app: AppHandle, id: String) -> Result<Value, String> {
    let file = project_dir(&app, &id)?.join("project.json");
    let text = fs::read_to_string(&file).map_err(|e| e.to_string())?;
    serde_json::from_str(&text).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn save_project(app: AppHandle, id: String, data: Value) -> Result<(), String> {
    let dir = project_dir(&app, &id)?;
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let tmp = dir.join("project.json.tmp");
    let text = serde_json::to_string(&data).map_err(|e| e.to_string())?;
    fs::write(&tmp, text).map_err(|e| e.to_string())?;
    fs::rename(&tmp, dir.join("project.json")).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn delete_project(app: AppHandle, id: String) -> Result<(), String> {
    // renders kept in a custom location go too
    if let Ok(r) = render_root(&app, &id) {
        if r.exists() && r != project_dir(&app, &id)? {
            let _ = fs::remove_dir_all(r);
        }
    }
    let dir = project_dir(&app, &id)?;
    if dir.exists() {
        fs::remove_dir_all(dir).map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// Save raw image bytes (e.g. a pasted screenshot) into the shelf's assets folder.
/// Body: the file bytes. Headers: `x-project` (shelf id), `x-ext` (file extension).
#[tauri::command]
pub fn save_asset(app: AppHandle, request: tauri::ipc::Request<'_>) -> Result<String, String> {
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else { return Err("expected raw bytes".into()) };
    let header = |k: &str| request.headers().get(k).and_then(|v| v.to_str().ok()).unwrap_or("").to_string();
    let id = header("x-project");
    let ext = header("x-ext").to_ascii_lowercase();
    if !["png", "jpg", "jpeg", "webp", "gif", "bmp"].contains(&ext.as_str()) {
        return Err(format!("unsupported image type: {ext}"));
    }
    let dir = project_dir(&app, &id)?.join("assets");
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    // content hash → identical pastes share one file
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for b in bytes.iter() {
        h ^= *b as u64;
        h = h.wrapping_mul(0x100_0000_01b3);
    }
    let path = dir.join(format!("{h:016x}.{ext}"));
    if !path.exists() {
        fs::write(&path, bytes).map_err(|e| e.to_string())?;
    }
    Ok(path.to_string_lossy().into_owned())
}

// ───────────────────────────── settings ─────────────────────────────

#[derive(serde::Serialize, serde::Deserialize, Default, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Settings {
    /// Folder for rendered clips and stills; None = inside each shelf's app-data folder.
    #[serde(default)]
    pub render_dir: Option<String>,
    /// Folder holding the whole library; None = app-data folder.
    #[serde(default)]
    pub library_dir: Option<String>,
}

pub fn save_settings(app: &AppHandle, s: &Settings) -> Result<(), String> {
    fs::write(settings_file(app)?, serde_json::to_string_pretty(s).map_err(|e| e.to_string())?).map_err(|e| e.to_string())
}

fn settings_file(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(data_dir(app)?.join("settings.json"))
}

pub fn load_settings(app: &AppHandle) -> Settings {
    settings_file(app)
        .ok()
        .and_then(|f| fs::read_to_string(f).ok())
        .and_then(|t| serde_json::from_str(&t).ok())
        .unwrap_or_default()
}

/// Where a shelf's renders (clips, stills) go.
pub fn render_root(app: &AppHandle, id: &str) -> Result<PathBuf, String> {
    let default = project_dir(app, id)?;
    Ok(match load_settings(app).render_dir {
        Some(d) if !d.trim().is_empty() => PathBuf::from(d).join(id),
        _ => default,
    })
}

#[tauri::command]
pub fn get_settings(app: AppHandle) -> Result<Value, String> {
    let s = load_settings(&app);
    let default_dir = library_dir(&app)?.join("projects");
    Ok(json!({
        "renderDir": s.render_dir, "defaultRenderDir": default_dir.to_string_lossy(),
        "libraryDir": s.library_dir, "defaultLibraryDir": data_dir(&app)?.to_string_lossy(),
    }))
}

#[tauri::command]
pub fn set_settings(app: AppHandle, render_dir: Option<String>) -> Result<(), String> {
    let render_dir = render_dir.filter(|d| !d.trim().is_empty());
    if let Some(d) = &render_dir {
        let p = PathBuf::from(d);
        fs::create_dir_all(&p).map_err(|e| format!("cannot use {d}: {e}"))?;
        let probe = p.join(".tg-write-test");
        fs::write(&probe, b"ok").map_err(|e| format!("folder is not writable: {e}"))?;
        let _ = fs::remove_file(probe);
    }
    let mut s = load_settings(&app);
    s.render_dir = render_dir;
    save_settings(&app, &s)
}
