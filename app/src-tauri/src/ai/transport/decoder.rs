//! Split on bytes, never decode half of a UTF-8 scalar. A partial line is
//! scanned just once, even if a peer sends it one byte at a time.
use super::{reply, too_long, AbortHandle, AiStreamEvent, IpcError, Sink, JSON_BYTES};
use crate::ai::{read_payload, SseOutcome};

pub(super) struct Decoder<'a> {
    emit: Sink<'a>,
    id: u64,
    cancel: &'a AbortHandle,
    key: &'a str,
    line: Vec<u8>,
    plain_json: bool,
    finished: bool,
    received: usize,
    content: String,
    reasoning: String,
}

impl<'a> Decoder<'a> {
    pub(super) fn new(emit: Sink<'a>, id: u64, cancel: &'a AbortHandle, key: &'a str) -> Self {
        Self {
            emit,
            id,
            cancel,
            key,
            line: Vec::new(),
            plain_json: false,
            finished: false,
            received: 0,
            content: String::new(),
            reasoning: String::new(),
        }
    }

    pub(super) fn push(&mut self, chunk: &[u8]) -> Result<bool, IpcError> {
        let result = self.consume(chunk);
        self.flush();
        result
    }

    fn consume(&mut self, chunk: &[u8]) -> Result<bool, IpcError> {
        for slice in chunk.split_inclusive(|&b| b == b'\n') {
            if self.cancel.is_aborted() {
                return Ok(true);
            }
            if slice.len() > JSON_BYTES - self.line.len() {
                return Err(too_long());
            }
            self.line.extend_from_slice(slice);
            if !self.plain_json && self.line.ends_with(b"\n") && self.process_line(false)? {
                return Ok(true);
            }
        }
        Ok(false)
    }

    pub(super) fn eof(&mut self) -> Result<(), IpcError> {
        if !self.line.is_empty() {
            let last = self.process_line(true);
            self.flush();
            if last? {
                return Ok(());
            }
        }
        if self.received == 0 {
            return Err(IpcError::new(
                "ai_http",
                "接口没有返回可读的回复，请检查模型和地址",
            ));
        }
        if !self.finished {
            return Err(IpcError::new(
                "ai_http",
                "连接在回复结束前关闭，仅显示已收到的部分",
            ));
        }
        Ok(())
    }

    fn process_line(&mut self, eof: bool) -> Result<bool, IpcError> {
        let line = std::str::from_utf8(&self.line)
            .map_err(|_| IpcError::new("ai_http", "回复不是有效的 UTF-8"))?
            .trim_start_matches('\u{feff}')
            .trim();
        // Some gateways return a whole message even when asked to stream.
        // Detect it from the body, since the MIME type can be incorrect.
        let payload = if self.plain_json || line.starts_with('{') {
            self.plain_json = true;
            if !eof {
                return Ok(false);
            }
            line
        } else if let Some(data) = line.strip_prefix("data:") {
            data.trim()
        } else {
            self.line.clear();
            return Ok(false);
        };
        let outcome = read_payload(payload, &mut self.finished);
        let secret = !self.key.is_empty() && payload.contains(self.key);
        self.line.clear();
        match outcome {
            SseOutcome::Done => {
                if self.received == 0 {
                    return Err(IpcError::new("ai_http", "接口未返回有效内容"));
                }
                return Ok(true);
            }
            SseOutcome::Delta { content, reasoning } => {
                let content = content.unwrap_or_default();
                let reasoning = reasoning.unwrap_or_default();
                self.received += content.len() + reasoning.len();
                if self.received > reply::MAX_BYTES {
                    return Err(IpcError::new(
                        "ai_http",
                        "回复与推理合计超过 2 MB，已停止接收",
                    ));
                }
                self.reasoning.push_str(&reasoning);
                self.content.push_str(&content);
                if self.content.len() + self.reasoning.len() >= 16 * 1024 {
                    self.flush();
                }
            }
            SseOutcome::Error { message, .. } => {
                let safe = if secret {
                    "错误正文包含凭据，已隐藏".to_string()
                } else {
                    message
                };
                return Err(IpcError::new("ai_http", safe));
            }
            SseOutcome::Ignore => {}
        }
        Ok(false)
    }

    fn flush(&mut self) {
        for (kind, pending) in [
            ("reasoning", &mut self.reasoning),
            ("chunk", &mut self.content),
        ] {
            if !pending.is_empty() && !self.cancel.is_aborted() {
                (self.emit)(AiStreamEvent::delta(self.id, kind, std::mem::take(pending)));
            }
        }
    }
}
