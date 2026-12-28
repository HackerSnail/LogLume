//! Bounded local samples use the same matcher and frame serializer as a scan.
use crate::dto::{frame_json, FrameJson, IpcError};
use lumelog_can::source::{regex_source::RegexIssue, Line, RegexSource};
use serde::Serialize;

#[derive(Debug, Serialize)]
pub struct TrialFrame {
    frame: Option<FrameJson>,
    reason: Option<&'static str>,
}

fn explain(issue: RegexIssue, blank: bool) -> &'static str {
    use RegexIssue::*;
    match issue {
        NoMatch if blank => "空行，跳过",
        NoMatch => "正则未匹配",
        Id => "id 需为 0 至 1FFFFFFF 的十六进制数",
        StandardId => "标准帧 ID 超过 7FF，请检查 extended",
        Channel => "channel 需为 0–255、canN 或 vcanN",
        InvalidFlag("extended") => "extended 需为 STD / EXT 或 0 / 1",
        InvalidFlag("brs") => "brs 可用 0 或 1",
        InvalidFlag("esi") => "esi 可用 0 或 1",
        InvalidFlag(_) => "fd 可用 0 或 1",
        Kind => "kind 可用 classic、fd、remote 或 error",
        Data => "data 需捕获完整的十六进制字节，最多 64 字节",
        TypeConflict => "帧类型冲突，请检查 fd、kind、数据长度和 BRS / ESI",
        UnexpectedPayload => "远程请求和错误帧的 data 必须为空",
        RequestedLength => "远程请求的 dlc 需为 0–8",
    }
}

fn preview(pattern: &str, lines: &[String]) -> Result<Vec<TrialFrame>, IpcError> {
    if pattern.len() > 8192 || pattern.contains(['\r', '\n']) {
        return Err(IpcError::new(
            "invalid_argument",
            "试跑正则限一行，最多 8192 字节",
        ));
    }
    if lines.len() > 12
        || lines.iter().any(|s| s.contains(['\r', '\n']))
        || lines.iter().map(|s| s.len() as u64).sum::<u64>() > 65536
    {
        return Err(IpcError::new(
            "invalid_argument",
            "试跑样本最多 12 行，合计不超过 64 KiB",
        ));
    }
    let src = RegexSource::new(std::iter::empty::<Line>(), pattern).map_err(IpcError::from_can)?;
    Ok(lines
        .iter()
        .enumerate()
        .map(|(i, s)| match src.inspect_line(i as u64 + 1, s) {
            Ok(frame) => TrialFrame {
                frame: Some(frame_json(&frame, None)),
                reason: None,
            },
            Err(issue) => TrialFrame {
                frame: None,
                reason: Some(explain(issue, s.trim().is_empty())),
            },
        })
        .collect())
}

#[tauri::command]
pub async fn can_regex_preview(
    pattern: String,
    lines: Vec<String>,
) -> Result<Vec<TrialFrame>, IpcError> {
    tauri::async_runtime::spawn_blocking(move || preview(&pattern, &lines))
        .await
        .map_err(|_| IpcError::new("io", "CAN 试跑任务未完成"))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use lumelog_can::source::FrameSource;

    #[test]
    fn preview_retains_line_diagnostics_and_matches_streamed_frames() {
        let pattern =
            r"^(?<ts_ms>\S+) (?<channel>\S+) (?<extended>\w+) (?<kind>\w+) (?<id>\S+)#(?<data>.*)$";
        let lines = [
            "1250 can2 EXT fd 123#AA.00",
            "broken",
            "0 can256 STD classic 123#AA",
            "0 can1 STD classic 123#F",
            "0 can2 STD classic 123#000102030405060708",
            "0 can0 STD error 123#AA",
            "0 can1 STD classic 800#00",
            "bad can0 STD classic 123#AA",
            "",
        ]
        .map(String::from);
        let trial = preview(pattern, &lines).unwrap();
        assert_eq!(trial.len(), lines.len());
        let first = trial[0].frame.as_ref().unwrap();
        assert!(first.is_fd && first.is_extended);
        assert_eq!((first.channel, first.timestamp_ms), (2, Some(1250.0)));
        assert_eq!(first.data_hex, "AA00");
        for (i, why) in [
            (1, "未匹配"),
            (2, "channel"),
            (3, "data"),
            (4, "冲突"),
            (5, "必须为空"),
            (6, "7FF"),
            (8, "空行"),
        ] {
            assert!(trial[i].reason.unwrap().contains(why));
            assert!(trial[i].frame.is_none());
        }
        assert!(trial[7].frame.as_ref().unwrap().timestamp_ms.is_none());
        let lines = lines
            .into_iter()
            .enumerate()
            .map(|(i, s)| (i as u64 + 1, s));
        let mut source = RegexSource::new(lines, pattern).unwrap();
        let _ = source.inspect_line(99, "ignored");
        assert_eq!(source.stats().skipped, 0);
        for trial in trial.iter().filter_map(|row| row.frame.as_ref()) {
            let f = frame_json(&source.next_frame().unwrap(), None);
            assert_eq!(
                serde_json::to_value(f).unwrap(),
                serde_json::to_value(trial).unwrap()
            );
        }
        assert!(source.next_frame().is_none());
        assert_eq!((source.stats().decoded, source.stats().skipped), (2, 6));
    }

    #[test]
    fn validation_works_even_when_no_sample_is_available_and_bounds_input() {
        let p = r"(?<id>\w+)#(?<data>.*)";
        assert!(preview(p, &[]).unwrap().is_empty());
        assert_eq!(preview("abc", &[]).unwrap_err().code, "bad_regex");
        assert_eq!(preview("(", &[]).unwrap_err().code, "regex_compile");
        assert!(preview(&format!("{p}\n"), &[]).is_err());
        assert!(preview(&"a".repeat(8193), &[]).is_err());
        for lines in [
            vec!["x".into(); 13],
            vec!["x\ry".into()],
            vec!["🚙".repeat(16_385)],
        ] {
            assert_eq!(preview(p, &lines).unwrap_err().code, "invalid_argument");
        }
    }
}
