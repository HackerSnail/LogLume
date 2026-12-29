//! Save path: line-ending detection/expansion, conflict + unmappable gates, and
//! an atomic write (temp file → fsync → rename), spec §4.4.
//!
//! `save_text` is a *pure* disk operation driven by the frontend's current
//! document text (CodeMirror keeps LF internally; EOL only matters at save
//! time). Two decisions gate the write and, per spec §4.4, must be confirmed
//! by the user before proceeding — both surface as errors so the UI can ask,
//! then retry with [`OverwritePolicy::Force`]:
//! - the file on disk changed since open (`CoreError::Conflict`),
//! - some characters are unrepresentable in the target encoding
//!   (`CoreError::Unmappable`).

use std::borrow::Cow;
use std::collections::HashSet;
use std::fs;
use std::hash::{BuildHasher, Hash, Hasher, RandomState};
use std::io::Write;
use std::path::{Path, PathBuf};
#[cfg(test)]
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::LazyLock;
use std::time::SystemTime;

use crate::doc::file::DocFile;
use crate::doc::OutputTarget;
use crate::encoding::{encode_all, encode_tracking, EncodingLabel};
use crate::error::CoreError;

/// Dominant line-ending style of a document.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum EolStyle {
    Lf,
    Crlf,
    /// Both styles present; on save treated as [`EolStyle::Crlf`] (spec §4.4
    /// one-click normalize), while still reported so the status bar can prompt.
    Mixed,
}

/// How to treat a save when the on-disk file is not what we loaded.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OverwritePolicy {
    /// Refuse to overwrite on conflict / unmappable and return an error so the
    /// UI can confirm with the user (spec §4.4 "确认后执行").
    SafetyConfirm,
    /// The user already confirmed — write regardless of conflict / unmappable.
    ///
    /// v1 uses one knob for both pre-write confirmations (the plan pins a single
    /// `overwrite_policy` field). Because the two gates are coupled, `save_text`
    /// computes the unmappable count *before* the conflict gate and returns it
    /// inside `CoreError::Conflict`, so the UI can fold both into ONE *informed*
    /// confirmation — the user is told exactly what a forced overwrite costs (the
    /// external change *and* how many characters become `?`) before consenting.
    /// `Force` therefore means "the user accepted every gate `SafetyConfirm`
    /// would raise, with full knowledge of each"; it must never be the default.
    Force,
}

/// Save parameters. `path: None` means overwrite the document's original path.
pub struct SaveOptions {
    pub path: Option<PathBuf>,
    pub encoding: EncodingLabel,
    /// Line-ending style to write with. `Mixed` is written as CRLF.
    pub eol: EolStyle,
    pub overwrite_policy: OverwritePolicy,
}

/// Outcome of a completed write.
#[derive(Debug)]
pub struct SaveReport {
    /// Characters that could not be represented in the target encoding, each
    /// written as a single `?` placeholder (`encode_all`; spec §4.4 confirm flow).
    pub replace_count: usize,
    /// True when a conflict was detected but `Force` overrode it.
    pub conflict: bool,
}

/// Detect the dominant line-ending style of `text`.
///
/// Both `CRLF` and lone `LF` present → [`EolStyle::Mixed`]; only one → that
/// style; no newline at all → [`EolStyle::Lf`] (a safe default for writing).
///
/// A lone `\r` (CR-only line ending) is treated as content, not a break, and so
/// never drives detection — an accepted v1 simplification (the plan's `detect_eol`
/// contract only counts CRLF vs LF); such files normalize to `Lf` on save.
pub fn detect_eol(text: &str) -> EolStyle {
    let b = text.as_bytes();
    let (mut crlf, mut lf) = (0usize, 0usize);
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'\r' && i + 1 < b.len() && b[i + 1] == b'\n' {
            crlf += 1;
            i += 2;
        } else if b[i] == b'\n' {
            lf += 1;
            i += 1;
        } else {
            i += 1;
        }
    }
    match (crlf > 0, lf > 0) {
        (true, true) => EolStyle::Mixed,
        (true, false) => EolStyle::Crlf,
        (false, true) => EolStyle::Lf,
        (false, false) => EolStyle::Lf,
    }
}

/// Normalize CR, LF and CRLF in one buffer. The editor already supplies LF,
/// so the common LF save borrows the original text and allocates nothing.
fn apply_eol(text: &str, eol: EolStyle) -> Cow<'_, str> {
    let crlf = eol != EolStyle::Lf;
    let bytes = text.as_bytes();
    if memchr::memchr(b'\r', bytes).is_none() {
        if !crlf || memchr::memchr(b'\n', bytes).is_none() {
            return Cow::Borrowed(text);
        }
        return Cow::Owned(text.replace('\n', "\r\n"));
    }
    let mut result = String::with_capacity(text.len());
    let mut start = 0;
    for pos in memchr::memchr2_iter(b'\r', b'\n', bytes) {
        if pos < start {
            continue;
        }
        result.push_str(&text[start..pos]);
        result.push_str(if crlf { "\r\n" } else { "\n" });
        start = pos + 1;
        if bytes[pos] == b'\r' && bytes.get(start) == Some(&b'\n') {
            start += 1;
        }
    }
    result.push_str(&text[start..]);
    Cow::Owned(result)
}

/// Current on-disk `(size, mtime)` for `path`, or `None` if it is absent.
fn disk_state(path: &Path) -> Option<(u64, SystemTime)> {
    let m = fs::metadata(path).ok()?;
    Some((m.len(), m.modified().ok()?))
}

/// Whether `a` and `b` name the same existing file. Lexical equality is not
/// enough: on case-insensitive or link/alias-heavy filesystems a Save-As path
/// can be a different spelling of the file we loaded, and treating it as "a new
/// path" would silently skip the conflict check. Canonicalizing both (when they
/// exist) collapses those spellings; if either is absent we fall back to the
/// lexical comparison (a brand-new destination is genuinely not the original).
fn same_file(a: &Path, b: &Path) -> bool {
    match (fs::canonicalize(a), fs::canonicalize(b)) {
        (Ok(x), Ok(y)) => x == y,
        _ => a == b,
    }
}

/// Encode + write `text` to `opts`' target. Returns [`CoreError::Conflict`] or
/// [`CoreError::Unmappable`] (before touching the disk) when the policy requires
/// confirmation; `Force` proceeds through both. On a successful *in-place* save
/// the doc's handle and line index are rebuilt from the bytes just written, so
/// later `chunk_at`/search calls reflect the saved content (not stale pre-save
/// data). A Save-As to another path leaves `doc` bound to its original file.
pub fn save_text(
    doc: &mut DocFile,
    text: &str,
    opts: &SaveOptions,
    disk_meta: (u64, SystemTime),
) -> Result<SaveReport, CoreError> {
    save_text_at_revision(doc, text, opts, disk_meta, None)
}

/// Asynchronous clients pass the revision whose text they actually displayed.
/// A reload may have advanced the backend while the user kept editing. Even if
/// disk metadata now agrees with that new backend state, confirmation is due.
pub fn save_text_at_revision(
    doc: &mut DocFile,
    text: &str,
    opts: &SaveOptions,
    disk_meta: (u64, SystemTime),
    expected_revision: Option<u64>,
) -> Result<SaveReport, CoreError> {
    save_inner(
        doc,
        text,
        opts,
        disk_meta,
        expected_revision,
        SaveMode::Direct,
    )
    .map_err(|failure| failure.error)
}

/// Only a pre-write prompt can be retried. A race during publication, or a
/// changed request on retry, instead requires a fresh save.
#[derive(Debug)]
pub struct SaveFailure {
    pub error: CoreError,
    pub confirmation: Option<String>,
    pub loss: Option<SaveLoss>,
}

#[derive(Debug)]
pub struct SaveLoss {
    pub count: usize,
    /// Distinct scalars in order of appearance. This stays compact even for
    /// millions of repetitions of one emoji. The editor already owns the text.
    pub characters: String,
    pub utf8_confirmation: String,
}

impl From<CoreError> for SaveFailure {
    fn from(error: CoreError) -> Self {
        Self {
            error,
            confirmation: None,
            loss: None,
        }
    }
}

enum SaveMode<'a> {
    Direct,
    Interactive(Option<&'a str>),
}

/// Bind an interactive Force retry to the exact request and destination seen
/// by the initial SafetyConfirm attempt. This process-local change detector is
/// not a permission check. No open write handles outlive a save attempt.
pub fn save_text_interactive(
    doc: &mut DocFile,
    text: &str,
    opts: &SaveOptions,
    expected_revision: Option<u64>,
    confirmation: Option<&str>,
) -> Result<SaveReport, SaveFailure> {
    if (opts.overwrite_policy == OverwritePolicy::Force) != confirmation.is_some() {
        return Err(CoreError::SaveChanged.into());
    }
    save_inner(
        doc,
        text,
        opts,
        doc.disk_meta(),
        expected_revision,
        SaveMode::Interactive(confirmation),
    )
}

fn save_inner(
    doc: &mut DocFile,
    text: &str,
    opts: &SaveOptions,
    disk_meta: (u64, SystemTime),
    expected_revision: Option<u64>,
    mode: SaveMode<'_>,
) -> Result<SaveReport, SaveFailure> {
    let target = opts
        .path
        .clone()
        .unwrap_or_else(|| doc.path().to_path_buf());

    // Conflict is only meaningful when overwriting the file we loaded; a Save-As
    // to a fresh path has nothing to conflict with.
    let overwriting_original = match opts.path.as_ref() {
        None => true,
        Some(p) => same_file(p, doc.path()),
    };
    // Write through symlinks and land the temp file in the real target's
    // directory (rename must stay on the same volume to be atomic).
    let real_target = fs::canonicalize(&target).unwrap_or_else(|_| target.clone());
    // A hard link names the same original bytes, but atomic replacement
    // detaches that alias. Check its baseline without retargeting the source.
    let shares_original =
        overwriting_original || same_file::is_same_file(doc.path(), &real_target).unwrap_or(false);
    let mut output = OutputTarget::prepare_save(&real_target).map_err(map_write_error)?;
    let current = output.disk_meta();
    let conflict = shares_original
        && (expected_revision.is_some_and(|r| r != doc.revision())
            || current != Some(disk_meta)
            || !output.matches_source(doc).map_err(CoreError::from)?);

    // Encode *before* the conflict gate so a conflict response can also report
    // the unmappable consequence of forcing. `encode_all` is pure (no disk side
    // effect), so this does not weaken the "leave the disk untouched until
    // confirmed" guarantee. The plan pins one `overwrite_policy` knob, so the UI
    // folds both gates into a single informed confirmation instead of two.
    let with_eol = apply_eol(text, opts.eol);
    let mut characters = String::new();
    let enc = if matches!(mode, SaveMode::Interactive(None)) {
        let mut seen = HashSet::new();
        encode_tracking(opts.encoding, &with_eol, |c| {
            if seen.insert(c) {
                characters.push(c);
            }
        })
    } else {
        encode_all(opts.encoding, &with_eol)
    };
    drop(with_eol);

    let reason = if conflict {
        Some(CoreError::Conflict {
            disk: current.unwrap_or((0, SystemTime::UNIX_EPOCH)),
            unmappable: enc.replace_count,
        })
    } else if enc.replace_count > 0 {
        Some(CoreError::Unmappable(enc.replace_count))
    } else {
        None
    };
    if let SaveMode::Interactive(previous) = mode {
        if reason.is_some() || previous.is_some() {
            static STATE: LazyLock<RandomState> = LazyLock::new(RandomState::new);
            let mut hash = STATE.build_hasher();
            doc.revision().hash(&mut hash);
            doc.encoding().as_str().hash(&mut hash);
            doc.bom_len().hash(&mut hash);
            expected_revision.hash(&mut hash);
            target.hash(&mut hash);
            real_target.hash(&mut hash);
            opts.eol.hash(&mut hash);
            text.hash(&mut hash);
            conflict.hash(&mut hash);
            output
                .track_contents()
                .map_err(map_write_error)?
                .hash(&mut hash);
            // An explicit lossless alternative must protect the very same
            // destination, including when the original prompt was Save As.
            let version = |encoding: EncodingLabel| {
                let mut specific = hash.clone();
                encoding.as_str().hash(&mut specific);
                format!("{:016x}", specific.finish())
            };
            if let Some(expected) = previous {
                if expected != version(opts.encoding) {
                    return Err(CoreError::SaveChanged.into());
                }
            } else if let Some(error) = reason {
                return Err(SaveFailure {
                    error,
                    confirmation: Some(version(opts.encoding)),
                    loss: (enc.replace_count > 0).then(|| SaveLoss {
                        count: enc.replace_count,
                        characters,
                        utf8_confirmation: version(EncodingLabel::Utf8),
                    }),
                });
            }
        }
    } else if opts.overwrite_policy == OverwritePolicy::SafetyConfirm {
        if let Some(error) = reason {
            return Err(error.into());
        }
    }

    // A UTF-16 conversion defaults to a BOM. An existing UTF-16 stream may
    // intentionally have none, so preserve its actual representation.
    let skip = if matches!(
        opts.encoding,
        EncodingLabel::Utf16Le | EncodingLabel::Utf16Be
    ) && opts.encoding == doc.encoding()
        && doc.bom_len() == 0
    {
        2
    } else {
        0
    };
    let mut file = output.stage().map_err(map_write_error)?;
    file.write_all(&enc.bytes[skip..])
        .map_err(map_write_error)?;
    if let Err(err) = output.publish(file) {
        if err.kind() == std::io::ErrorKind::AlreadyExists {
            if matches!(mode, SaveMode::Interactive(_)) {
                return Err(CoreError::SaveChanged.into());
            }
            return Err(CoreError::Conflict {
                disk: disk_state(&real_target).unwrap_or((0, SystemTime::UNIX_EPOCH)),
                unmappable: enc.replace_count,
            }
            .into());
        }
        if is_locked(&real_target, &err) {
            return Err(CoreError::Locked.into());
        }
        return Err(map_write_error(err).into());
    }

    // Rebind the doc only when we replaced the very file it reads. A Save-As
    // must not repoint `doc`'s size/mtime/index at a different file (that would
    // poison the next conflict baseline). `reload_after_save` recomputes the
    // applied EOL from the real bytes, so `Mixed` correctly settles to `Crlf`.
    if overwriting_original {
        doc.reload_after_save(opts.encoding)?;
    }

    Ok(SaveReport {
        replace_count: enc.replace_count,
        conflict,
    })
}

fn map_write_error(err: std::io::Error) -> CoreError {
    #[cfg(windows)]
    if err.raw_os_error() == Some(32) {
        return CoreError::Locked;
    }
    if err.kind() == std::io::ErrorKind::PermissionDenied {
        CoreError::PermissionDenied
    } else {
        CoreError::Io(err)
    }
}

/// Whether a failed rename means "the destination is held by another process",
/// so the UI should suggest saving elsewhere. On Windows a rename over a file
/// another handle has open fails with ERROR_ACCESS_DENIED (5) or
/// ERROR_SHARING_VIOLATION (32). ERROR_ACCESS_DENIED is ambiguous: it also
/// covers a read-only target (E23), so only call it a lock when the target is
/// not read-only. On unix a `PermissionDenied` is a genuine permissions problem
/// (read-only file / unwritable dir), never a lock.
fn is_locked(target: &Path, e: &std::io::Error) -> bool {
    #[cfg(windows)]
    {
        match e.raw_os_error() {
            Some(32) => true,
            Some(5) => !target_is_readonly(target),
            _ => false,
        }
    }
    #[cfg(not(windows))]
    {
        let _ = (target, e);
        false
    }
}

#[cfg(windows)]
/// True when the target carries the Windows read-only attribute (or otherwise
/// reports read-only permissions). Missing metadata is treated as "not
/// read-only" so a vanished target keeps the lock-or-io classification.
fn target_is_readonly(path: &Path) -> bool {
    fs::metadata(path)
        .map(|m| m.permissions().readonly())
        .unwrap_or(false)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::encoding::decode_all;

    fn write_tmp(bytes: &[u8]) -> PathBuf {
        // Each call gets its own directory so parallel tests never observe each
        // other's intermediate `.lumelogtmp` files when scanning for strays.
        static COUNTER: AtomicUsize = AtomicUsize::new(0);
        let id = COUNTER.fetch_add(1, Ordering::Relaxed);
        let mut dir = std::env::temp_dir();
        dir.push(format!("lumelog_save_{}_{id}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let p = dir.join("doc.log");
        fs::write(&p, bytes).unwrap();
        p
    }

    fn parent(path: &Path) -> &Path {
        path.parent().expect("test files live in a directory")
    }

    /// Names of leftover `*.lumelogtmp` files in `dir` (atomic-write litter).
    fn stray_tmps(dir: &Path) -> Vec<String> {
        fs::read_dir(dir)
            .map(|rd| {
                rd.filter_map(|e| e.ok())
                    .map(|e| e.file_name().to_string_lossy().into_owned())
                    .filter(|n| n.ends_with(".lumelogtmp"))
                    .collect()
            })
            .unwrap_or_default()
    }

    fn opts(path: Option<PathBuf>, encoding: EncodingLabel, eol: EolStyle) -> SaveOptions {
        SaveOptions {
            path,
            encoding,
            eol,
            overwrite_policy: OverwritePolicy::SafetyConfirm,
        }
    }

    #[test]
    fn normalized_input_borrows_and_mixed_input_matches_canonical_eols() {
        assert!(matches!(
            apply_eol("温度\nabc\n", EolStyle::Lf),
            Cow::Borrowed(_)
        ));
        assert!(matches!(
            apply_eol("single line", EolStyle::Crlf),
            Cow::Borrowed(_)
        ));
        for left in ["", "\r", "\n", "\r\n", "\n\r", "\r\r", "中\r\n尾"] {
            for right in ["", "\r", "\n", "\r\n", "\r\r\n", "🚘\n\r"] {
                let text = format!("{left}{right}");
                let lf = text.replace("\r\n", "\n").replace('\r', "\n");
                assert_eq!(apply_eol(&text, EolStyle::Lf), lf);
                for eol in [EolStyle::Crlf, EolStyle::Mixed] {
                    assert_eq!(apply_eol(&text, eol), lf.replace('\n', "\r\n"));
                }
            }
        }
    }

    #[test]
    fn detect_eol_cases() {
        assert_eq!(detect_eol("a\r\nb\r\n"), EolStyle::Crlf);
        assert_eq!(detect_eol("a\nb\nc"), EolStyle::Lf);
        assert_eq!(detect_eol("a\r\nb\nc"), EolStyle::Mixed);
        assert_eq!(detect_eol("no newline"), EolStyle::Lf);
    }

    #[test]
    fn save_roundtrip_gbk_crlf() {
        // Review Focus 3: a Chinese document saved as GBK + CRLF must re-decode
        // to the same text with every line ending in \r\n.
        let p = write_tmp(b"x\n");
        let mut doc = DocFile::open(&p, 1 << 20).unwrap();
        let text = "台架1\n数据2\n";
        let meta = doc.disk_meta();
        let rep = save_text(&mut doc, text, &opts(None, EncodingLabel::Gbk, EolStyle::Crlf), meta).unwrap();
        assert_eq!(rep.replace_count, 0, "all chars representable in GBK");
        assert!(!rep.conflict);

        let saved = fs::read(&p).unwrap();
        let dec = decode_all(EncodingLabel::Gbk, &saved);
        assert_eq!(dec.invalid_count, 0);
        assert_eq!(dec.text, "台架1\r\n数据2\r\n", "each line expanded to CRLF");
        fs::remove_file(&p).ok();
    }

    #[test]
    fn watcher_reload_cannot_approve_an_older_edit_buffer() {
        let p = write_tmp(b"old");
        let mut doc = DocFile::open(&p, 1024).unwrap();
        let shown = doc.revision();
        fs::write(&p, "new disk contents").unwrap();
        doc = DocFile::open(&p, 1024).unwrap();
        let latest = doc.disk_meta();
        let mut options = opts(None, EncodingLabel::Gbk, EolStyle::Lf);
        let err = save_text_at_revision(&mut doc, "my edit🚛", &options, latest, Some(shown)).unwrap_err();
        assert!(matches!(err, CoreError::Conflict { unmappable: 1, .. }));
        assert_eq!(fs::read(&p).unwrap(), b"new disk contents");
        let before = doc.revision();
        options.overwrite_policy = OverwritePolicy::Force;
        let report = save_text_at_revision(&mut doc, "mine", &options, latest, Some(shown)).unwrap();
        assert!(report.conflict);
        assert_ne!(doc.revision(), before);
        assert_eq!(fs::read(&p).unwrap(), b"mine");
        fs::remove_file(p).unwrap();
    }

    #[test]
    fn ordinary_save_keeps_a_middle_edit_with_restored_time_and_identical_edges() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("note.txt");
        let mut bytes = vec![b'a'; 300_017];
        fs::write(&path, &bytes).unwrap();
        let mut doc = DocFile::open_deferred(&path, u64::MAX).unwrap();
        while !doc.index_step(13_117).unwrap().done {}
        let meta = doc.disk_meta();
        let rev = Some(doc.revision());
        bytes[150_001] = b'b';
        fs::write(&path, &bytes).unwrap();
        fs::File::options()
            .write(true)
            .open(&path)
            .unwrap()
            .set_modified(meta.1)
            .unwrap();
        assert_eq!(disk_state(&path), Some(meta));

        let mut options = opts(None, EncodingLabel::Utf8, EolStyle::Lf);
        let failure = save_text_interactive(&mut doc, "local", &options, rev, None).unwrap_err();
        assert!(matches!(failure.error, CoreError::Conflict { unmappable: 0, .. }));
        assert_eq!(fs::read(&path).unwrap(), bytes);
        assert_eq!(Some(doc.revision()), rev);
        assert!(stray_tmps(dir.path()).is_empty());

        options.overwrite_policy = OverwritePolicy::Force;
        let saved = save_text_interactive(
            &mut doc,
            "local",
            &options,
            rev,
            failure.confirmation.as_deref(),
        )
        .unwrap();
        assert!(saved.conflict);
        assert_eq!(fs::read(&path).unwrap(), b"local");
    }

    #[test]
    fn original_digest_survives_reinterpretation_but_updates_on_append_and_save() {
        use crate::doc::AppendOutcome;
        use std::io::{Seek, SeekFrom};

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("odd.log");
        let bytes = encode_all(EncodingLabel::Utf16Le, &"测试\n".repeat(1024)).bytes;
        fs::write(&path, &bytes[..bytes.len() - 1]).unwrap();
        let mut doc = DocFile::open_deferred(&path, u64::MAX).unwrap();
        doc.set_encoding(EncodingLabel::Utf16Le).unwrap();
        assert!(!doc.index_step(17).unwrap().done);
        assert!(doc.indexed_digest().is_none());
        while !doc.index_step(129).unwrap().done {}
        fs::OpenOptions::new()
            .append(true)
            .open(&path)
            .unwrap()
            .write_all(&bytes[bytes.len() - 1..])
            .unwrap();
        assert!(matches!(doc.try_append().unwrap(), AppendOutcome::Appended { .. }));

        let mut options = opts(None, EncodingLabel::Utf16Le, EolStyle::Lf);
        let text = "重新保存\n".repeat(1024);
        let meta = doc.disk_meta();
        let saved = save_text(&mut doc, &text, &options, meta).unwrap();
        assert!(!saved.conflict);
        let meta = doc.disk_meta();
        let before = doc.indexed_digest().unwrap();
        let mut file = fs::File::options().write(true).open(&path).unwrap();
        file.seek(SeekFrom::Start(3000)).unwrap();
        file.write_all(b"XX").unwrap();
        file.set_modified(meta.1).unwrap();
        drop(file);
        doc.set_encoding(EncodingLabel::Utf8).unwrap();
        doc.set_encoding(EncodingLabel::Utf16Le).unwrap();
        assert_eq!(doc.indexed_digest(), Some(before));

        let alias = dir.path().join("alias.log");
        fs::hard_link(&path, &alias).unwrap();
        options.path = Some(alias.clone());
        let external = fs::read(&alias).unwrap();
        assert!(matches!(
            save_text(&mut doc, "local", &options, meta),
            Err(CoreError::Conflict { .. })
        ));
        assert_eq!(fs::read(&alias).unwrap(), external);
        assert_eq!(fs::read(&path).unwrap(), external);
        assert!(same_file::is_same_file(&alias, &path).unwrap());
    }

    #[test]
    fn unindexed_source_is_not_assumed_safe_and_new_save_as_is_independent() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("source");
        fs::write(&path, vec![b'a'; 2048]).unwrap();
        let mut doc = DocFile::open_deferred(&path, u64::MAX).unwrap();
        let meta = doc.disk_meta();
        let mut options = opts(None, EncodingLabel::Utf8, EolStyle::Lf);
        assert!(matches!(
            save_text(&mut doc, "local", &options, meta),
            Err(CoreError::Conflict { .. })
        ));
        let copy = dir.path().join("copy");
        options.path = Some(copy.clone());
        save_text(&mut doc, "local", &options, meta).unwrap();
        assert_eq!(fs::read(copy).unwrap(), b"local");
        assert_eq!(fs::read(&path).unwrap(), vec![b'a'; 2048]);
        assert_eq!(doc.path(), path);
        assert!(doc.index_step(2048).unwrap().done);
        options.path = None;
        save_text(&mut doc, "ok", &options, meta).unwrap();
        assert_eq!(fs::read(path).unwrap(), b"ok");
    }

    #[test]
    fn retry_rechecks_contents_even_when_size_time_and_edges_match() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("device.log");
        fs::write(&path, "original").unwrap();
        let mut doc = DocFile::open(&path, u64::MAX).unwrap();
        let rev = Some(doc.revision());
        let mut opt = opts(None, EncodingLabel::Utf8, EolStyle::Lf);
        let mut data = vec![b'A'; 300_000];
        fs::write(&path, &data).unwrap();
        let err = save_text_interactive(&mut doc, "mine", &opt, rev, None).unwrap_err();
        assert!(matches!(err.error, CoreError::Conflict { .. }));
        let first = err.confirmation.unwrap();
        let time = fs::metadata(&path).unwrap().modified().unwrap();
        data[150_000] = b'B';
        fs::write(&path, &data).unwrap();
        fs::File::options()
            .write(true)
            .open(&path)
            .unwrap()
            .set_modified(time)
            .unwrap();
        opt.overwrite_policy = OverwritePolicy::Force;
        let err = save_text_interactive(&mut doc, "mine", &opt, rev, Some(&first)).unwrap_err();
        assert!(matches!(err.error, CoreError::SaveChanged));
        assert!(err.confirmation.is_none());
        assert_eq!(fs::read(&path).unwrap(), data);
        assert_eq!(Some(doc.revision()), rev);
        opt.overwrite_policy = OverwritePolicy::SafetyConfirm;
        let next = save_text_interactive(&mut doc, "mine", &opt, rev, None).unwrap_err();
        assert_ne!(next.confirmation.as_deref(), Some(first.as_str()));
        opt.overwrite_policy = OverwritePolicy::Force;
        let saved =
            save_text_interactive(&mut doc, "mine", &opt, rev, next.confirmation.as_deref())
                .unwrap();
        assert!(saved.conflict);
        assert_eq!(fs::read(&path).unwrap(), b"mine");
    }

    #[test]
    fn lossy_prompt_is_bound_to_document_encoding_text_destination_and_absence() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("copy.txt");
        let mut doc = DocFile::draft("🚘", 1024).unwrap();
        let rev = Some(doc.revision());
        let mut opt = opts(Some(path.clone()), EncodingLabel::Gbk, EolStyle::Lf);
        let err = save_text_interactive(&mut doc, "🚘", &opt, rev, None).unwrap_err();
        assert!(matches!(err.error, CoreError::Unmappable(1)));
        let version = err.confirmation.unwrap();
        let yes = Some(version.as_str());
        opt.overwrite_policy = OverwritePolicy::Force;
        let mut reject = |opt: &SaveOptions, text: &str, expected, token: Option<&str>| {
            let err = save_text_interactive(&mut doc, text, opt, expected, token).unwrap_err();
            assert!(matches!(err.error, CoreError::SaveChanged));
            assert!(err.confirmation.is_none());
        };
        reject(&opt, "🚘", rev, None);
        reject(&opt, "🚘", rev, Some("invalid"));
        reject(&opt, "🚗", rev, yes);
        reject(&opt, "🚘", None, yes);
        opt.eol = EolStyle::Crlf;
        reject(&opt, "🚘", rev, yes);
        opt.eol = EolStyle::Lf;
        opt.encoding = EncodingLabel::Utf8;
        reject(&opt, "🚘", rev, yes);
        opt.encoding = EncodingLabel::Gbk;
        opt.path = Some(dir.path().join("other.txt"));
        reject(&opt, "🚘", rev, yes);
        opt.path = Some(path.clone());
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 0);
        fs::write(&path, "new owner").unwrap();
        reject(&opt, "🚘", rev, yes);
        assert_eq!(fs::read(&path).unwrap(), b"new owner");
        assert!(doc.is_draft());
    }

    #[test]
    fn utf8_alternative_preserves_all_scalars_but_rechecks_the_target() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("existing.txt");
        let mut doc = DocFile::draft("", 1024).unwrap();
        let text = "台架🚘\n💧🚘";
        let mut opt = opts(Some(path.clone()), EncodingLabel::Gbk, EolStyle::Crlf);
        fs::write(&path, "original").unwrap();
        let prompt = save_text_interactive(&mut doc, text, &opt, None, None).unwrap_err();
        let loss = prompt.loss.unwrap();
        assert_eq!(loss.count, 3);
        assert_eq!(loss.characters, "🚘💧");
        let version = Some(loss.utf8_confirmation.as_str());
        opt.overwrite_policy = OverwritePolicy::Force;
        opt.encoding = EncodingLabel::Utf8;
        fs::write(&path, "changed!").unwrap();
        let err = save_text_interactive(&mut doc, text, &opt, None, version).unwrap_err();
        assert!(matches!(err.error, CoreError::SaveChanged));
        assert_eq!(fs::read(&path).unwrap(), b"changed!");
        opt.overwrite_policy = OverwritePolicy::SafetyConfirm;
        opt.encoding = EncodingLabel::Gbk;
        let loss = save_text_interactive(&mut doc, text, &opt, None, None)
            .unwrap_err()
            .loss
            .unwrap();
        opt.encoding = EncodingLabel::Utf8;
        opt.overwrite_policy = OverwritePolicy::Force;
        let save = save_text_interactive(&mut doc, text, &opt, None, Some(&loss.utf8_confirmation))
            .unwrap();
        assert_eq!(save.replace_count, 0);
        assert!(!save.conflict);
        assert_eq!(fs::read_to_string(&path).unwrap(), "台架🚘\r\n💧🚘");
    }

    #[test]
    fn failed_confirmation_cannot_replace_a_recreated_file_or_a_new_document() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("device.log");
        fs::write(&path, "old").unwrap();
        let mut doc = DocFile::open(&path, 1024).unwrap();
        let rev = Some(doc.revision());
        fs::write(&path, "other").unwrap();
        let mut opt = opts(None, EncodingLabel::Utf8, EolStyle::Lf);
        let prompt = save_text_interactive(&mut doc, "mine", &opt, rev, None).unwrap_err();
        opt.overwrite_policy = OverwritePolicy::Force;
        let version = prompt.confirmation.as_deref();
        let stale = |doc: &mut DocFile| {
            let err = save_text_interactive(doc, "mine", &opt, rev, version).unwrap_err();
            assert!(matches!(err.error, CoreError::SaveChanged));
        };
        stale(&mut DocFile::open(&path, 1024).unwrap());
        let time = fs::metadata(&path).unwrap().modified().unwrap();
        fs::rename(&path, dir.path().join("renamed.log")).unwrap();
        stale(&mut doc);
        assert!(!path.exists());
        fs::write(&path, "other").unwrap();
        fs::File::options()
            .write(true)
            .open(&path)
            .unwrap()
            .set_modified(time)
            .unwrap();
        stale(&mut doc);
        assert_eq!(fs::read(&path).unwrap(), b"other");
    }

    #[test]
    fn conflict_blocks_save_without_force() {
        let p = write_tmp(b"original\n");
        let mut doc = DocFile::open(&p, 1 << 20).unwrap();
        let stale = doc.disk_meta();
        // External process rewrites the file after we opened it.
        fs::write(&p, b"changed by someone else and longer\n").unwrap();

        let err = save_text(&mut doc, "mine\n", &opts(None, EncodingLabel::Utf8, EolStyle::Lf), stale)
            .unwrap_err();
        assert!(matches!(err, CoreError::Conflict { .. }), "got {err:?}");
        assert_eq!(fs::read(&p).unwrap(), b"changed by someone else and longer\n", "not overwritten");

        // Force overrides the conflict and reports it.
        let mut force = opts(None, EncodingLabel::Utf8, EolStyle::Lf);
        force.overwrite_policy = OverwritePolicy::Force;
        let rep = save_text(&mut doc, "mine\n", &force, stale).unwrap();
        assert!(rep.conflict, "Force proceeds but flags the conflict");
        assert_eq!(fs::read(&p).unwrap(), b"mine\n");
        fs::remove_file(&p).ok();
    }

    #[test]
    fn unmappable_reports_count_before_write() {
        let p = write_tmp(b"seed\n");
        let mut doc = DocFile::open(&p, 1 << 20).unwrap();
        let before = fs::read(&p).unwrap();
        let meta = doc.disk_meta();
        let err = save_text(
            &mut doc,
            "ok💩\n",
            &opts(None, EncodingLabel::Gbk, EolStyle::Lf),
            meta,
        )
        .unwrap_err();
        assert!(matches!(err, CoreError::Unmappable(1)), "got {err:?}");
        assert_eq!(fs::read(&p).unwrap(), before, "disk untouched on unmappable");
        assert!(stray_tmps(parent(&p)).is_empty(), "no temp file created before the gate");
        fs::remove_file(&p).ok();
    }

    #[test]
    fn conflict_reports_unmappable_count_too() {
        // Final-review I-1: the plan pins ONE overwrite knob, so a conflict
        // response must ALSO carry the lossy-encode consequence — letting the UI
        // fold both gates into a single *informed* force confirmation (spec §4.4)
        // instead of forcing the user to accept an irreversible `?`-write blind.
        let p = write_tmp(b"seed\n");
        let mut doc = DocFile::open(&p, 1 << 20).unwrap();
        let stale = doc.disk_meta();
        // External rewrite trips the conflict gate.
        fs::write(&p, b"changed by someone else\n").unwrap();

        let err = save_text(
            &mut doc,
            "ok💩\n",
            &opts(None, EncodingLabel::Gbk, EolStyle::Lf),
            stale,
        )
        .unwrap_err();
        match err {
            CoreError::Conflict { unmappable, .. } => {
                assert_eq!(unmappable, 1, "conflict carries the lossy-encode count");
            }
            other => panic!("expected Conflict, got {other:?}"),
        }
        assert_eq!(
            fs::read(&p).unwrap(),
            b"changed by someone else\n",
            "disk untouched until confirmed"
        );
        assert!(stray_tmps(parent(&p)).is_empty(), "no temp file before the gate");
        fs::remove_file(&p).ok();
    }

    #[test]
    fn unmappable_force_writes_placeholder_not_numeric_ref() {
        // C3a/C3b: a Force save past the unmappable gate must land a single
        // placeholder char (GBK has no U+FFFD, so `?`), never encoding_rs' `&#128169;`.
        let p = write_tmp(b"seed\n");
        let mut doc = DocFile::open(&p, 1 << 20).unwrap();
        let meta = doc.disk_meta();
        let mut force = opts(None, EncodingLabel::Gbk, EolStyle::Lf);
        force.overwrite_policy = OverwritePolicy::Force;
        let rep = save_text(&mut doc, "ok💩\n", &force, meta).unwrap();
        assert_eq!(rep.replace_count, 1);
        let saved = fs::read(&p).unwrap();
        assert!(!saved.windows(2).any(|w| w == b"&#"), "no numeric ref on disk");
        assert_eq!(decode_all(EncodingLabel::Gbk, &saved).text, "ok?\n");
        fs::remove_file(&p).ok();
    }

    #[test]
    fn atomic_write_leaves_no_tmp_on_success() {
        let p = write_tmp(b"seed\n");
        let mut doc = DocFile::open(&p, 1 << 20).unwrap();
        let meta = doc.disk_meta();
        save_text(&mut doc, "hello\n", &opts(None, EncodingLabel::Utf8, EolStyle::Lf), meta).unwrap();
        assert!(stray_tmps(parent(&p)).is_empty(), "temp file was renamed away");
        // C1: after an in-place save the doc's handle + index must be rebound, so
        // `chunk_at` returns the freshly written content, not the pre-save bytes.
        assert_eq!(doc.chunk_at(0, 1).unwrap().text, "hello\n", "post-save read is fresh");
        // The recorded meta now matches what we wrote, so a follow-up save is
        // not a false conflict.
        let meta2 = doc.disk_meta();
        let rep = save_text(&mut doc, "hello2\n", &opts(None, EncodingLabel::Utf8, EolStyle::Lf), meta2).unwrap();
        assert!(!rep.conflict, "reload refreshed the baseline");
        assert_eq!(doc.chunk_at(0, 1).unwrap().text, "hello2\n");
        fs::remove_file(&p).ok();
    }

    #[test]
    fn save_inplace_reindexes_after_transcode() {
        // In-place save under a different encoding rebinds the doc to the new
        // bytes/encoding, so subsequent reads decode correctly (not stale UTF-8).
        let p = write_tmp(b"abc\n");
        let mut doc = DocFile::open(&p, 1 << 20).unwrap();
        let meta = doc.disk_meta();
        save_text(&mut doc, "台架\n", &opts(None, EncodingLabel::Gbk, EolStyle::Crlf), meta).unwrap();
        assert_eq!(doc.encoding(), EncodingLabel::Gbk, "doc follows the saved encoding");
        assert_eq!(doc.eol_style(), EolStyle::Crlf, "doc records the applied EOL");
        assert_eq!(doc.chunk_at(0, 1).unwrap().text, "台架\r\n");
        fs::remove_file(&p).ok();
    }

    #[test]
    fn save_mixed_and_lone_cr_normalizes_to_crlf() {
        // Both a lone CR and a CRLF become exactly one CRLF in Mixed mode.
        let p = write_tmp(b"x\n");
        let mut doc = DocFile::open(&p, 1 << 20).unwrap();
        let meta = doc.disk_meta();
        save_text(&mut doc, "a\r\nb\rc\n", &opts(None, EncodingLabel::Utf8, EolStyle::Mixed), meta).unwrap();
        assert_eq!(fs::read(&p).unwrap(), b"a\r\nb\r\nc\r\n");
        // M1: what actually landed is pure CRLF, so the doc settles to Crlf.
        assert_eq!(doc.eol_style(), EolStyle::Crlf, "Mixed normalizes to Crlf");
        fs::remove_file(&p).ok();
    }

    #[test]
    fn save_bom_roundtrip_utf8bom() {
        // BOM must be written back by encode_all and survive a reopen+re-detect.
        let p = write_tmp(b"seed\n");
        let mut doc = DocFile::open(&p, 1 << 20).unwrap();
        let meta = doc.disk_meta();
        save_text(&mut doc, "héllo\n", &opts(None, EncodingLabel::Utf8Bom, EolStyle::Lf), meta).unwrap();
        let saved = fs::read(&p).unwrap();
        assert!(saved.starts_with(&[0xEF, 0xBB, 0xBF]), "leading BOM written");
        let reopened = DocFile::open(&p, 1 << 20).unwrap();
        assert_eq!(reopened.encoding(), EncodingLabel::Utf8Bom, "BOM re-detected");
        fs::remove_file(&p).ok();
    }

    #[test]
    fn readonly_target_reports_permission_not_lock() {
        // E23: a read-only target makes the rename fail with ERROR_ACCESS_DENIED
        // (5), which used to be reported as "locked by another process". The
        // read-only attribute is a permission problem, not a lock.
        let p = write_tmp(b"seed\n");
        let mut doc = DocFile::open(&p, 1 << 20).unwrap();
        let meta = doc.disk_meta();
        let original = fs::metadata(&p).unwrap().permissions();
        let mut perms = original.clone();
        perms.set_readonly(true);
        fs::set_permissions(&p, perms).unwrap();

        let before = fs::read(&p).unwrap();
        let err = save_text(
            &mut doc,
            "new\n",
            &opts(None, EncodingLabel::Utf8, EolStyle::Lf),
            meta,
        )
        .unwrap_err();
        assert!(
            matches!(err, CoreError::PermissionDenied),
            "read-only target must not be reported as Locked, got {err:?}"
        );
        assert_eq!(fs::read(&p).unwrap(), before, "target left untouched");

        // Remove the attribute again so cleanup can delete the file.
        fs::set_permissions(&p, original).unwrap();
        fs::remove_file(&p).ok();
    }

    #[test]
    fn save_keeps_the_original_utf16_bom_choice() {
        for label in [EncodingLabel::Utf16Le, EncodingLabel::Utf16Be] {
            for skip in [2, 0] {
                let bytes = encode_all(label, "新消息\n").bytes;
                let p = write_tmp(&bytes[skip..]);
                let mut doc = DocFile::open_with_encoding(&p, 1 << 20, label).unwrap();
                for text in ["第一条\n", "下一条🚚\n"] {
                    let meta = doc.disk_meta();
                    save_text(&mut doc, text, &opts(None, label, EolStyle::Lf), meta).unwrap();
                    assert_eq!(fs::read(&p).unwrap(), &encode_all(label, text).bytes[skip..]);
                    assert_eq!(doc.chunk_at(0, 1).unwrap().text, text);
                }
                fs::remove_file(&p).unwrap();
            }
        }
    }

    #[test]
    fn same_size_and_timestamp_cannot_hide_replacement_or_rewrite() {
        for replace in [true, false] {
            let p = write_tmp(b"original");
            let mut doc = DocFile::open(&p, 1024).unwrap();
            let meta = doc.disk_meta();
            if replace {
                fs::rename(&p, p.with_extension("old")).unwrap();
            }
            fs::write(&p, b"external").unwrap();
            fs::File::options().write(true).open(&p).unwrap().set_modified(meta.1).unwrap();
            assert_eq!(disk_state(&p), Some(meta));
            let result = save_text(&mut doc, "my edits", &opts(None, EncodingLabel::Utf8, EolStyle::Lf), meta);
            assert!(matches!(result, Err(CoreError::Conflict { .. })), "{result:?}");
            assert_eq!(fs::read(&p).unwrap(), b"external");
            fs::remove_file(&p).unwrap();
        }
    }

    #[cfg(unix)]
    #[test]
    fn inplace_save_preserves_private_and_executable_permissions() {
        use std::os::unix::fs::PermissionsExt;
        let p = write_tmp(b"original");
        for mode in [0o600, 0o750] {
            fs::set_permissions(&p, fs::Permissions::from_mode(mode)).unwrap();
            let mut doc = DocFile::open(&p, 1024).unwrap();
            let meta = doc.disk_meta();
            save_text(&mut doc, "updated", &opts(None, EncodingLabel::Utf8, EolStyle::Lf), meta).unwrap();
            assert_eq!(fs::metadata(&p).unwrap().permissions().mode() & 0o777, mode);
        }
        fs::remove_file(&p).unwrap();
    }

    #[test]
    fn rename_failure_removes_tmp() {
        // I2 (rename branch): a rename that fails after the temp file was written
        // (here the target is a directory) must clean the temp file up.
        let p = write_tmp(b"seed\n");
        let mut doc = DocFile::open(&p, 1 << 20).unwrap();
        let meta = doc.disk_meta();
        let dir = parent(&p).join("target_dir");
        fs::create_dir_all(&dir).unwrap();
        let res = save_text(&mut doc, "x\n", &opts(Some(dir.clone()), EncodingLabel::Utf8, EolStyle::Lf), meta);
        assert!(res.is_err(), "renaming a file over a directory must fail");
        assert!(stray_tmps(&dir).is_empty(), "temp cleaned after rename failure");
        fs::remove_file(&p).ok();
    }

    #[test]
    fn write_stage_failure_returns_error_and_creates_nothing() {
        // I2 (write branch): if the temp file cannot even be created (its parent
        // is missing), save errors out before the rename and produces no target.
        let p = write_tmp(b"seed\n");
        let mut doc = DocFile::open(&p, 1 << 20).unwrap();
        let meta = doc.disk_meta();
        let missing = parent(&p).join("no_such_dir").join("out.log");
        let res = save_text(&mut doc, "x\n", &opts(Some(missing.clone()), EncodingLabel::Utf8, EolStyle::Lf), meta);
        assert!(res.is_err(), "writing into a missing directory must fail");
        assert!(!missing.exists(), "no target file created");
        fs::remove_file(&p).ok();
    }

    #[test]
    fn hard_link_save_as_checks_the_source_baseline_before_detaching() {
        let p = write_tmp(b"before");
        let alias = p.with_extension("alias");
        fs::hard_link(&p, &alias).unwrap();
        let mut doc = DocFile::open(&p, 1024).unwrap();
        let meta = doc.disk_meta();
        fs::write(&p, "changed").unwrap();
        let mut options = opts(Some(alias.clone()), EncodingLabel::Utf8, EolStyle::Lf);
        assert!(matches!(save_text(&mut doc, "mine", &options, meta), Err(CoreError::Conflict { .. })));
        assert_eq!(fs::read(&alias).unwrap(), b"changed");
        options.overwrite_policy = OverwritePolicy::Force;
        save_text(&mut doc, "mine", &options, meta).unwrap();
        assert_eq!(fs::read(&alias).unwrap(), b"mine");
        assert_eq!(fs::read(&p).unwrap(), b"changed");
        assert_eq!(doc.disk_meta(), meta);
        fs::remove_file(&p).unwrap();
        fs::remove_file(&alias).unwrap();
    }

    #[test]
    fn save_as_to_new_path_is_not_a_conflict() {
        let p = write_tmp(b"original\n");
        let mut doc = DocFile::open(&p, 1 << 20).unwrap();
        let stale = doc.disk_meta();
        // Externally dirty the original — irrelevant when saving elsewhere.
        fs::write(&p, b"someone else\n").unwrap();
        let out = write_tmp(b"");
        let rep = save_text(&mut doc, "copy\n", &opts(Some(out.clone()), EncodingLabel::Utf8, EolStyle::Lf), stale).unwrap();
        assert!(!rep.conflict, "Save-As never conflicts on the destination");
        assert_eq!(fs::read(&out).unwrap(), b"copy\n");
        assert_eq!(fs::read(&p).unwrap(), b"someone else\n", "original file untouched");
        // I1: a Save-As must leave `doc` bound to its ORIGINAL file — its
        // recorded meta must not be repointed at the destination.
        assert_eq!(doc.disk_meta(), stale, "Save-As must not repoint the doc baseline");
        fs::remove_file(&p).ok();
        fs::remove_file(&out).ok();
    }

    #[test]
    fn save_as_to_nonexistent_path_creates_it_without_conflict() {
        // C2 / canonicalize fallback: the destination does not exist yet, so
        // canonicalize fails; we must still create it and never mistake the
        // original's dirtied baseline for a conflict on the fresh destination.
        let p = write_tmp(b"original\n");
        let mut doc = DocFile::open(&p, 1 << 20).unwrap();
        let stale = doc.disk_meta();
        fs::write(&p, b"external change\n").unwrap(); // dirty the original (irrelevant here)
        let out = parent(&p).join("brand_new.log"); // deliberately NOT pre-created
        assert!(!out.exists());
        let rep = save_text(&mut doc, "copy\n", &opts(Some(out.clone()), EncodingLabel::Utf8, EolStyle::Lf), stale).unwrap();
        assert!(!rep.conflict, "a fresh destination is never a conflict");
        assert_eq!(fs::read(&out).unwrap(), b"copy\n");
        assert_eq!(doc.disk_meta(), stale, "Save-As leaves the doc bound to the original");
        fs::remove_file(&p).ok();
        fs::remove_file(&out).ok();
    }
}
