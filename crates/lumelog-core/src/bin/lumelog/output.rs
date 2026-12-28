//! Shared non-destructive destinations for command-line exports.
use super::{Args, CliError};
use lumelog_core::doc::OutputTarget;
use lumelog_core::error::CoreError;
use std::io::{BufWriter, Write};
use std::path::Path;

pub(super) fn validate(args: &Args) -> Result<(), CliError> {
    if args.has("overwrite") && !args.has("out") {
        return Err(CliError::Usage("--overwrite requires --out".into()));
    }
    if args.get("out") == Some("") {
        return Err(CliError::Usage("--out must not be empty".into()));
    }
    Ok(())
}

/// Capture the target before scanning, even if opening a staged file can wait.
pub(super) fn prepare(args: &Args, source: &Path) -> Result<Option<OutputTarget>, CliError> {
    prepare_sources(args, &[source])
}

pub(super) fn prepare_sources(
    args: &Args,
    sources: &[&Path],
) -> Result<Option<OutputTarget>, CliError> {
    let Some(path) = args.get("out").map(Path::new) else {
        return Ok(None);
    };
    let target = OutputTarget::prepare(path)?;
    if target.disk_meta().is_some() {
        for source in sources {
            if same_file::is_same_file(source, path)? {
                return Err(CliError::Usage("--out refers to the input file".into()));
            }
        }
        if !args.has("overwrite") {
            return Err(CliError::Usage(
                "output exists, choose another path or pass --overwrite".into(),
            ));
        }
    }
    Ok(Some(target))
}

pub(super) fn publish<T>(
    target: OutputTarget,
    write: impl FnOnce(&mut BufWriter<&mut tempfile::NamedTempFile>) -> Result<T, CoreError>,
) -> Result<T, CliError> {
    let mut file = target.stage()?;
    let mut writer = BufWriter::with_capacity(256 * 1024, &mut file);
    let result = write(&mut writer)?;
    writer.flush()?;
    drop(writer);
    target.publish(file)?;
    Ok(result)
}
