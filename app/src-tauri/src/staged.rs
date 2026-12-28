//! Two-step file publication for cancellable desktop exports. Never publish
//! a file until the originating webview has acknowledged completion.
use crate::dto::IpcError;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::time::Duration;

fn stopped() -> IpcError {
    IpcError::new("cancelled", "已停止导出或确认已过期，未写入目标文件")
}

// One desktop dock. Replacing a job on webview reload also releases an
// unacknowledged stage. Late callbacks cannot claim another job's file.
struct Job<T> {
    id: u64,
    cancel: Arc<AtomicBool>,
    pending: Option<T>,
    // Dropping this sender releases the cleanup thread immediately.
    expiry: Option<mpsc::Sender<()>>,
}

pub(crate) struct Staged<T>(Arc<Mutex<Option<Job<T>>>>);

impl<T> Default for Staged<T> {
    fn default() -> Self {
        Self(Arc::new(Mutex::new(None)))
    }
}

impl<T: Send + 'static> Staged<T> {
    pub fn start(&self, id: u64, cancel: Arc<AtomicBool>) -> Result<(), IpcError> {
        let mut slot = self.0.lock().map_err(|_| stopped())?;
        if slot.as_ref().is_some_and(|job| job.id >= id) {
            return Err(stopped());
        }
        if let Some(old) = slot.replace(Job {
            id,
            cancel,
            pending: None,
            expiry: None,
        }) {
            old.cancel.store(true, Ordering::Relaxed);
        }
        Ok(())
    }

    pub fn stage(&self, id: u64, pending: T) -> Result<(), IpcError> {
        let mut slot = self.0.lock().map_err(|_| stopped())?;
        let job = slot
            .as_mut()
            .filter(|j| j.id == id && !j.cancel.load(Ordering::Relaxed))
            .ok_or_else(stopped)?;
        // A webview crash can lose the acknowledgement. Avoid retaining a
        // multi-GB temporary file or a closed document until the next export.
        let (tx, rx) = mpsc::channel();
        let weak = Arc::downgrade(&self.0);
        std::thread::Builder::new()
            .name("export-expiry".into())
            .spawn(move || {
                if let Err(mpsc::RecvTimeoutError::Timeout) =
                    rx.recv_timeout(Duration::from_secs(60))
                {
                    if let Some(slot) = weak.upgrade() {
                        let _ = Staged(slot).take(id);
                    }
                }
            })
            .map_err(|e| IpcError::new("io", format!("创建导出确认计时器失败：{e}")))?;
        job.expiry = Some(tx);
        job.pending = Some(pending);
        Ok(())
    }

    pub fn take(&self, id: u64) -> Result<T, IpcError> {
        self.0
            .lock()
            .map_err(|_| stopped())?
            .take_if(|j| j.id == id)
            .filter(|j| !j.cancel.load(Ordering::Relaxed))
            .and_then(|j| j.pending)
            .ok_or_else(stopped)
    }
}
