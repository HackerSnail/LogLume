//! Local, bounded trial of a custom format. No document handle, script or
//! destination is needed. The regular parser is used for every trial line.
use super::MAX_COLUMNS;
use crate::dto::IpcError;
use lumelog_core::fields::Parser;
use serde::Serialize;

#[derive(Serialize, Debug)]
pub struct Preview {
    keys: Vec<String>,
    rows: Vec<TrialRow>,
}

#[derive(Serialize, Debug)]
pub struct TrialRow {
    cells: Vec<String>,
    reason: Option<&'static str>,
}

fn sample(pattern: &str, ignore_case: bool, lines: &[String]) -> Result<Preview, String> {
    if lines.len() > 12
        || lines.iter().any(|line| line.contains('\n'))
        || lines.iter().map(|line| line.len() as u64).sum::<u64>() > 65536
    {
        return Err("试跑样本最多 12 行，合计不超过 64 KiB".into());
    }
    let mut parser = Parser::regex(pattern, ignore_case)?;
    let keys = parser.fixed_keys().unwrap_or_default();
    let mut rows = Vec::with_capacity(lines.len());
    for line in lines {
        let parsed = if line.trim().is_empty() {
            Err("空行将跳过")
        } else {
            parser.parse(line)
        };
        rows.push(match parsed {
            Ok(fields) => {
                let cells = fields
                    .into_iter()
                    .take(MAX_COLUMNS)
                    .map(|(_, mut value)| {
                        if let Some((at, _)) = value.char_indices().nth(256) {
                            value.truncate(at);
                            value.push('…');
                        }
                        value
                    })
                    .collect();
                TrialRow {
                    cells,
                    reason: None,
                }
            }
            Err(reason) => TrialRow {
                cells: vec![],
                reason: Some(reason),
            },
        });
    }
    Ok(Preview { keys, rows })
}

#[tauri::command]
pub async fn parser_regex_preview(
    pattern: String,
    ignore_case: bool,
    lines: Vec<String>,
) -> Result<Preview, IpcError> {
    tauri::async_runtime::spawn_blocking(move || sample(&pattern, ignore_case, &lines))
        .await
        .map_err(|_| IpcError::new("io", "正则试跑任务未完成"))?
        .map_err(|reason| IpcError::new("invalid_argument", reason))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn trials_use_the_same_engine_and_hide_no_skipped_rows() {
        let lines = ["ECU:0007", "bad", "ecu:0080 故障", "  "].map(String::from);
        let result = sample(r"ECU:(?<code>[0-9]+)(?: (?<msg>.+))?", true, &lines).unwrap();
        assert_eq!(result.keys, ["code", "msg"]);
        assert_eq!(result.rows.len(), 4);
        assert_eq!(result.rows[0].cells, ["0007", ""]);
        assert!(result.rows[1].reason.is_some());
        assert_eq!(result.rows[2].cells, ["0080", "故障"]);
        assert!(result.rows[3].reason.unwrap().contains("空行"));
    }

    #[test]
    fn trial_sizes_and_sensitive_diagnostics_are_bounded() {
        let pattern = "(?<msg>.+)";
        let long = "🚗".repeat(500);
        let result = sample(pattern, false, &[long]).unwrap();
        assert_eq!(result.rows[0].cells[0], "🚗".repeat(256) + "…");
        assert!(sample(pattern, false, &vec![String::new(); 13]).is_err());
        assert!(sample(pattern, false, &["a\nb".into()]).is_err());
        assert!(sample(pattern, false, &["a".repeat(65537)]).is_err());
        let message = sample("(?<msg>", false, &["private sample".into()]).unwrap_err();
        assert!(!message.contains("private"));
        assert_eq!(sample(pattern, false, &[]).unwrap().keys, ["msg"]);
    }
}
