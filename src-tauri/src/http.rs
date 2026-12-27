use std::{collections::HashMap, error::Error, time::Duration};

use serde::{Deserialize, Serialize};
use tauri::State;

#[derive(Deserialize)]
pub struct HttpRequest {
    method: String,
    url: String,
    headers: HashMap<String, String>,
    body: Option<String>,
}

#[derive(Serialize)]
pub struct HttpResponse {
    status: u16,
    body: String,
}

pub fn client() -> reqwest::Client {
    reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_secs(120))
        .build()
        .expect("failed to set up the HTTP client")
}

/// Includes the causes: reqwest's own message leaves out "connection refused" and the like.
fn describe(error: reqwest::Error) -> String {
    let mut message = error.to_string();
    let mut source = error.source();
    while let Some(cause) = source {
        message = format!("{message}: {cause}");
        source = cause.source();
    }
    message
}

/// Sends a request on behalf of the UI, because databases rarely allow the webview's origin.
#[tauri::command]
pub async fn http_request(
    client: State<'_, reqwest::Client>,
    request: HttpRequest,
) -> Result<HttpResponse, String> {
    send(&client, request).await
}

async fn send(client: &reqwest::Client, request: HttpRequest) -> Result<HttpResponse, String> {
    let method = reqwest::Method::from_bytes(request.method.as_bytes()).map_err(|e| e.to_string())?;
    let mut builder = client.request(method, &request.url);
    for (name, value) in &request.headers {
        builder = builder.header(name, value);
    }
    if let Some(body) = request.body {
        builder = builder.body(body);
    }
    let response = builder.send().await.map_err(describe)?;
    let status = response.status().as_u16();
    let body = response.text().await.map_err(describe)?;
    Ok(HttpResponse { status, body })
}
