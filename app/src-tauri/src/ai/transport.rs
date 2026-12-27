//! One abortable operation covers connection setup, headers and every body
//! read. Dropping it releases the response even if the peer stays silent.
use super::{
    chat_url, extract_error_body, http_error_code, is_chat_model, is_loopback, models_url, reply,
    AiConfig, AiMessage, AiStreamEvent, IpcError, MODEL_MAX,
};
use futures_util::future::{AbortHandle, AbortRegistration, Abortable};
use reqwest::{Client, Response};
use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

mod decoder;
use decoder::Decoder;

const ERROR_BYTES: usize = 16 * 1024;
const JSON_BYTES: usize = 2 * 1024 * 1024;
const WIRE_BYTES: usize = 32 * 1024 * 1024;

type Sink<'a> = &'a (dyn Fn(AiStreamEvent) + Sync);

fn active() -> &'static Mutex<HashMap<u64, AbortHandle>> {
    static MAP: OnceLock<Mutex<HashMap<u64, AbortHandle>>> = OnceLock::new();
    MAP.get_or_init(Mutex::default)
}

/// Registration precedes preflight. An early return or a dropped IPC call
/// must remove the handle without disturbing another in-flight completion.
pub(super) struct Pending(u64);

impl Pending {
    pub(super) fn register(id: u64) -> Result<(Self, AbortRegistration), IpcError> {
        let mut registry = active().lock().unwrap_or_else(|e| e.into_inner());
        if registry.contains_key(&id) {
            return Err(IpcError::new("conflict", "该请求正在运行，请稍后再试"));
        }
        let (handle, reg) = AbortHandle::new_pair();
        registry.insert(id, handle);
        Ok((Self(id), reg))
    }
}

impl Drop for Pending {
    fn drop(&mut self) {
        active()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&self.0);
    }
}

pub(super) fn cancel(id: u64) -> bool {
    let handle = active()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(&id)
        .cloned();
    if let Some(handle) = handle {
        handle.abort();
        true
    } else {
        false
    }
}

fn client(cfg: &AiConfig) -> Result<&'static Client, IpcError> {
    static LOCAL: OnceLock<Result<Client, String>> = OnceLock::new();
    static REMOTE: OnceLock<Result<Client, String>> = OnceLock::new();
    let local = is_loopback(&cfg.base_url);
    let slot = if local { &LOCAL } else { &REMOTE };
    slot.get_or_init(|| {
        let builder = Client::builder()
            .connect_timeout(Duration::from_secs(10))
            .timeout(Duration::from_secs(300))
            .redirect(reqwest::redirect::Policy::none());
        // A loopback-only request must stay local even with a system proxy.
        let builder = if local { builder.no_proxy() } else { builder };
        builder.build().map_err(|e| e.to_string())
    })
    .as_ref()
    .map_err(|msg| IpcError::new("ai_network", msg))
}

fn network(e: reqwest::Error) -> IpcError {
    IpcError::new("ai_network", e.without_url().to_string())
}

fn too_long() -> IpcError {
    IpcError::new("ai_http", "响应超出安全长度，已停止接收")
}

async fn read_limited(mut response: Response, limit: usize) -> Result<Vec<u8>, IpcError> {
    if response
        .content_length()
        .is_some_and(|len| len > limit as u64)
    {
        return Err(too_long());
    }
    let mut data = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(network)? {
        if chunk.len() > limit - data.len() {
            return Err(too_long());
        }
        data.extend_from_slice(&chunk);
    }
    Ok(data)
}

async fn send(mut request: reqwest::RequestBuilder, cfg: &AiConfig) -> Result<Response, IpcError> {
    if !cfg.api_key.is_empty() {
        request = request.bearer_auth(&cfg.api_key);
    }
    let response = request.send().await.map_err(network)?;
    let status = response.status();
    if status.is_success() {
        return Ok(response);
    }
    let detail = match read_limited(response, ERROR_BYTES).await {
        Ok(data) => {
            let text = String::from_utf8_lossy(&data);
            if !cfg.api_key.is_empty() && text.contains(&cfg.api_key) {
                "错误正文包含凭据，已隐藏".to_string()
            } else {
                extract_error_body(&text)
            }
        }
        Err(_) => "错误正文过大或读取中断".to_string(),
    };
    Err(IpcError::new(
        http_error_code(status.as_u16()),
        format!("HTTP {} {detail}", status.as_u16()),
    ))
}

pub(super) async fn models(cfg: &AiConfig) -> Result<Vec<String>, IpcError> {
    let req = client(cfg)?
        .get(models_url(&cfg.base_url))
        .timeout(Duration::from_secs(8));
    let response = send(req, cfg).await?;
    let data = read_limited(response, JSON_BYTES).await?;
    let value: serde_json::Value = serde_json::from_slice(&data)
        .map_err(|_| IpcError::new("ai_http", "模型列表不是有效的 JSON"))?;
    let rows = value
        .get("data")
        .and_then(|d| d.as_array())
        .ok_or_else(|| IpcError::new("ai_http", "模型列表缺少 data 数组"))?;
    let mut ids: Vec<_> = rows
        .iter()
        .filter_map(|m| m.get("id")?.as_str())
        .map(str::trim)
        .filter(|id| {
            !id.is_empty()
                && id.len() <= MODEL_MAX
                && !id.chars().any(char::is_control)
                && is_chat_model(id)
        })
        .map(str::to_owned)
        .collect();
    ids.sort();
    ids.dedup();
    if ids.len() > 4096 {
        return Err(too_long());
    }
    Ok(ids)
}

pub(super) async fn stream_chat(
    emit: Sink<'_>,
    cfg: &AiConfig,
    req_id: u64,
    messages: Vec<AiMessage>,
    temperature: f64,
    registration: AbortRegistration,
) {
    let handle = registration.handle();
    let future = async {
        let req = client(cfg)?
            .post(chat_url(&cfg.base_url))
            .header("Accept", "text/event-stream")
            .json(&serde_json::json!({
                "model": cfg.model,
                "messages": messages,
                "stream": true,
                "temperature": temperature,
            }));
        let mut response = send(req, cfg).await?;
        let mut decoder = Decoder::new(emit, req_id, &handle, &cfg.api_key);
        if response
            .content_length()
            .is_some_and(|size| size > WIRE_BYTES as u64)
        {
            return Err(too_long());
        }
        let mut remaining = WIRE_BYTES;
        while let Some(chunk) = response.chunk().await.map_err(network)? {
            remaining = remaining.checked_sub(chunk.len()).ok_or_else(too_long)?;
            if decoder.push(&chunk)? {
                return Ok(());
            }
        }
        decoder.eof()
    };
    let result = Abortable::new(future, registration).await;
    let terminal = match result {
        Ok(Err(e)) if !handle.is_aborted() => AiStreamEvent::failed(req_id, &e.code, e.message),
        _ => AiStreamEvent::done(req_id),
    };
    emit(terminal);
}

#[cfg(test)]
mod tests;
