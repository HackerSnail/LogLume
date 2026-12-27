//! Stable input for local, line-oriented analysis. A modified editor supplies
//! its visible text. Unmodified files, including logs still being indexed,
//! use an independent sequential cursor over the captured disk version.

use crate::dto::IpcError;
use lumelog_core::doc::{DocFile, ReadSnapshot, RecordReader, MAX_TEXT_BYTES};
use lumelog_core::encoding::EncodingLabel;
use lumelog_core::error::CoreError;
use serde::Deserialize;
use std::fs::File;
use std::io::Cursor;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LineInput {
    pub revision: u64,
    pub encoding: String,
    pub text: Option<String>,
}

enum Reader {
    Disk(RecordReader<File>, ReadSnapshot),
    Editor(RecordReader<Cursor<String>>),
}

fn changed() -> IpcError {
    IpcError::new("io", "源文档或编码已变化，请重新运行")
}

fn read_error(e: CoreError) -> IpcError {
    match e {
        CoreError::Encoding(reason) => IpcError::new("invalid_argument", reason),
        CoreError::Io(e) if e.kind() == std::io::ErrorKind::InvalidData => changed(),
        _ => IpcError::new("io", format!("读取源文档失败：{e}")),
    }
}

pub struct DocLines {
    doc: Arc<Mutex<DocFile>>,
    path: PathBuf,
    revision: u64,
    encoding: EncodingLabel,
    reader: Reader,
    cancel: Option<Arc<AtomicBool>>,
    error: Option<IpcError>,
}

impl DocLines {
    pub fn capture(
        doc: Arc<Mutex<DocFile>>,
        input: Option<LineInput>,
        cancel: Option<Arc<AtomicBool>>,
    ) -> Result<Self, IpcError> {
        let d = doc.lock().map_err(|_| changed())?;
        if input.as_ref().is_some_and(|i| {
            i.revision != d.revision() || (i.text.is_none() && i.encoding != d.encoding().as_str())
        }) {
            return Err(changed());
        }
        let limit = MAX_TEXT_BYTES as usize;
        let reader = if let Some(text) = input.and_then(|i| i.text) {
            let size = text.len() as u64;
            Reader::Editor(
                RecordReader::new(Cursor::new(text), size, EncodingLabel::Utf8, 0, limit)
                    .map_err(read_error)?,
            )
        } else {
            if d.is_draft() {
                return Err(IpcError::new(
                    "invalid_argument",
                    "缺少草稿内容，请重新运行",
                ));
            }
            let source = d.read_snapshot().map_err(read_error)?;
            Reader::Disk(source.records(limit).map_err(read_error)?, source)
        };
        Ok(Self {
            doc: doc.clone(),
            path: d.path().to_owned(),
            encoding: d.encoding(),
            revision: d.revision(),
            reader,
            cancel,
            error: None,
        })
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn cancelled(&self) -> bool {
        self.cancel
            .as_ref()
            .is_some_and(|flag| flag.load(Ordering::Relaxed))
    }

    /// Iterator consumers such as a CAN decoder may drop malformed source
    /// rows. A real I/O error must never be treated as a successful EOF.
    pub fn finish(self) -> Result<(), IpcError> {
        if let Some(e) = self.error {
            return Err(e);
        }
        if let Reader::Disk(_, mut source) = self.reader {
            source.verify().map_err(read_error)?;
        }
        let d = self.doc.lock().map_err(|_| changed())?;
        if self.revision != d.revision() || self.encoding != d.encoding() || self.path != d.path() {
            return Err(changed());
        }
        Ok(())
    }
}

impl Iterator for DocLines {
    type Item = (u64, String);

    fn next(&mut self) -> Option<Self::Item> {
        if self.error.is_some() {
            return None;
        }
        let running = || {
            self.cancel
                .as_ref()
                .is_none_or(|flag| !flag.load(Ordering::Relaxed))
        };
        let next = match &mut self.reader {
            Reader::Disk(reader, _) => reader.next_line_while(running),
            Reader::Editor(reader) => reader.next_line_while(running),
        };
        match next {
            Ok(line) => line.map(|l| (l.number, l.body().to_owned())),
            Err(e) => {
                self.error = Some(read_error(e));
                None
            }
        }
    }
}

#[cfg(test)]
mod tests;
