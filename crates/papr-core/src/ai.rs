//! AI features: cloud LLM streaming for article summaries and RAG Q&A.
//! Provider-agnostic (Anthropic / OpenAI); a local backend can later implement
//! the same `stream_chat` contract.
//!
//! UI-free: token deltas are delivered through a `FnMut(&str) -> bool` sink
//! rather than a Tauri channel, so the desktop app (which wraps the sink to push
//! to its webview) and the agent CLI (which accumulates the full text) share one
//! implementation. The sink returns `false` to ask the stream to stop early —
//! the desktop app maps that to "the user closed the AI panel".

use crate::error::{AppError, AppResult};
use reqwest::{Client, Response};
use serde::Serialize;
use serde_json::{json, Value};
use std::time::Duration;
use tokio_util::sync::CancellationToken;

/// A token-delta sink. Returns `true` to keep streaming, `false` to stop early
/// (e.g. the consumer went away). Used in place of a UI channel.
///
/// `Send` is required so the streaming future stays `Send` — Tauri's async
/// command runtime (and any multi-threaded executor) demands it.
pub type DeltaSink<'a> = dyn FnMut(&str) -> bool + Send + 'a;

/// Map a non-success HTTP response to an `AppError` naming the service and
/// carrying the response body; returns the response unchanged on success.
async fn ensure_success(resp: Response, service: &str) -> AppResult<Response> {
    if resp.status().is_success() {
        return Ok(resp);
    }
    let status = resp.status();
    let detail = resp.text().await.unwrap_or_default();
    Err(AppError::other(format!("{service} error {status}: {detail}")))
}

/// Per-request cap for AI streaming. The shared HTTP client carries the
/// feed-fetch timeout (~30s), which would truncate a long generation — so AI
/// requests override it with a generous bound.
const AI_REQUEST_TIMEOUT: Duration = Duration::from_secs(300);

/// Output token cap for summaries / Q&A / digests, applied to every provider so
/// a response stays bounded in length and cost. These all fit comfortably within
/// it. Translation overrides it with [`TRANSLATE_MAX_TOKENS`].
pub const MAX_TOKENS: u32 = 1024;

/// Output token cap for one translation batch. A batch's translated HTML tracks
/// its input length (tags are echoed too), so it needs far more room than a
/// summary. Paired with [`TRANSLATE_CHUNK_BUDGET`] so a batch fits under it.
pub const TRANSLATE_MAX_TOKENS: u32 = 4096;

/// Input character budget for one translation batch, used by
/// `translate::chunk_blocks`. Chosen alongside [`TRANSLATE_MAX_TOKENS`] so the
/// translated output of a full batch stays under the output cap.
pub const TRANSLATE_CHUNK_BUDGET: usize = 3000;

/// Hard cap on the SSE line buffer. A well-behaved provider delimits every
/// event with a newline, so the buffer never holds more than a single frame.
/// A misbehaving or non-SSE endpoint (the base URL can point at any
/// OpenAI-compatible server, including a local one) could instead stream bytes
/// with no newline at all — without this cap that response would accumulate in
/// memory unbounded. 8 MiB is far larger than any genuine SSE frame while
/// still stopping a runaway stream, mirroring `fetch::MAX_BODY_BYTES`.
const MAX_SSE_BUFFER: usize = 8 * 1024 * 1024;

/// Token-level events streamed to the frontend over an `ipc::Channel`.
#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase", tag = "type", content = "data")]
pub enum AiEvent {
    /// Candidate count selected for this digest run.
    Start { total: usize },
    /// Progress stage name. Serialized as a bare string under `data` so the
    /// frontend contract `{ type: "stage", data: "writing" | "formatting" }`
    /// matches without an extra object wrapper.
    Stage(String),
    Delta(String),
    Done,
    Error(String),
}

#[derive(Clone, Copy, PartialEq)]
enum Provider {
    Anthropic,
    OpenAi,
    /// DeepSeek exposes an OpenAI-compatible API (same `/chat/completions`
    /// endpoint, request body and SSE shape), so it reuses the OpenAI request
    /// and parsing paths; only the default base URL and model differ.
    DeepSeek,
}

/// Resolved AI configuration read from the settings table.
pub struct AiConfig {
    provider: Provider,
    api_key: String,
    model: String,
    /// API root, without a trailing slash — the per-provider request path
    /// (`/messages`, `/chat/completions`) is appended to it. Defaults to the
    /// official endpoint; an override points at any compatible provider
    /// (OpenRouter, Groq, DeepSeek, a local server, …).
    base_url: String,
}

impl AiConfig {
    /// Build a config from raw settings, applying per-provider defaults.
    pub fn new(
        provider: Option<String>,
        api_key: Option<String>,
        model: Option<String>,
        base_url: Option<String>,
    ) -> AppResult<Self> {
        // Trim the key: it lands verbatim in an auth header (`x-api-key` /
        // `Authorization`). A pasted key routinely carries a trailing newline
        // or space from the clipboard — left in, that either trips reqwest's
        // header-value validation or earns a 401 from the provider. Trim like
        // `base_url` already does so the stored value is normalised at the one
        // chokepoint, independent of any frontend trimming.
        let api_key = api_key
            .map(|k| k.trim().to_string())
            .filter(|k| !k.is_empty())
            .unwrap_or_default();
        let provider = match provider.as_deref() {
            Some("openai") => Provider::OpenAi,
            Some("deepseek") => Provider::DeepSeek,
            _ => Provider::Anthropic,
        };
        // Anthropic always needs a real key. OpenAI-compatible endpoints (incl.
        // local proxies on Base URL) often accept no auth — allow an empty key
        // and fail later only if the server rejects the request.
        if api_key.is_empty() && !provider.is_openai_compatible() {
            return Err(AppError::code("noAiKey"));
        }
        // Likewise trim the model name — it is JSON-serialised into the
        // request body, and a stray space/newline yields a "model not found".
        let model = model
            .map(|m| m.trim().to_string())
            .filter(|m| !m.is_empty())
            .unwrap_or_else(|| match provider {
                Provider::Anthropic => "claude-sonnet-4-6".to_string(),
                Provider::OpenAi => "gpt-4.1-mini".to_string(),
                Provider::DeepSeek => "deepseek-chat".to_string(),
            });
        let base_url = base_url
            .map(|u| u.trim().trim_end_matches('/').to_string())
            .filter(|u| !u.is_empty())
            .unwrap_or_else(|| provider.default_base_url().to_string());
        Ok(AiConfig {
            provider,
            api_key,
            model,
            base_url,
        })
    }

    /// The resolved model name (after defaults/trimming). The API key is never
    /// exposed.
    pub fn model(&self) -> &str {
        &self.model
    }

    /// Whether this config speaks the OpenAI chat-completions wire format
    /// (including DeepSeek and any OpenAI-compatible Base URL).
    pub fn is_openai_compatible(&self) -> bool {
        self.provider.is_openai_compatible()
    }

    /// Resolved API root (no trailing slash).
    pub fn base_url(&self) -> &str {
        &self.base_url
    }
}

/// Resolve provider + base URL the same way [`AiConfig::new`] does, but allow a
/// missing/blank API key (local OpenAI-compatible proxies often need none).
/// Used only for `GET /models` discovery.
fn resolve_openai_endpoint(
    provider: Option<&str>,
    api_key: Option<&str>,
    base_url: Option<&str>,
) -> AppResult<(String, String)> {
    let provider = match provider {
        Some("deepseek") => Provider::DeepSeek,
        Some("openai") | None => Provider::OpenAi,
        Some("anthropic") => {
            return Err(AppError::other(
                "Anthropic does not expose an OpenAI-style /models list. \
                 Switch provider to OpenAI (compatible) or enter the model id manually.",
            ));
        }
        Some(other) => {
            return Err(AppError::other(format!("unknown AI provider: {other}")));
        }
    };
    let key = api_key.map(str::trim).unwrap_or("").to_string();
    let url = base_url
        .map(|u| u.trim().trim_end_matches('/').to_string())
        .filter(|u| !u.is_empty())
        .unwrap_or_else(|| provider.default_base_url().to_string());
    Ok((key, url))
}

/// Successful model discovery: ids plus the API root that actually answered
/// (often the typed Base URL with `/v1` appended).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ListedModels {
    pub models: Vec<String>,
    /// Base URL root for subsequent chat calls (no trailing slash). When the
    /// user typed `http://host:port` but models live at `.../v1/models`, this
    /// is `http://host:port/v1` so chat and listing stay consistent.
    pub resolved_base_url: String,
}

/// Candidate `GET …/models` URLs for a configured root.
///
/// Gateways vary: some want `{base}/models`, some `{base}/v1/models`, some
/// `{base}/openai/v1/models`. We try a small ordered set and keep the first
/// that returns a parseable list.
fn models_url_candidates(root: &str) -> Vec<(String, String)> {
    // (request_url, resolved_base_for_chat)
    let root = root.trim().trim_end_matches('/');
    let mut out: Vec<(String, String)> = Vec::new();
    let push = |out: &mut Vec<(String, String)>, req: String, base: String| {
        if !out.iter().any(|(u, _)| u == &req) {
            out.push((req, base));
        }
    };

    // As written by the user (official OpenAI: already ends with /v1).
    push(
        &mut out,
        format!("{root}/models"),
        root.to_string(),
    );

    // Missing `/v1` is the most common local-proxy misconfiguration
    // (nginx at :8317, API under /v1).
    if !root.ends_with("/v1") {
        push(
            &mut out,
            format!("{root}/v1/models"),
            format!("{root}/v1"),
        );
    }

    // Some reverse proxies mount the OpenAI surface under /openai/v1.
    if !root.contains("/openai/v1") {
        push(
            &mut out,
            format!("{root}/openai/v1/models"),
            format!("{root}/openai/v1"),
        );
    }

    // If the user already pointed at .../v1, also try the parent /models
    // (unusual but cheap).
    if let Some(parent) = root.strip_suffix("/v1") {
        if !parent.is_empty() {
            push(
                &mut out,
                format!("{parent}/models"),
                parent.to_string(),
            );
        }
    }

    out
}

/// List model ids from an OpenAI-compatible models endpoint.
///
/// Tries several path variants (`/models`, `/v1/models`, …) and, on 401/403,
/// retries without the API key (local proxies often reject placeholder keys).
pub async fn list_models(
    client: &Client,
    provider: Option<&str>,
    api_key: Option<&str>,
    base_url: Option<&str>,
) -> AppResult<ListedModels> {
    let (key, root) = resolve_openai_endpoint(provider, api_key, base_url)?;
    let candidates = models_url_candidates(&root);
    let mut last_err: Option<AppError> = None;
    let mut tried: Vec<String> = Vec::new();

    for (url, resolved_base) in candidates {
        tried.push(url.clone());
        // Attempt with key (if any), then without on auth failure.
        let auth_modes: Vec<Option<&str>> = if key.is_empty() {
            vec![None]
        } else {
            vec![Some(key.as_str()), None]
        };

        for auth in auth_modes {
            match fetch_models_once(client, &url, auth).await {
                Ok(models) => {
                    log::info!(
                        "AI models: listed {} models from {url} (base={resolved_base})",
                        models.len()
                    );
                    return Ok(ListedModels {
                        models,
                        resolved_base_url: resolved_base,
                    });
                }
                Err(e) if auth.is_some() && is_auth_error(&e) => {
                    log::info!("AI models: auth rejected at {url}, retrying without key");
                    last_err = Some(e);
                    continue;
                }
                Err(e) if is_not_found(&e) => {
                    log::debug!("AI models: 404 at {url}");
                    last_err = Some(e);
                    break; // try next path candidate
                }
                Err(e) => {
                    last_err = Some(e);
                    break;
                }
            }
        }
    }

    let detail = last_err
        .map(|e| e.to_string())
        .unwrap_or_else(|| "no candidate URL succeeded".into());
    Err(AppError::other(format!(
        "AI models: could not list models. Tried: {}. Last error: {detail}. \
         Tip: set Base URL to the API root that serves chat completions \
         (often ends with /v1, e.g. http://127.0.0.1:8317/v1).",
        tried.join(", ")
    )))
}

fn is_auth_error(err: &AppError) -> bool {
    let s = err.to_string();
    s.contains("401")
        || s.contains("403")
        || s.contains("Unauthorized")
        || s.contains("INVALID_API_KEY")
}

fn is_not_found(err: &AppError) -> bool {
    let s = err.to_string();
    s.contains("404") || s.contains("Not Found")
}

async fn fetch_models_once(
    client: &Client,
    url: &str,
    api_key: Option<&str>,
) -> AppResult<Vec<String>> {
    let mut req = client.get(url).timeout(Duration::from_secs(30));
    if let Some(key) = api_key.filter(|k| !k.is_empty()) {
        req = req.bearer_auth(key);
    }
    let resp = req.send().await?;
    let resp = ensure_success(resp, "AI models").await?;
    let body: Value = resp.json().await.map_err(|e| {
        AppError::other(format!("AI models: invalid JSON response: {e}"))
    })?;
    parse_models_response(&body)
}

/// Parse an OpenAI-style models JSON body into a sorted, de-duplicated id list.
fn parse_models_response(body: &Value) -> AppResult<Vec<String>> {
    let mut ids: Vec<String> = Vec::new();
    let push_id = |ids: &mut Vec<String>, id: &str| {
        let id = id.trim();
        if !id.is_empty() {
            ids.push(id.to_string());
        }
    };

    if let Some(arr) = body.get("data").and_then(|d| d.as_array()) {
        for item in arr {
            if let Some(id) = item.get("id").and_then(|v| v.as_str()) {
                push_id(&mut ids, id);
            } else if let Some(id) = item.as_str() {
                push_id(&mut ids, id);
            }
        }
    } else if let Some(arr) = body.as_array() {
        for item in arr {
            if let Some(id) = item.get("id").and_then(|v| v.as_str()) {
                push_id(&mut ids, id);
            } else if let Some(id) = item.as_str() {
                push_id(&mut ids, id);
            }
        }
    } else {
        return Err(AppError::other(
            "AI models: unexpected response shape (expected { data: [{ id }] })",
        ));
    }

    ids.sort_by(|a, b| a.to_ascii_lowercase().cmp(&b.to_ascii_lowercase()));
    ids.dedup();
    if ids.is_empty() {
        return Err(AppError::other("AI models: endpoint returned an empty list"));
    }
    Ok(ids)
}

impl Provider {
    /// The official API root for this provider, used when the user has not
    /// set a custom base URL.
    fn default_base_url(self) -> &'static str {
        match self {
            Provider::Anthropic => "https://api.anthropic.com/v1",
            Provider::OpenAi => "https://api.openai.com/v1",
            // DeepSeek serves the OpenAI-compatible API at this root; our code
            // appends `/chat/completions`.
            Provider::DeepSeek => "https://api.deepseek.com",
        }
    }

    /// Whether this provider speaks the Anthropic or the OpenAI wire format
    /// (request body, endpoint path, and SSE shape). DeepSeek is
    /// OpenAI-compatible, so it shares OpenAI's request and parsing paths.
    fn is_openai_compatible(self) -> bool {
        matches!(self, Provider::OpenAi | Provider::DeepSeek)
    }
}

/// The result of a streamed chat completion.
pub struct ChatOutcome {
    /// The accumulated response text.
    pub text: String,
    /// Whether the stream ran to completion. `false` when the frontend dropped
    /// the channel mid-stream (the user closed the AI panel) — the text is then
    /// a truncated fragment that callers must not persist as a finished result.
    pub completed: bool,
}

/// Stream a single-turn chat completion, forwarding each token to `sink`.
/// Returns the accumulated response text and whether the stream completed.
///
/// Unlike the old Tauri-channel version, this does NOT emit terminal
/// done/error signals — the caller decides how to surface completion (the
/// desktop app sends `AiEvent::Done` / `AiEvent::Error` to its channel after
/// this returns).
pub async fn stream_chat(
    client: &Client,
    cfg: &AiConfig,
    system: &str,
    user: &str,
    sink: &mut DeltaSink<'_>,
    max_tokens: u32,
    cancel: &CancellationToken,
) -> AppResult<ChatOutcome> {
    if cancel.is_cancelled() {
        return Ok(ChatOutcome {
            text: String::new(),
            completed: false,
        });
    }
    if cfg.provider.is_openai_compatible() {
        stream_openai(client, cfg, system, user, sink, max_tokens, cancel).await
    } else {
        stream_anthropic(client, cfg, system, user, sink, max_tokens, cancel).await
    }
}

/// Run a completion to the end and return its full text WITHOUT forwarding
/// per-token deltas anywhere. Translation and the agent CLI use this when they
/// only want the final string.
pub async fn complete_chat(
    client: &Client,
    cfg: &AiConfig,
    system: &str,
    user: &str,
    max_tokens: u32,
) -> AppResult<String> {
    let cancel = CancellationToken::new();
    // A sink that discards deltas; `consume_sse` still accumulates the full text.
    let mut discard = |_: &str| true;
    let outcome = if cfg.provider.is_openai_compatible() {
        stream_openai(client, cfg, system, user, &mut discard, max_tokens, &cancel).await
    } else {
        stream_anthropic(client, cfg, system, user, &mut discard, max_tokens, &cancel).await
    }?;
    Ok(outcome.text)
}

/// Probe the configured endpoint with a tiny completion.
///
/// Returns a short success detail (model + latency) or a classified error:
/// auth / not found / timeout / model / other — so the UI can show a clear fix.
pub async fn test_connection(
    client: &Client,
    provider: Option<String>,
    api_key: Option<String>,
    model: Option<String>,
    base_url: Option<String>,
) -> AppResult<String> {
    let cfg = match AiConfig::new(provider, api_key, model, base_url) {
        Ok(c) => c,
        Err(e) => return Err(classify_ai_error(&e)),
    };
    let started = std::time::Instant::now();
    let result = complete_chat(
        client,
        &cfg,
        "You are a connection probe. Reply with exactly the two letters: ok",
        "ping",
        16,
    )
    .await;
    match result {
        Ok(text) => {
            let ms = started.elapsed().as_millis();
            let snippet = text.trim().chars().take(40).collect::<String>();
            Ok(format!(
                "ok · model={} · {}ms{}",
                cfg.model(),
                ms,
                if snippet.is_empty() {
                    String::new()
                } else {
                    format!(" · reply={snippet}")
                }
            ))
        }
        Err(e) => Err(classify_ai_error(&e)),
    }
}

/// Rewrite opaque transport/API failures into actionable messages.
pub fn classify_ai_error(err: &AppError) -> AppError {
    let s = err.to_string();
    let lower = s.to_ascii_lowercase();

    if lower.contains("noaikey") || s.contains("noAiKey") {
        return AppError::other(
            "AI: missing API key. Paste a key, or for a local OpenAI-compatible \
             server leave the key empty and set Base URL.",
        );
    }
    if lower.contains("timed out")
        || lower.contains("timeout")
        || lower.contains("deadline")
    {
        return AppError::other(
            "AI: request timed out. Check Base URL reachability, proxy settings, \
             and that the local server is running.",
        );
    }
    if lower.contains("dns")
        || lower.contains("name or service not known")
        || lower.contains("failed to lookup")
        || lower.contains("nodename nor servname")
    {
        return AppError::other(
            "AI: cannot resolve host in Base URL. Check the hostname spelling.",
        );
    }
    if lower.contains("connection refused")
        || lower.contains("connect error")
        || lower.contains("error sending request")
        || lower.contains("tcp connect")
    {
        return AppError::other(
            "AI: cannot connect to Base URL. Is the server listening, and is the \
             port correct?",
        );
    }
    if is_auth_error(err) {
        return AppError::other(
            "AI: authentication failed (401/403). Check the API key, or clear it \
             for a local server that needs no auth.",
        );
    }
    if is_not_found(err) {
        return AppError::other(
            "AI: endpoint not found (404). Base URL should be the API root \
             (often ends with /v1), not the full /chat/completions path.",
        );
    }
    if lower.contains("model")
        && (lower.contains("not found")
            || lower.contains("does not exist")
            || lower.contains("invalid model")
            || lower.contains("unknown model"))
    {
        return AppError::other(format!(
            "AI: model not accepted by the server. Use “Fetch models” or enter a \
             valid id. Detail: {s}"
        ));
    }
    AppError::other(s)
}

async fn stream_anthropic(
    client: &Client,
    cfg: &AiConfig,
    system: &str,
    user: &str,
    sink: &mut DeltaSink<'_>,
    max_tokens: u32,
    cancel: &CancellationToken,
) -> AppResult<ChatOutcome> {
    let body = json!({
        "model": cfg.model,
        "max_tokens": max_tokens,
        "system": system,
        "stream": true,
        "messages": [{ "role": "user", "content": user }],
    });
    let request = client
        .post(format!("{}/messages", cfg.base_url))
        .header("x-api-key", &cfg.api_key)
        .header("anthropic-version", "2023-06-01")
        .header("content-type", "application/json")
        .timeout(AI_REQUEST_TIMEOUT)
        .json(&body);
    let resp = tokio::select! {
        _ = cancel.cancelled() => {
            return Ok(ChatOutcome {
                text: String::new(),
                completed: false,
            });
        }
        result = request.send() => result?
    };
    consume_sse(resp, sink, Provider::Anthropic, cancel).await
}

async fn stream_openai(
    client: &Client,
    cfg: &AiConfig,
    system: &str,
    user: &str,
    sink: &mut DeltaSink<'_>,
    max_tokens: u32,
    cancel: &CancellationToken,
) -> AppResult<ChatOutcome> {
    let body = json!({
        "model": cfg.model,
        "max_tokens": max_tokens,
        "stream": true,
        "messages": [
            { "role": "system", "content": system },
            { "role": "user", "content": user },
        ],
    });
    let mut request = client
        .post(format!("{}/chat/completions", cfg.base_url))
        .timeout(AI_REQUEST_TIMEOUT)
        .json(&body);
    // Local OpenAI-compatible proxies often need no auth; only attach the
    // header when a key is configured so we don't send `Bearer ` empty.
    if !cfg.api_key.is_empty() {
        request = request.bearer_auth(&cfg.api_key);
    }
    let resp = tokio::select! {
        _ = cancel.cancelled() => {
            return Ok(ChatOutcome {
                text: String::new(),
                completed: false,
            });
        }
        result = request.send() => result?
    };
    consume_sse(resp, sink, Provider::OpenAi, cancel).await
}

/// What to do after handling one SSE line.
#[derive(Debug)]
enum LineOutcome {
    /// Line handled; keep consuming the stream.
    Continue,
    /// The frontend dropped the channel — stop and report the result as
    /// interrupted so the caller does not persist a truncated fragment.
    ChannelClosed,
}

/// Process a single SSE line: pull the `data:` payload, surface any provider
/// error, and forward a text delta to `channel` (appending it to `full`).
fn handle_sse_line(
    line: &str,
    provider: Provider,
    full: &mut String,
    sink: &mut DeltaSink<'_>,
) -> AppResult<LineOutcome> {
    let Some(data) = line.trim().strip_prefix("data:") else {
        return Ok(LineOutcome::Continue);
    };
    let data = data.trim();
    if data.is_empty() || data == "[DONE]" {
        return Ok(LineOutcome::Continue);
    }
    let Ok(value) = serde_json::from_str::<Value>(data) else {
        return Ok(LineOutcome::Continue);
    };
    // Both providers can deliver an error mid-stream after a 200 OK
    // (rate limit, overload, content filter). Surface it instead of
    // ending the generation silently with a truncated summary.
    if let Some(msg) = extract_error(&value, provider) {
        return Err(AppError::other(format!("AI stream error: {msg}")));
    }
    if let Some(text) = extract_delta(&value, provider) {
        full.push_str(&text);
        // The sink returning `false` means the consumer went away (the desktop
        // app's webview channel was dropped when the user closed the AI panel).
        // Stop streaming instead of downloading the rest into a void. The silent
        // path (translation / CLI) uses a sink that always returns `true`.
        if !sink(&text) {
            log::debug!("AI stream sink closed; aborting early");
            return Ok(LineOutcome::ChannelClosed);
        }
    }
    Ok(LineOutcome::Continue)
}

/// Drive the Server-Sent-Events response, extracting text deltas per provider.
async fn consume_sse(
    resp: reqwest::Response,
    sink: &mut DeltaSink<'_>,
    provider: Provider,
    cancel: &CancellationToken,
) -> AppResult<ChatOutcome> {
    let mut resp = ensure_success(resp, "AI API").await?;

    let mut buf: Vec<u8> = Vec::new();
    let mut full = String::new();

    while let Some(chunk) = tokio::select! {
        _ = cancel.cancelled() => { return Ok(ChatOutcome { text: full, completed: false }); }
        result = resp.chunk() => result?
    } {
        buf.extend_from_slice(&chunk);
        // Guard against a provider that never delimits its frames: a buffer
        // this large is not a genuine SSE event, so fail instead of growing
        // memory without bound.
        if buf.len() > MAX_SSE_BUFFER {
            return Err(AppError::other(
                "AI stream error: response is not server-sent events",
            ));
        }
        while let Some(pos) = buf.iter().position(|&b| b == b'\n') {
            let raw: Vec<u8> = buf.drain(..=pos).collect();
            let line = String::from_utf8_lossy(&raw);
            match handle_sse_line(&line, provider, &mut full, &mut *sink)? {
                LineOutcome::Continue => {}
                LineOutcome::ChannelClosed => {
                    return Ok(ChatOutcome { text: full, completed: false });
                }
            }
        }
    }
    // The stream ended. A standards-compliant provider newline-terminates
    // every frame, but a custom OpenAI-compatible endpoint (a local LLM
    // server, which the base-URL override explicitly allows) may close the
    // connection right after the final `data:` line with no trailing newline.
    // Without this, that last frame — carrying the closing token(s) of the
    // response — would be left unprocessed in `buf` and silently dropped.
    if !buf.is_empty() {
        let line = String::from_utf8_lossy(&buf);
        match handle_sse_line(&line, provider, &mut full, &mut *sink)? {
            LineOutcome::Continue => {}
            LineOutcome::ChannelClosed => {
                return Ok(ChatOutcome { text: full, completed: false });
            }
        }
    }
    Ok(ChatOutcome { text: full, completed: true })
}

/// Detect a provider error object carried inside an SSE data frame.
///
/// For the OpenAI-compatible path the error must be a non-null object: many
/// compatible servers (OpenRouter and others) include a literal `"error": null`
/// alongside `choices` in their *successful* chunks. Treating that as a fault
/// would abort an otherwise-fine generation with a bogus "stream error".
fn extract_error(v: &Value, provider: Provider) -> Option<String> {
    let err = match provider {
        Provider::Anthropic => (v["type"] == "error").then(|| &v["error"]),
        // DeepSeek is OpenAI-compatible; in practice it always reaches this
        // function tagged as `OpenAi` (see `stream_openai`), but handle it
        // identically so the match stays exhaustive.
        Provider::OpenAi | Provider::DeepSeek => v.get("error").filter(|e| e.is_object()),
    }?;
    Some(
        err["message"]
            .as_str()
            .filter(|m| !m.is_empty())
            .unwrap_or("stream error")
            .to_string(),
    )
}

fn extract_delta(v: &Value, provider: Provider) -> Option<String> {
    match provider {
        Provider::Anthropic => {
            if v["type"] == "content_block_delta" {
                v["delta"]["text"].as_str().map(String::from)
            } else {
                None
            }
        }
        // DeepSeek shares the OpenAI SSE shape; see the note in `extract_error`.
        Provider::OpenAi | Provider::DeepSeek => v["choices"][0]["delta"]["content"]
            .as_str()
            .map(String::from),
    }
}

#[cfg(test)]
mod tests {
    use super::{
        extract_delta, extract_error, models_url_candidates, parse_models_response,
        resolve_openai_endpoint, stream_chat, AiConfig, Provider,
    };
    use reqwest::Client;
    use serde_json::json;
    use tokio_util::sync::CancellationToken;

    #[test]
    fn openai_null_error_field_is_not_an_error() {
        // OpenRouter and other OpenAI-compatible servers ship `"error": null`
        // inside ordinary successful chunks — it must not abort the stream.
        let chunk = json!({
            "choices": [{ "delta": { "content": "hello" } }],
            "error": null,
        });
        assert_eq!(extract_error(&chunk, Provider::OpenAi), None);
        assert_eq!(
            extract_delta(&chunk, Provider::OpenAi).as_deref(),
            Some("hello")
        );
    }

    #[test]
    fn openai_real_error_object_is_surfaced() {
        let chunk = json!({ "error": { "message": "rate limit exceeded" } });
        assert_eq!(
            extract_error(&chunk, Provider::OpenAi).as_deref(),
            Some("rate limit exceeded")
        );
    }

    #[test]
    fn openai_error_object_without_message_falls_back() {
        let chunk = json!({ "error": { "code": 500 } });
        assert_eq!(
            extract_error(&chunk, Provider::OpenAi).as_deref(),
            Some("stream error")
        );
    }

    #[test]
    fn openai_plain_delta_chunk_has_no_error() {
        let chunk = json!({ "choices": [{ "delta": { "content": "x" } }] });
        assert_eq!(extract_error(&chunk, Provider::OpenAi), None);
    }

    #[test]
    fn anthropic_error_event_is_surfaced() {
        let chunk = json!({ "type": "error", "error": { "message": "overloaded" } });
        assert_eq!(
            extract_error(&chunk, Provider::Anthropic).as_deref(),
            Some("overloaded")
        );
    }

    #[test]
    fn anthropic_content_delta_is_not_an_error() {
        let chunk = json!({
            "type": "content_block_delta",
            "delta": { "type": "text_delta", "text": "world" },
        });
        assert_eq!(extract_error(&chunk, Provider::Anthropic), None);
        assert_eq!(
            extract_delta(&chunk, Provider::Anthropic).as_deref(),
            Some("world")
        );
    }

    #[tokio::test]
    async fn pre_cancelled_stream_returns_incomplete_without_request() {
        let client = Client::new();
        let cfg = AiConfig::new(
            Some("openai".into()),
            Some("sk-test".into()),
            Some("gpt-4.1-mini".into()),
            Some("https://example.invalid".into()),
        )
        .unwrap();
        let cancel = CancellationToken::new();
        cancel.cancel();
        let mut sink = |_delta: &str| -> bool {
            panic!("pre-cancelled stream should not emit deltas")
        };

        let outcome = stream_chat(&client, &cfg, "system", "user", &mut sink, 32, &cancel)
            .await
            .unwrap();

        assert!(!outcome.completed);
        assert!(outcome.text.is_empty());
    }

    // --- handle_sse_line: per-line parsing, including the final unterminated
    //     frame a non-compliant endpoint may close the stream on. ---

    use super::{handle_sse_line, LineOutcome};

    /// A recording delta sink standing in for the desktop app's webview channel
    /// — lets the line parser be exercised without any UI.
    fn recording_sink(buf: &mut Vec<String>) -> impl FnMut(&str) -> bool + '_ {
        move |s: &str| {
            buf.push(s.to_string());
            true
        }
    }

    #[test]
    fn sse_line_forwards_a_delta() {
        let mut got = Vec::new();
        let mut full = String::new();
        let line = "data: {\"choices\":[{\"delta\":{\"content\":\"hi\"}}]}\n";
        let out = handle_sse_line(line, Provider::OpenAi, &mut full, &mut recording_sink(&mut got))
            .unwrap();
        assert!(matches!(out, LineOutcome::Continue));
        assert_eq!(full, "hi");
        assert_eq!(got, vec!["hi"]);
    }

    #[test]
    fn sse_line_ignores_non_data_and_done_lines() {
        let mut got = Vec::new();
        let mut full = String::new();
        for line in [": keep-alive comment\n", "data: [DONE]\n", "\n"] {
            handle_sse_line(line, Provider::OpenAi, &mut full, &mut recording_sink(&mut got))
                .unwrap();
        }
        assert!(full.is_empty());
        assert!(got.is_empty());
    }

    #[test]
    fn sse_line_surfaces_a_mid_stream_error() {
        let mut full = String::new();
        let line = "data: {\"error\":{\"message\":\"rate limited\"}}\n";
        let err = handle_sse_line(line, Provider::OpenAi, &mut full, &mut |_: &str| true)
            .unwrap_err();
        assert!(err.to_string().contains("rate limited"));
    }

    #[test]
    fn sse_sink_closing_aborts_the_stream() {
        // A sink returning `false` (the consumer went away) must stop the stream.
        let mut full = String::new();
        let line = "data: {\"choices\":[{\"delta\":{\"content\":\"x\"}}]}\n";
        let out = handle_sse_line(line, Provider::OpenAi, &mut full, &mut |_: &str| false).unwrap();
        assert!(matches!(out, LineOutcome::ChannelClosed));
    }

    #[test]
    fn sse_final_frame_without_trailing_newline_is_not_dropped() {
        // A custom OpenAI-compatible endpoint may close the connection right
        // after the last `data:` line with no trailing `\n`. The closing
        // token must still be parsed — `handle_sse_line` is fed the leftover
        // buffer verbatim, exactly as `consume_sse` does after the read loop.
        let mut got = Vec::new();
        let mut full = String::new();
        let last = "data: {\"choices\":[{\"delta\":{\"content\":\"!\"}}]}";
        handle_sse_line(last, Provider::OpenAi, &mut full, &mut recording_sink(&mut got)).unwrap();
        assert_eq!(full, "!");
        assert_eq!(got, vec!["!"]);
    }

    // --- AiConfig::new: normalising pasted credentials. ---

    #[test]
    fn config_trims_whitespace_off_a_pasted_api_key() {
        // A key copied from a webpage commonly carries a trailing newline /
        // spaces; left in, it breaks the auth header.
        let cfg = AiConfig::new(
            Some("openai".into()),
            Some("  sk-abc123\n".into()),
            None,
            None,
        )
        .expect("a key with surrounding whitespace is still a usable key");
        assert_eq!(cfg.api_key, "sk-abc123");
    }

    #[test]
    fn config_trims_whitespace_off_a_pasted_model_name() {
        let cfg = AiConfig::new(
            Some("anthropic".into()),
            Some("sk-key".into()),
            Some(" claude-sonnet-4-6 ".into()),
            None,
        )
        .unwrap();
        assert_eq!(cfg.model, "claude-sonnet-4-6");
    }

    #[test]
    fn config_rejects_a_whitespace_only_api_key() {
        // Anthropic still requires a real key — whitespace-only trims to empty
        // and must fail. OpenAI-compatible providers accept an empty key (local
        // proxies), so this assertion is Anthropic-specific.
        match AiConfig::new(Some("anthropic".into()), Some("   \n".into()), None, None) {
            Ok(_) => panic!("a whitespace-only key must not be accepted for Anthropic"),
            Err(e) => assert!(e.to_string().contains("noAiKey")),
        }
    }

    #[test]
    fn openai_compatible_allows_empty_api_key() {
        let cfg = AiConfig::new(
            Some("openai".into()),
            Some("  ".into()),
            None,
            Some("http://127.0.0.1:8317".into()),
        )
        .expect("local OpenAI-compatible endpoints may run without a key");
        assert!(cfg.api_key.is_empty());
        assert_eq!(cfg.base_url, "http://127.0.0.1:8317");
    }

    #[test]
    fn deepseek_provider_uses_its_own_defaults_and_openai_wire_format() {
        // DeepSeek has no model or base URL set, so it must fall back to its
        // own defaults — not OpenAI's — while still speaking the OpenAI wire
        // format (it is OpenAI-compatible).
        let cfg = AiConfig::new(Some("deepseek".into()), Some("sk-key".into()), None, None)
            .unwrap();
        assert_eq!(cfg.model, "deepseek-chat");
        assert_eq!(cfg.base_url, "https://api.deepseek.com");
        assert!(cfg.provider.is_openai_compatible());
    }

    #[test]
    fn deepseek_honours_a_custom_base_url() {
        let cfg = AiConfig::new(
            Some("deepseek".into()),
            Some("sk-key".into()),
            Some("deepseek-reasoner".into()),
            Some("https://proxy.example.com/v1/".into()),
        )
        .unwrap();
        assert_eq!(cfg.model, "deepseek-reasoner");
        // Trailing slash trimmed, as for every provider.
        assert_eq!(cfg.base_url, "https://proxy.example.com/v1");
    }

    #[test]
    fn config_falls_back_to_the_default_model_for_a_blank_one() {
        // A whitespace-only model name trims to empty and must yield the
        // provider default, not an empty string in the request body.
        let cfg = AiConfig::new(
            Some("openai".into()),
            Some("sk-key".into()),
            Some("  ".into()),
            None,
        )
        .unwrap();
        assert_eq!(cfg.model, "gpt-4.1-mini");
    }

    #[test]
    fn parse_models_response_handles_canonical_and_bare_array() {
        let canonical = json!({
            "data": [
                { "id": "gpt-4.1-mini" },
                { "id": "gpt-4o" },
                { "id": "gpt-4.1-mini" },
            ]
        });
        let ids = parse_models_response(&canonical).unwrap();
        assert_eq!(ids, vec!["gpt-4.1-mini", "gpt-4o"]);

        let bare = json!(["b-model", "a-model"]);
        let ids = parse_models_response(&bare).unwrap();
        assert_eq!(ids, vec!["a-model", "b-model"]);
    }

    #[test]
    fn resolve_openai_endpoint_rejects_anthropic() {
        match resolve_openai_endpoint(Some("anthropic"), Some("k"), None) {
            Ok(_) => panic!("anthropic must not list models via OpenAI path"),
            Err(e) => assert!(e.to_string().contains("Anthropic")),
        }
    }

    #[test]
    fn resolve_openai_endpoint_allows_empty_key_for_local_proxy() {
        let (key, url) =
            resolve_openai_endpoint(Some("openai"), Some(""), Some("http://127.0.0.1:8317/v1/"))
                .unwrap();
        assert_eq!(key, "");
        assert_eq!(url, "http://127.0.0.1:8317/v1");
    }

    #[test]
    fn models_url_candidates_cover_common_proxy_layouts() {
        let bare = models_url_candidates("http://127.0.0.1:8317");
        let urls: Vec<&str> = bare.iter().map(|(u, _)| u.as_str()).collect();
        assert!(urls.contains(&"http://127.0.0.1:8317/models"));
        assert!(urls.contains(&"http://127.0.0.1:8317/v1/models"));
        // Chat root for the /v1 hit must be …/v1
        let v1 = bare
            .iter()
            .find(|(u, _)| u.ends_with("/v1/models"))
            .unwrap();
        assert_eq!(v1.1, "http://127.0.0.1:8317/v1");

        let with_v1 = models_url_candidates("https://api.openai.com/v1");
        assert!(with_v1
            .iter()
            .any(|(u, _)| u == "https://api.openai.com/v1/models"));
    }
}
