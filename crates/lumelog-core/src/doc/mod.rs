//! Document engine: line indexing, chunked read/decode, and the open-file
//! handle with its decoded-chunk cache.

pub mod chunk;
pub mod file;
pub mod line_index;
mod output;
mod records;
pub mod save;
mod selection;
mod source;
mod text;

pub use chunk::{build_chunk, Chunk, CharMap, LogicalLine};
pub use file::{build_index_with_progress, validate_open_path, AppendOutcome, DocFile};
pub use line_index::{build, build_aligned, LineIndex, LineIndexBuilder};
pub use output::OutputTarget;
pub use records::{DecodedLine, RecordReader};
pub use selection::{LinePage, RecordBucket, RecordSelection, RecordTarget};
pub use source::{ReadSnapshot, RecordPrefix};
pub use text::{TextWindow, MAX_TEXT_BYTES};
pub use save::{detect_eol, save_text, EolStyle, OverwritePolicy, SaveOptions, SaveReport};
