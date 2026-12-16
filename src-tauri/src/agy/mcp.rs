//! Stateless MCP transport for local AGY task scheduling.
use super::Scheduler;
use axum::{
    body::to_bytes,
    extract::{Request, State},
    http::{header, Method, StatusCode},
    response::{IntoResponse, Response},
    routing::any,
    Json, Router,
};
use hyper_util::{rt::TokioIo, service::TowerToHyperService};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::{io, net::Ipv4Addr, path::Path, sync::Arc, time::Duration};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    net::TcpListener,
    task::JoinSet,
    time::timeout,
};
use tokio_util::sync::CancellationToken;

const VERSIONS: &[&str] = &["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const VERSION_HEADER: &str = "mcp-protocol-version";
const MAX_REQUEST: usize = 256 * 1024;
const MAX_TASK: usize = 32 * 1024;
const DEFAULT_TIMEOUT: u64 = 600;
const RPC_TIMEOUT: Duration = Duration::from_secs(15);
const INSTANCE_PATTERN: &str = "^[a-z][a-z0-9_-]{0,31}$";
const INSTRUCTIONS: &str =
    "Schedule text-only analysis in authorized workspaces with the official AGY CLI. \
    Call agy_workers to inspect instances. An empty list means single-CLI mode. \
    Isolated accounts run one task each at a time, subject to the global concurrency setting. \
    agy_submit uses the longest matching project path and rejects conflicting instance names. \
    If several instances exist and no project matches, specify an instance explicitly. \
    Quota limits and errors never reroute tasks. agy_continue stays on the original instance. \
    Use agy_status and agy_result to check progress and read output.";

pub(super) fn valid_instance_name(name: &str) -> bool {
    name.len() <= 32
        && name.as_bytes().first().is_some_and(u8::is_ascii_lowercase)
        && name
            .bytes()
            .all(|b| matches!(b, b'a'..=b'z' | b'0'..=b'9' | b'_' | b'-'))
}

struct Endpoint {
    host: String,
    origin: String,
    authorization: [u8; 32],
    scheduler: Arc<Scheduler>,
}

pub(super) async fn serve(
    listener: TcpListener,
    secret: String,
    scheduler: Arc<Scheduler>,
    shutdown: CancellationToken,
) -> io::Result<()> {
    let addr = listener.local_addr()?;
    if addr.ip() != Ipv4Addr::LOCALHOST || secret.trim().is_empty() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "Invalid local MCP endpoint",
        ));
    }
    let app = Router::new()
        .route("/mcp", any(handle))
        .with_state(Arc::new(Endpoint {
            host: addr.to_string(),
            origin: format!("http://{addr}"),
            authorization: Sha256::digest(format!("Bearer {secret}")).into(),
            scheduler,
        }));

    // Account for clients that never finish HTTP headers or never read a response.
    // A single POST schedules or inspects a task, independent of the task's lifetime.
    let mut connections = JoinSet::new();
    loop {
        tokio::select! {
            biased;
            _ = shutdown.cancelled() => break,
            Some(_) = connections.join_next(), if !connections.is_empty() => {},
            incoming = listener.accept(), if connections.len() < 64 => {
                let (stream, _) = incoming?;
                let service = TowerToHyperService::new(app.clone());
                connections.spawn(async move {
                    let mut http = hyper::server::conn::http1::Builder::new();
                    let conn = http.keep_alive(false).serve_connection(TokioIo::new(stream), service);
                    let _ = timeout(RPC_TIMEOUT, conn).await;
                });
            }
        }
    }
    connections.shutdown().await;
    Ok(())
}

async fn handle(State(endpoint): State<Arc<Endpoint>>, request: Request) -> Response {
    let headers = request.headers();
    // Never select the first of multiple competing routing/authentication headers.
    let single = |name: &'static str| {
        let mut values = headers.get_all(name).iter();
        let first = values.next()?.to_str().ok()?;
        values.next().is_none().then_some(first)
    };
    if single("host") != Some(endpoint.host.as_str())
        || (headers.contains_key(header::ORIGIN)
            && single("origin") != Some(endpoint.origin.as_str()))
    {
        return StatusCode::FORBIDDEN.into_response();
    }
    let auth = single("authorization").unwrap_or_default();
    if Sha256::digest(auth).as_slice() != endpoint.authorization {
        return (
            StatusCode::UNAUTHORIZED,
            [(header::WWW_AUTHENTICATE, "Bearer")],
        )
            .into_response();
    }
    if headers.contains_key(VERSION_HEADER)
        && !single(VERSION_HEADER).is_some_and(|v| VERSIONS.contains(&v))
    {
        return StatusCode::BAD_REQUEST.into_response();
    }
    if request.method() != Method::POST {
        return (StatusCode::METHOD_NOT_ALLOWED, [(header::ALLOW, "POST")]).into_response();
    }
    let mime = single("content-type")
        .unwrap_or_default()
        .split(';')
        .next()
        .unwrap_or_default();
    if !mime.trim().eq_ignore_ascii_case("application/json") {
        return StatusCode::UNSUPPORTED_MEDIA_TYPE.into_response();
    }
    let Ok(bytes) = to_bytes(request.into_body(), MAX_REQUEST).await else {
        return StatusCode::PAYLOAD_TOO_LARGE.into_response();
    };
    let Ok(message) = serde_json::from_slice::<Value>(&bytes) else {
        return error(&Value::Null, -32700, "Parse error");
    };
    dispatch(&endpoint.scheduler, message).await
}

fn error(id: &Value, code: i32, message: &str) -> Response {
    Json(json!({"jsonrpc": "2.0", "id": id, "error": {"code": code, "message": message}}))
        .into_response()
}

async fn dispatch(scheduler: &Arc<Scheduler>, message: Value) -> Response {
    let invalid = || error(&Value::Null, -32600, "Invalid Request");
    let Some(method) = message["method"].as_str() else {
        return invalid();
    };
    if message["jsonrpc"] != "2.0"
        || message.get("result").is_some()
        || message.get("error").is_some()
    {
        return invalid();
    }
    // Never run a tool sent as a notification. This server has no client-side requests.
    let Some(id) = message.get("id") else {
        return StatusCode::ACCEPTED.into_response();
    };
    if !(id.is_string() || id.is_i64() || id.is_u64()) {
        return invalid();
    }
    let params = &message["params"];
    if message.get("params").is_some() && !params.is_object() {
        return error(id, -32602, "Expected an object for params");
    }
    let result = match method {
        "initialize" => {
            let Some(version) = params["protocolVersion"].as_str() else {
                return error(id, -32602, "Missing protocolVersion");
            };
            let version = if VERSIONS.contains(&version) {
                version
            } else {
                VERSIONS[0]
            };
            json!({
                "protocolVersion": version,
                "capabilities": {"tools": {"listChanged": false}},
                "serverInfo": {"name": "agy-scheduler", "version": env!("CARGO_PKG_VERSION")},
                "instructions": INSTRUCTIONS
            })
        }
        "ping" => json!({}),
        "tools/list" => json!({"tools": TOOLS.iter().map(Tool::schema).collect::<Vec<_>>()}),
        "tools/call" => {
            let Some(tool) = TOOLS.iter().find(|tool| params["name"] == tool.name) else {
                return error(id, -32602, "Unknown AGY tool");
            };
            let mut arguments = params
                .get("arguments")
                .cloned()
                .unwrap_or_else(|| json!({}));
            let Some(fields) = arguments.as_object_mut() else {
                return error(id, -32602, "Expected an object for arguments");
            };
            let outcome = match tool.validate(fields) {
                Ok(()) => scheduler.call(tool.name, arguments).await,
                Err(message) => Err(message),
            };
            let (text, failed) = match outcome {
                Ok(data) => (data.to_string(), false),
                Err(message) => (message, true),
            };
            json!({"content": [{"type": "text", "text": text}], "isError": failed})
        }
        _ => return error(id, -32601, "Method not found"),
    };
    Json(json!({"jsonrpc": "2.0", "id": id, "result": result})).into_response()
}

// The same field lists define both discovery and server-side argument validation.
struct Tool {
    name: &'static str,
    description: &'static str,
    required: &'static [&'static str],
    optional: &'static [&'static str],
}

const TOOLS: &[Tool] = &[
    Tool {
        name: "agy_submit",
        description: "Queue text-only analysis in an authorized workspace and get a task ID. \
            Choose an instance by name or use the longest matching project binding. \
            Conflicts are rejected. If multiple instances exist without a matching binding, specify one. \
            The scheduler never switches accounts on errors or quota limits. \
            Do not send secrets or request file edits or commands.",
        required: &["task", "workspace"],
        optional: &["instance", "model", "timeout_secs"],
    },
    Tool {
        name: "agy_status",
        description: "Check the current state of an AGY task by ID.",
        required: &["id"],
        optional: &[],
    },
    Tool {
        name: "agy_result",
        description: "Read progress for a pending AGY task or fetch its final output when complete.",
        required: &["id"],
        optional: &[],
    },
    Tool {
        name: "agy_cancel",
        description: "Cancel a queued or running AGY task.",
        required: &["id"],
        optional: &[],
    },
    Tool {
        name: "agy_continue",
        description: "Queue a follow-up question using the original AGY instance, workspace and conversation. \
            The instance cannot be changed.",
        required: &["id", "task"],
        optional: &["timeout_secs"],
    },
    Tool {
        name: "agy_workers",
        description: "Inspect AGY workers and instances. Each entry in instances has name, status, running, \
            queued and an optional project path. An empty array means single-CLI mode. \
            In isolated mode each account runs at most one task at a time. \
            The global concurrency setting limits total running tasks.",
        required: &[],
        optional: &[],
    },
];

impl Tool {
    fn schema(&self) -> Value {
        let mut properties = json!({});
        for &key in self.required.iter().chain(self.optional) {
            properties[key] = match key {
                "task" => {
                    json!({"type":"string", "minLength":1, "maxLength":MAX_TASK, "description":"Task instructions, up to 32768 UTF-8 bytes."})
                }
                "workspace" => {
                    json!({"type":"string", "minLength":1, "description":"Absolute path to the local workspace directory."})
                }
                "instance" => json!({
                    "type": "string", "minLength": 1, "maxLength": 32, "pattern": INSTANCE_PATTERN,
                    "description": "Exact instance name from agy_workers. Omit in single-CLI mode. \
                        Must agree with the longest matching project binding."
                }),
                "timeout_secs" => {
                    json!({"type":"integer","minimum":10,"maximum":3600,"default":DEFAULT_TIMEOUT})
                }
                _ => json!({"type":"string", "minLength":1}),
            };
        }
        json!({"name":self.name,"description":self.description,"inputSchema":{
            "type":"object", "required":self.required, "properties":properties, "additionalProperties":false
        }})
    }

    fn validate(&self, fields: &mut Map<String, Value>) -> Result<(), String> {
        for &key in self.required {
            if !fields.contains_key(key) {
                return Err(format!("Missing required argument: {key}"));
            }
        }
        for (key, value) in fields.iter() {
            let key = key.as_str();
            if !self.required.contains(&key) && !self.optional.contains(&key) {
                return Err(format!("Unexpected argument for {}", self.name));
            }
            if key == "timeout_secs" {
                if !matches!(value.as_u64(), Some(10..=3600)) {
                    return Err("timeout_secs must be an integer between 10 and 3600".into());
                }
                continue;
            }
            let Some(text) = value
                .as_str()
                .filter(|s| !s.trim().is_empty() && !s.contains('\0'))
            else {
                return Err(format!(
                    "{key} must be a nonempty string without NUL characters"
                ));
            };
            if key == "task" && text.len() > MAX_TASK {
                return Err(format!("task exceeds {MAX_TASK} UTF-8 bytes"));
            }
            if key == "workspace" && !Path::new(text).is_absolute() {
                return Err("workspace must be an absolute path".into());
            }
            if key == "instance" && !valid_instance_name(text) {
                return Err(format!("instance must match {INSTANCE_PATTERN}"));
            }
        }
        if self.optional.contains(&"timeout_secs") {
            fields
                .entry("timeout_secs")
                .or_insert(json!(DEFAULT_TIMEOUT));
        }
        Ok(())
    }
}

/// Forward newline-delimited MCP messages. The bearer never enters the command
/// line, client configuration, stdout, or diagnostic messages.
pub(crate) async fn bridge(port: u16, secret: &str) -> Result<(), String> {
    let client = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(RPC_TIMEOUT)
        .build()
        .map_err(|_| "Cannot create local AGY client")?;
    let url = format!("http://127.0.0.1:{port}/mcp");
    let mut input = BufReader::new(tokio::io::stdin());
    let mut output = tokio::io::stdout();
    let mut line = Vec::new();
    let mut version = None;
    loop {
        line.clear();
        let read = (&mut input)
            .take(MAX_REQUEST as u64 + 2)
            .read_until(b'\n', &mut line)
            .await
            .map_err(|_| "Cannot read MCP stdin")?;
        if read == 0 {
            return Ok(());
        }
        while matches!(line.last(), Some(b'\r' | b'\n')) {
            line.pop();
        }
        if line.len() > MAX_REQUEST {
            return Err("MCP message too large".into());
        }
        if line.iter().all(u8::is_ascii_whitespace) {
            continue;
        }
        // A desktop restart rotates the secret. Do not forward the caller's
        // next prompt to a stale port or a different scheduler generation.
        let (active_port, active_secret) = super::db::endpoint()?;
        if active_port != port || active_secret != secret {
            return Err("AGY scheduler restarted. Reconnect the MCP client.".into());
        }
        let mut request = client
            .post(&url)
            .bearer_auth(secret)
            .header(header::ACCEPT, "application/json, text/event-stream")
            .header(header::CONTENT_TYPE, "application/json");
        if let Some(v) = &version {
            request = request.header(VERSION_HEADER, v);
        }
        let response = request
            .body(line.clone())
            .send()
            .await
            .map_err(|_| "Cannot reach local AGY scheduler")?;
        match response.status() {
            StatusCode::ACCEPTED => continue,
            StatusCode::OK => {}
            status => {
                return Err(format!(
                    "Local AGY scheduler returned HTTP {}",
                    status.as_u16()
                ))
            }
        }
        let reply: Value = response
            .json()
            .await
            .map_err(|_| "Invalid local MCP response")?;
        if let Some(v) = reply["result"]["protocolVersion"].as_str() {
            version = Some(v.to_owned());
        }
        let mut frame = reply.to_string();
        frame.push('\n');
        output
            .write_all(frame.as_bytes())
            .await
            .map_err(|_| "Cannot write MCP stdout")?;
        output
            .flush()
            .await
            .map_err(|_| "Cannot flush MCP stdout")?;
    }
}
