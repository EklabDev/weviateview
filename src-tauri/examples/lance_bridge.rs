//! Runs LanceDB requests read from standard input, one JSON object per line, so that
//! tests/integration.test.ts can exercise the same code the app uses.
use std::io::{stdin, stdout, BufRead, Write};

#[tokio::main]
async fn main() {
    for line in stdin().lock().lines() {
        let line = line.expect("readable input");
        let reply = match serde_json::from_str(&line) {
            Ok(request) => weviateview_lib::lance::run(request).await,
            Err(error) => Err(error.to_string()),
        };
        let reply = match reply {
            Ok(value) => serde_json::json!({ "ok": value }),
            Err(error) => serde_json::json!({ "error": error }),
        };
        println!("{reply}");
        stdout().flush().expect("writable output");
    }
}
