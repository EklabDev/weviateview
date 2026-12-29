use std::{fs, io, io::Write, path::Path};

use serde_json::Value;
use tauri::{AppHandle, Manager};

const FILE_NAME: &str = "settings.json";

fn read(file: &str, dir: &Path) -> Result<Value, String> {
    match fs::read(dir.join(file)) {
        Ok(bytes) => serde_json::from_slice(&bytes).map_err(|e| format!("{file} is damaged: {e}")),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(Value::Null),
        Err(e) => Err(e.to_string()),
    }
}

/// Writes a temporary file and renames it, so a crash cannot leave half a file behind.
fn write(dir: &Path, settings: &Value) -> io::Result<()> {
    fs::create_dir_all(dir)?;
    let temporary = dir.join(format!("{FILE_NAME}.tmp"));
    let mut options = fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        // The file holds API keys and passwords, so only its owner may read it.
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(&temporary)?;
    file.write_all(&serde_json::to_vec_pretty(settings)?)?;
    file.sync_all()?;
    fs::rename(temporary, dir.join(FILE_NAME))
}

#[tauri::command]
pub fn get_settings(app: AppHandle) -> Result<Value, String> {
    let path = app.path();
    let settings = read(FILE_NAME, &path.app_config_dir().map_err(|e| e.to_string())?)?;
    if !settings.is_null() {
        return Ok(settings);
    }
    // First start: offer the connection saved by the Electron version of this app, if any.
    let previous = path.config_dir().map_err(|e| e.to_string())?.join("weviateview");
    Ok(read("config.json", &previous).unwrap_or(Value::Null))
}

#[tauri::command]
pub fn save_settings(app: AppHandle, settings: Value) -> Result<(), String> {
    let dir = app.path().app_config_dir().map_err(|e| e.to_string())?;
    write(&dir, &settings).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn round_trips_and_overwrites() {
        let dir = tempfile::tempdir().unwrap();
        let nested = dir.path().join("config");
        assert_eq!(read(FILE_NAME, &nested).unwrap(), Value::Null);
        write(&nested, &json!({ "activeId": "a-longer-value" })).unwrap();
        write(&nested, &json!({ "activeId": "b" })).unwrap();
        assert_eq!(read(FILE_NAME, &nested).unwrap(), json!({ "activeId": "b" }));
    }

    #[cfg(unix)]
    #[test]
    fn only_the_owner_can_read_it() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        write(dir.path(), &json!({})).unwrap();
        let mode = fs::metadata(dir.path().join(FILE_NAME)).unwrap().permissions().mode();
        assert_eq!(mode & 0o777, 0o600);
    }
}
