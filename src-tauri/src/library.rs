//! Library-level features: shelf groups/order, moving the library, shelf export/import,
//! and the cross-shelf document index used by the reader.

use crate::store::{library_dir, load_settings, project_dir, render_root, save_settings};
use serde_json::{json, Value};
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use tauri::AppHandle;

// ───────────────────────────── groups / order ─────────────────────────────

fn layout_file(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(library_dir(app)?.join("library.json"))
}

/// `{ groups: [{id,name,color,collapsed,shelves:[id]}], ungrouped: [id] }` — the frontend owns the shape.
#[tauri::command]
pub fn get_layout(app: AppHandle) -> Result<Value, String> {
    let f = layout_file(&app)?;
    Ok(fs::read_to_string(f).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_else(|| json!({ "groups": [], "ungrouped": [] })))
}

#[tauri::command]
pub fn set_layout(app: AppHandle, layout: Value) -> Result<(), String> {
    let f = layout_file(&app)?;
    let tmp = f.with_extension("json.tmp");
    fs::write(&tmp, serde_json::to_string_pretty(&layout).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
    fs::rename(tmp, f).map_err(|e| e.to_string())
}

// ───────────────────────────── path remapping ─────────────────────────────

fn norm(p: &str) -> String {
    p.replace('/', "\\").trim_end_matches('\\').to_lowercase()
}

/// Rewrite every string in `v` that starts with `from` (case/separator-insensitive) to start with `to`.
fn remap(v: &mut Value, from: &str, to: &str) {
    let nf = norm(from);
    match v {
        Value::String(s) => {
            let ns = norm(s);
            if ns == nf || ns.starts_with(&format!("{nf}\\")) {
                let rest = &s[from.trim_end_matches(['\\', '/']).len()..];
                *s = format!("{}{}", to.trim_end_matches(['\\', '/']), rest);
            }
        }
        Value::Array(a) => a.iter_mut().for_each(|x| remap(x, from, to)),
        Value::Object(o) => o.values_mut().for_each(|x| remap(x, from, to)),
        _ => {}
    }
}

fn copy_dir(src: &Path, dst: &Path) -> std::io::Result<()> {
    fs::create_dir_all(dst)?;
    for e in fs::read_dir(src)? {
        let e = e?;
        let to = dst.join(e.file_name());
        if e.file_type()?.is_dir() {
            copy_dir(&e.path(), &to)?;
        } else {
            fs::copy(e.path(), to)?;
        }
    }
    Ok(())
}

fn move_dir(src: &Path, dst: &Path) -> std::io::Result<()> {
    if fs::rename(src, dst).is_ok() {
        return Ok(());
    }
    copy_dir(src, dst)?; // different drive
    fs::remove_dir_all(src)
}

// ───────────────────────────── library location ─────────────────────────────

/// Point the library somewhere else (None = back to app data). With `move_existing`, shelves,
/// layout and proxies move along and the paths stored inside each shelf are rewritten.
#[tauri::command]
pub async fn set_library_dir(app: AppHandle, dir: Option<String>, move_existing: bool) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let old = library_dir(&app)?;
        let mut s = load_settings(&app);
        s.library_dir = dir.filter(|d| !d.trim().is_empty());
        let new = match &s.library_dir {
            Some(d) => PathBuf::from(d),
            None => crate::store::data_dir(&app)?,
        };
        if norm(&old.to_string_lossy()) == norm(&new.to_string_lossy()) {
            return Ok(());
        }
        fs::create_dir_all(&new).map_err(|e| format!("cannot use {}: {e}", new.display()))?;
        let probe = new.join(".tg-write-test");
        fs::write(&probe, b"ok").map_err(|e| format!("folder is not writable: {e}"))?;
        let _ = fs::remove_file(probe);

        if move_existing {
            let (op, np) = (old.join("projects"), new.join("projects"));
            if np.exists() && fs::read_dir(&np).map(|mut r| r.next().is_some()).unwrap_or(false) {
                return Err("That folder already contains a Tutorial Grapher library. Pick an empty folder, or switch without moving.".into());
            }
            if op.exists() {
                move_dir(&op, &np).map_err(|e| format!("moving shelves failed: {e}"))?;
                // rewrite stored paths (clips, stills, pasted images) that lived inside the old library
                for e in fs::read_dir(&np).map_err(|e| e.to_string())?.flatten() {
                    let f = e.path().join("project.json");
                    let Ok(text) = fs::read_to_string(&f) else { continue };
                    let Ok(mut v) = serde_json::from_str::<Value>(&text) else { continue };
                    remap(&mut v, &old.to_string_lossy(), &new.to_string_lossy());
                    let _ = fs::write(&f, serde_json::to_string(&v).unwrap_or(text));
                }
            }
            for name in ["library.json", "proxies"] {
                let (a, b) = (old.join(name), new.join(name));
                if a.exists() && !b.exists() {
                    let _ = if a.is_dir() { move_dir(&a, &b) } else { fs::rename(&a, &b).or_else(|_| fs::copy(&a, &b).map(|_| ())) };
                }
            }
        }
        save_settings(&app, &s)
    })
    .await
    .map_err(|e| e.to_string())?
}

// ───────────────────────────── export / import ─────────────────────────────

const SHELF_TOKEN: &str = "tg-shelf:";
const RENDER_TOKEN: &str = "tg-renders:";

fn add_dir_to_zip<W: Write + std::io::Seek>(zip: &mut zip::ZipWriter<W>, dir: &Path, prefix: &str, skip: &[&str]) -> Result<(), String> {
    let opts = zip::write::SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored);
    let mut stack = vec![dir.to_path_buf()];
    while let Some(d) = stack.pop() {
        let Ok(rd) = fs::read_dir(&d) else { continue };
        for e in rd.flatten() {
            let p = e.path();
            let rel = p.strip_prefix(dir).unwrap_or(&p).to_string_lossy().replace('\\', "/");
            if skip.contains(&rel.as_str()) {
                continue;
            }
            if p.is_dir() {
                stack.push(p);
            } else {
                zip.start_file(format!("{prefix}/{rel}"), opts).map_err(|e| e.to_string())?;
                let mut f = fs::File::open(&p).map_err(|e| e.to_string())?;
                std::io::copy(&mut f, zip).map_err(|e| e.to_string())?;
            }
        }
    }
    Ok(())
}

/// Write a shelf (data + its rendered clips/stills/pasted images) to a single `.tgshelf` file.
/// Original videos and documents are referenced by path, not copied.
#[tauri::command]
pub async fn export_shelf(app: AppHandle, id: String, dest: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let pdir = project_dir(&app, &id)?;
        let rdir = render_root(&app, &id)?;
        let text = fs::read_to_string(pdir.join("project.json")).map_err(|e| e.to_string())?;
        let mut v: Value = serde_json::from_str(&text).map_err(|e| e.to_string())?;
        remap(&mut v, &pdir.to_string_lossy(), SHELF_TOKEN);
        if rdir != pdir {
            remap(&mut v, &rdir.to_string_lossy(), RENDER_TOKEN);
        }
        let file = fs::File::create(&dest).map_err(|e| e.to_string())?;
        let mut zip = zip::ZipWriter::new(std::io::BufWriter::new(file));
        let opts = zip::write::SimpleFileOptions::default();
        zip.start_file("project.json", opts).map_err(|e| e.to_string())?;
        zip.write_all(serde_json::to_string(&v).map_err(|e| e.to_string())?.as_bytes()).map_err(|e| e.to_string())?;
        zip.start_file("tgshelf.json", opts).map_err(|e| e.to_string())?;
        zip.write_all(br#"{"format":"tgshelf","version":1}"#).map_err(|e| e.to_string())?;
        add_dir_to_zip(&mut zip, &pdir, "shelf", &["project.json", "project.json.tmp"])?;
        if rdir != pdir && rdir.exists() {
            add_dir_to_zip(&mut zip, &rdir, "renders", &[])?;
        }
        zip.finish().map_err(|e| e.to_string())?;
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Import a `.tgshelf`; returns the new shelf id (a fresh id if it already exists here).
#[tauri::command]
pub async fn import_shelf(app: AppHandle, src: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let file = fs::File::open(&src).map_err(|e| e.to_string())?;
        let mut zip = zip::ZipArchive::new(std::io::BufReader::new(file)).map_err(|e| format!("not a shelf file: {e}"))?;
        let mut text = String::new();
        zip.by_name("project.json").map_err(|_| "not a shelf file (no project.json)".to_string())?.read_to_string(&mut text).map_err(|e| e.to_string())?;
        let mut v: Value = serde_json::from_str(&text).map_err(|e| e.to_string())?;
        let mut id = v["id"].as_str().unwrap_or("").to_string();
        if id.is_empty() || project_dir(&app, &id).map(|d| d.exists()).unwrap_or(true) {
            id = format!("i{:x}", std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0) % 0xffff_ffff_ffff);
            v["name"] = json!(format!("{} (imported)", v["name"].as_str().unwrap_or("Shelf")));
        }
        v["id"] = json!(id);
        let pdir = project_dir(&app, &id)?;
        let rdir = render_root(&app, &id)?;
        fs::create_dir_all(&pdir).map_err(|e| e.to_string())?;
        for i in 0..zip.len() {
            let mut entry = zip.by_index(i).map_err(|e| e.to_string())?;
            let Some(name) = entry.enclosed_name() else { continue }; // rejects ../ paths
            let name = name.to_string_lossy().replace('\\', "/");
            let target = if let Some(rest) = name.strip_prefix("shelf/") {
                pdir.join(rest)
            } else if let Some(rest) = name.strip_prefix("renders/") {
                rdir.join(rest)
            } else {
                continue;
            };
            if let Some(parent) = target.parent() {
                fs::create_dir_all(parent).map_err(|e| e.to_string())?;
            }
            let mut out = fs::File::create(&target).map_err(|e| e.to_string())?;
            std::io::copy(&mut entry, &mut out).map_err(|e| e.to_string())?;
        }
        remap(&mut v, SHELF_TOKEN, &pdir.to_string_lossy());
        remap(&mut v, RENDER_TOKEN, &rdir.to_string_lossy());
        fs::write(pdir.join("project.json"), serde_json::to_string(&v).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
        Ok(id)
    })
    .await
    .map_err(|e| e.to_string())?
}

// ───────────────────────────── documents across shelves ─────────────────────────────

/// Every document registered in any shelf, for the reader's Open menu.
#[tauri::command]
pub fn list_all_docs(app: AppHandle) -> Result<Vec<Value>, String> {
    let dir = library_dir(&app)?.join("projects");
    let mut out = Vec::new();
    let Ok(rd) = fs::read_dir(dir) else { return Ok(out) };
    for e in rd.flatten() {
        let Ok(text) = fs::read_to_string(e.path().join("project.json")) else { continue };
        let Ok(p) = serde_json::from_str::<Value>(&text) else { continue };
        let Some(docs) = p["docs"].as_object() else { continue };
        if docs.is_empty() {
            continue;
        }
        out.push(json!({ "shelfId": p["id"], "shelfName": p["name"], "kind": p["kind"], "docs": docs.values().collect::<Vec<_>>() }));
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn remap_rewrites_prefixes_only() {
        let mut v = json!({
            "a": "C:\\Lib\\projects\\x\\clips\\1.mp4",
            "b": ["c:/lib/projects/x/stills/2.png", "D:\\Videos\\lesson.mp4"],
            "c": "C:\\Library2\\keep.mp4"
        });
        remap(&mut v, "C:\\Lib", "E:\\New");
        assert_eq!(v["a"], "E:\\New\\projects\\x\\clips\\1.mp4");
        assert_eq!(v["b"][0], "E:\\New/projects/x/stills/2.png");
        assert_eq!(v["b"][1], "D:\\Videos\\lesson.mp4");
        assert_eq!(v["c"], "C:\\Library2\\keep.mp4");
        remap(&mut v, "E:\\New\\projects\\x", SHELF_TOKEN);
        assert_eq!(v["a"], "tg-shelf:\\clips\\1.mp4");
        remap(&mut v, SHELF_TOKEN, "F:\\Imp");
        assert_eq!(v["a"], "F:\\Imp\\clips\\1.mp4");
    }
}
