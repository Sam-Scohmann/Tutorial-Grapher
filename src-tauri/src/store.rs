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
        let previews: Vec<Value> = if docs_kind {
            p["docs"].as_object().map(|o| o.values().filter(|d| d["cover"].is_string()).take(3).map(|d| d["cover"].clone()).collect()).unwrap_or_default()
        } else {
            p["sources"].as_object().map(|o| o.values().take(4).map(|s| s["proxy"].as_str().map(Value::from).unwrap_or_else(|| s["path"].clone())).collect()).unwrap_or_default()
        };
        out.push(json!({
            "id": p["id"], "name": p["name"], "created": p["created"], "modified": modified,
            "sources": count("sources"), "strips": count("strips"),
            "nodes": p["graph"]["nodes"].as_array().map(|a| a.len()).unwrap_or(0),
            "previews": previews,
            "kind": if docs_kind { "docs" } else { "video" },
            "docs": count("docs"),
        }));
    }
    out.sort_by(|a, b| b["modified"].as_u64().cmp(&a["modified"].as_u64()));
    Ok(out)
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
