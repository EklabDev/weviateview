mod http;
pub mod lance;
mod settings;

pub fn run() {
    tauri::Builder::default()
        .manage(http::client())
        .invoke_handler(tauri::generate_handler![
            http::http_request,
            lance::lance_request,
            settings::get_settings,
            settings::save_settings
        ])
        .run(tauri::generate_context!())
        .expect("error while running the application");
}
