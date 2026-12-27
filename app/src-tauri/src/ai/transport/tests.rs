use super::{Decoder, Pending, ERROR_BYTES, JSON_BYTES};
use crate::ai::*;
use futures_util::future::{AbortHandle, AbortRegistration};
use std::io::{Read, Write};
use std::net::TcpListener;
use std::sync::{Arc, Mutex, OnceLock};
use std::thread::JoinHandle;
use std::time::Duration;

/// Serialize these tests: they share the global tokio runtime.
fn guard() -> std::sync::MutexGuard<'static, ()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
        .lock()
        .unwrap_or_else(|e| e.into_inner())
}

fn cfg_for(base_url: &str) -> AiConfig {
    AiConfig {
        enabled: true,
        base_url: base_url.to_string(),
        model: "test-model".into(),
        api_key: String::new(),
        temperature: DEFAULT_TEMPERATURE,
    }
}

fn drain_headers(sock: &mut std::net::TcpStream) {
    let _ = sock.set_read_timeout(Some(Duration::from_secs(5)));
    let mut req = Vec::new();
    let mut b = [0u8; 1024];
    while !req.windows(4).any(|w| w == b"\r\n\r\n") {
        match sock.read(&mut b) {
            Ok(0) | Err(_) => break,
            Ok(n) => req.extend_from_slice(&b[..n]),
        }
    }
}

/// Accept one connection, or give up after a deadline so a broken client
/// fails the test instead of hanging the suite.
fn accept_one(listener: &TcpListener) -> Option<std::net::TcpStream> {
    listener.set_nonblocking(true).ok()?;
    let deadline = std::time::Instant::now() + Duration::from_secs(10);
    while std::time::Instant::now() < deadline {
        if let Ok((sock, _)) = listener.accept() {
            let _ = sock.set_nonblocking(false); // Windows inherits the flag
            return Some(sock);
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    None
}

/// One request → chunked SSE made of `parts` (body, delay before sending).
fn mock_sse(status: &'static str, parts: Vec<(&'static str, u64)>) -> (String, JoinHandle<()>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();
    let handle = std::thread::spawn(move || {
        let Some(mut sock) = accept_one(&listener) else {
            return;
        };
        drain_headers(&mut sock);
        let _ = write!(
            sock,
            "HTTP/1.1 {status}\r\nContent-Type: text/event-stream\r\n\
             Transfer-Encoding: chunked\r\nConnection: close\r\n\r\n"
        );
        let _ = sock.flush();
        for (body, delay) in parts {
            if delay > 0 {
                std::thread::sleep(Duration::from_millis(delay));
            }
            let _ = write!(sock, "{:x}\r\n", body.len());
            let _ = sock.write_all(body.as_bytes());
            let _ = sock.write_all(b"\r\n");
            let _ = sock.flush();
        }
        let _ = sock.write_all(b"0\r\n\r\n");
    });
    (format!("http://{addr}/v1"), handle)
}

/// One request → a plain (non-stream) response body.
fn mock_http(status: &'static str, body: impl Into<String>) -> (String, JoinHandle<()>) {
    let body = body.into();
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();
    let handle = std::thread::spawn(move || {
        let Some(mut sock) = accept_one(&listener) else {
            return;
        };
        drain_headers(&mut sock);
        let _ = write!(
            sock,
            "HTTP/1.1 {status}\r\nContent-Type: application/json\r\n\
             Content-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        );
    });
    (format!("http://{addr}/v1"), handle)
}

fn run(cfg: &AiConfig, cancel: AbortRegistration, sink: &(dyn Fn(AiStreamEvent) + Sync)) {
    tauri::async_runtime::block_on(transport::stream_chat(
        sink,
        cfg,
        7,
        vec![AiMessage {
            role: "user".into(),
            content: "解释这行日志".into(),
        }],
        DEFAULT_TEMPERATURE,
        cancel,
    ));
}

#[test]
fn streams_deltas_then_done_over_http() {
    let _g = guard();
    let (url, server) = mock_sse(
        "200 OK",
        vec![
            (
                "data: {\"choices\":[{\"delta\":{\"content\":\"你\"}}]}\n\n",
                0,
            ),
            (
                "data: {\"choices\":[{\"delta\":{\"content\":\"好\"}}]}\n\n",
                0,
            ),
            ("data: [DONE]\n\n", 0),
        ],
    );
    let events = Arc::new(Mutex::new(Vec::new()));
    let sink = {
        let events = events.clone();
        move |ev: AiStreamEvent| events.lock().unwrap().push(ev)
    };
    run(&cfg_for(&url), AbortHandle::new_pair().1, &sink);
    server.join().unwrap();
    let got = events.lock().unwrap();
    let text: String = got.iter().filter_map(|e| e.delta.clone()).collect();
    assert_eq!(text, "你好");
    assert_eq!(got.last().unwrap().kind, "done");
    assert!(got.iter().all(|e| e.req_id == 7));
}

#[test]
fn a_post_redirect_is_never_followed_even_on_the_same_loopback_server() {
    let _g = guard();
    let (url, server) = mock_http("307 Temporary Redirect\r\nLocation: /other", "");
    let events = Mutex::new(Vec::new());
    run(&cfg_for(&url), AbortHandle::new_pair().1, &|ev| {
        events.lock().unwrap().push(ev);
    });
    server.join().unwrap();
    let got = events.lock().unwrap();
    assert_eq!(got.len(), 1);
    assert_eq!(got[0].kind, "error");
    assert!(got[0].error.as_deref().unwrap().contains("307"));
}

#[test]
fn http_401_maps_to_ai_auth() {
    let _g = guard();
    let (url, server) = mock_http("401 Unauthorized", r#"{"error":{"message":"bad key"}}"#);
    let events = Arc::new(Mutex::new(Vec::new()));
    let sink = {
        let events = events.clone();
        move |ev: AiStreamEvent| events.lock().unwrap().push(ev)
    };
    run(&cfg_for(&url), AbortHandle::new_pair().1, &sink);
    server.join().unwrap();
    let got = events.lock().unwrap();
    assert_eq!(got.len(), 1);
    assert_eq!(got[0].kind, "error");
    assert_eq!(got[0].code.as_deref(), Some("ai_auth"));
    assert!(got[0].error.as_deref().unwrap().contains("bad key"));
}

#[test]
fn http_429_maps_to_rate_limited() {
    let _g = guard();
    let (url, server) = mock_http("429 Too Many Requests", r#"{"error":"slow down"}"#);
    let events = Arc::new(Mutex::new(Vec::new()));
    let sink = {
        let events = events.clone();
        move |ev: AiStreamEvent| events.lock().unwrap().push(ev)
    };
    run(&cfg_for(&url), AbortHandle::new_pair().1, &sink);
    server.join().unwrap();
    let got = events.lock().unwrap();
    assert_eq!(got.len(), 1);
    assert_eq!(got[0].kind, "error");
    assert_eq!(got[0].code.as_deref(), Some("ai_rate_limited"));
}

#[test]
fn cancel_after_first_delta_stops_the_stream() {
    let _g = guard();
    let (url, server) = mock_sse(
        "200 OK",
        vec![
            (
                "data: {\"choices\":[{\"delta\":{\"content\":\"a\"}}]}\n\n",
                0,
            ),
            (
                "data: {\"choices\":[{\"delta\":{\"content\":\"b\"}}]}\n\n",
                400,
            ),
        ],
    );
    let events = Arc::new(Mutex::new(Vec::new()));
    let (cancel, registration) = AbortHandle::new_pair();
    let sink = {
        let events = events.clone();
        let cancel = cancel.clone();
        move |ev: AiStreamEvent| {
            if ev.kind == "chunk" {
                cancel.abort(); // user pressed 停止
            }
            events.lock().unwrap().push(ev);
        }
    };
    run(&cfg_for(&url), registration, &sink);
    server.join().unwrap();
    let got = events.lock().unwrap();
    let text: String = got.iter().filter_map(|e| e.delta.clone()).collect();
    assert_eq!(text, "a"); // the delayed second delta never renders
    assert_eq!(got.last().unwrap().kind, "done");
}

#[test]
fn cancellation_wakes_pending_headers_body_and_error_reads_before_server_closes() {
    let _guard = guard();
    for prefix in [
        "",
        "HTTP/1.1 200 OK\r\nContent-Length: 1000\r\n\r\ndata: {\"choices\":[{\"delta\":{\"content\":\"ok\"}}]}\n\n",
        "HTTP/1.1 401 Unauthorized\r\nContent-Length: 1000\r\n\r\n{\"error\":",
    ] {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/v1", listener.local_addr().unwrap());
        let (release, done) = std::sync::mpsc::channel();
        let (pending, registration) = Pending::register(7).unwrap();
        assert!(Pending::register(7).is_err());
        let server = std::thread::spawn(move || {
            let mut sock = accept_one(&listener).expect("test connection");
            drain_headers(&mut sock);
            sock.write_all(prefix.as_bytes()).unwrap();
            sock.flush().unwrap();
            std::thread::sleep(Duration::from_millis(60));
            assert!(ai_chat_cancel(7));
            // The only way forward is a cancellation wakeup, never EOF.
            assert!(done.recv_timeout(Duration::from_secs(3)).is_ok());
        });
        let events = Mutex::new(Vec::new());
        run(&cfg_for(&url), registration, &|ev| events.lock().unwrap().push(ev));
        release.send(()).unwrap();
        server.join().unwrap();
        drop(pending);
        assert!(!ai_chat_cancel(7));
        let got = events.lock().unwrap();
        assert_eq!(got.last().unwrap().kind, "done");
        assert_eq!(got.iter().filter(|ev| ev.kind == "done" || ev.kind == "error").count(), 1);
    }
}

#[test]
fn cancellation_before_poll_never_connects_or_emits_a_delta() {
    let _g = guard();
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}/v1", listener.local_addr().unwrap());
    let (token, registration) = AbortHandle::new_pair();
    token.abort();
    let events = Mutex::new(Vec::new());
    run(&cfg_for(&url), registration, &|ev| {
        events.lock().unwrap().push(ev)
    });
    listener.set_nonblocking(true).unwrap();
    assert_eq!(
        listener.accept().unwrap_err().kind(),
        std::io::ErrorKind::WouldBlock
    );
    let events = events.lock().unwrap();
    assert_eq!(events.len(), 1);
    assert_eq!(events[0].kind, "done");
}

fn decode(parts: &[&[u8]]) -> (Vec<AiStreamEvent>, Result<(), IpcError>) {
    let events = Mutex::new(Vec::new());
    let (token, _) = AbortHandle::new_pair();
    let result = (|| {
        let sink = |ev| events.lock().unwrap().push(ev);
        let mut decoder = Decoder::new(&sink, 7, &token, "sample-secret");
        for part in parts {
            if decoder.push(part)? {
                return Ok(());
            }
        }
        decoder.eof()
    })();
    (events.into_inner().unwrap(), result)
}

#[test]
fn split_unicode_mime_independent_json_and_final_line_without_lf() {
    let plain = "\u{feff}{\n  \"choices\": [{\"message\":{\"content\":\"整条 🌟\"}}]\n}";
    let stream =
        "\u{feff}data: {\"choices\":[{\"delta\":{\"content\":\"整条 🌟\"}}]}\r\n\r\ndata: [DONE]";
    let final_reason =
        "data: {\"choices\":[{\"delta\":{\"content\":\"整条 🌟\"},\"finish_reason\":\"stop\"}]}";
    for body in [plain, stream, final_reason] {
        let chunks: Vec<_> = body.as_bytes().chunks(1).collect();
        let (events, result) = decode(&chunks);
        result.unwrap();
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].delta.as_deref(), Some("整条 🌟"));
    }
}

#[test]
fn a_broken_or_empty_stream_is_not_a_successful_turn() {
    let line = b"data: {\"choices\":[{\"delta\":{\"content\":\"partial\"}}]}\n\n";
    for last in [
        b"".as_slice(),
        b"data: {\"choices\":",
        b"data: \xff",
        b"data: {\"error\":\"bad\"}\n",
    ] {
        let (events, err) = decode(&[line, last]);
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].delta.as_deref(), Some("partial"));
        assert_eq!(err.unwrap_err().code, "ai_http");
    }
    for empty in [
        "data: [DONE]",
        "<html>not a completion</html>",
        ": ping\n\n",
    ] {
        assert!(decode(&[empty.as_bytes()]).1.is_err());
    }
    let error = b"data: {\"error\":{\"message\":\"sample-secret\"}}\n";
    assert!(!decode(&[error])
        .1
        .unwrap_err()
        .message
        .contains("sample-secret"));
}

#[test]
fn limits_lines_and_cumulative_output_including_reasoning() {
    let line = vec![b'x'; JSON_BYTES];
    assert!(decode(&[&line, b"x"])
        .1
        .unwrap_err()
        .message
        .contains("长度"));
    let one = format!(
        "data: {{\"choices\":[{{\"delta\":{{\"reasoning\":\"{}\"}}}}]}}\n",
        "x".repeat(500_000)
    );
    let (events, err) = decode(&[one.as_bytes(); 5]);
    assert!(err.unwrap_err().message.contains("2 MB"));
    assert_eq!(
        events
            .iter()
            .map(|e| e.delta.as_ref().unwrap().len())
            .sum::<usize>(),
        reply::MAX_BYTES
    );
}

#[test]
fn bounded_models_and_errors_keep_status_and_hide_echoed_keys() {
    let _guard = guard();
    for body in ["a".repeat(ERROR_BYTES + 1), "sample-secret".to_string()] {
        let (url, server) = mock_http("401 Unauthorized", body);
        let mut cfg = cfg_for(&url);
        cfg.api_key = "sample-secret".into();
        let err = tauri::async_runtime::block_on(transport::models(&cfg)).unwrap_err();
        server.join().unwrap();
        assert_eq!(err.code, "ai_auth");
        assert!(!err.message.contains("sample-secret"));
        assert!(err.message.len() < 150);
    }
    let (url, server) = mock_http("200 OK", "a".repeat(JSON_BYTES + 1));
    let err = tauri::async_runtime::block_on(transport::models(&cfg_for(&url))).unwrap_err();
    server.join().unwrap();
    assert!(err.message.contains("长度"));
    let (url, server) = mock_http(
        "200 OK",
        r#"{"data":[{"id":" B "},{"id":"B"},{"id":"a\nb"},{"id":"A"},{"id":""},{"id":"embed-4"}]}"#,
    );
    let models = tauri::async_runtime::block_on(transport::models(&cfg_for(&url))).unwrap();
    server.join().unwrap();
    assert_eq!(models, ["A", "B"]);
}
