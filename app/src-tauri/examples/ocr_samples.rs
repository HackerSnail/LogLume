//! Offline image-to-table regression check. Set LUMELOG_OCR_COMPONENT to the
//! installed component directory and run
//! cargo run --locked -p lumelog-app --example ocr_samples -- onnx
//! Pass "system" to compare a built-in engine, and an optional sample prefix
//! to narrow the set. The fixtures' window titles are outside the truth grid.
use lumelog_app_lib::ocr::{recognize, EngineChoice, OcrOptions};
use std::path::Path;
use std::time::Instant;

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let mut args = std::env::args().skip(1);
    let engine = match args.next().as_deref() {
        Some("system") => EngineChoice::System,
        Some("onnx") | None => EngineChoice::Onnx,
        _ => return Err("expected 'onnx' or 'system'".into()),
    };
    let prefix = args.next().unwrap_or_default();
    let options = OcrOptions {
        engine,
        ..OcrOptions::default()
    };
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../docs/ocr-samples");
    let mut inputs: Vec<_> = std::fs::read_dir(root)?
        .filter_map(Result::ok)
        .map(|e| e.path())
        .filter(|p| p.extension().is_some_and(|s| s == "png"))
        .filter(|p| {
            p.file_stem()
                .is_some_and(|s| s.to_string_lossy().starts_with(&prefix))
        })
        .collect();
    inputs.sort();
    if inputs.is_empty() {
        return Err("no matching image samples".into());
    }
    let (mut hits, mut cells) = (0, 0);
    for path in inputs {
        let truth = std::fs::read_to_string(path.with_extension("truth.tsv"))?;
        let start = Instant::now();
        let result = recognize(&path, &options, &mut |_, _| Ok(()))?;
        let table = &result.table;
        let skip = usize::from(table.rows.len() == truth.lines().count() + 1);
        let (mut exact, mut total) = (0, 0);
        for (r, line) in truth.lines().enumerate() {
            for (c, value) in line.split('\t').enumerate() {
                total += 1;
                let actual = table.rows.get(r + skip).and_then(|row| row.get(c));
                if actual.is_some_and(|s| s == value) {
                    exact += 1;
                }
            }
        }
        println!(
            "{} | {} | {} columns, {} rows | {exact}/{total} exact | {:.2?}",
            path.file_name().unwrap().to_string_lossy(),
            result.engine,
            table.column_count,
            table.rows.len(),
            start.elapsed()
        );
        println!("{}\n", table.tsv);
        hits += exact;
        cells += total;
    }
    println!("Total {hits}/{cells} exact cells");
    Ok(())
}
