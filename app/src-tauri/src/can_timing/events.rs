//! Fixed-size period anomalies in source order.
use super::{failed, spool, IpcError};
use lumelog_can::timing::{Event, FrameKind, Issue, SeriesKey};

const ROW: usize = 32;
pub(super) type Collector = spool::Collector<Event, ROW>;
pub(super) type Events = spool::Events<Event, ROW>;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub(super) struct Filter {
    pub key: Option<SeriesKey>,
    pub issue: Option<Issue>,
}

impl spool::Record<ROW> for Event {
    type Filter = Filter;

    fn matches(self, f: Filter) -> bool {
        f.key.is_none_or(|k| k == self.key) && f.issue.is_none_or(|i| i == self.issue)
    }

    // An interval between two i64 microsecond timestamps fits in a u64 magnitude.
    // Only reversals are negative. All input line/frame numbers start at 1.
    fn encode(self) -> [u8; ROW] {
        let e = self;
        let mut row = [0; ROW];
        row[0] = e.key.channel;
        row[1] = u8::from(e.key.extended);
        row[2] = match e.key.kind {
            FrameKind::Classic => 0,
            FrameKind::Fd => 1,
            FrameKind::Remote => 2,
            FrameKind::Error => 3,
        };
        row[3] = match e.issue {
            Issue::NoTimestamp => 0,
            Issue::Reversal => 1,
            Issue::TooShort => 2,
            Issue::TooLong => 3,
        };
        row[4..8].copy_from_slice(&e.key.id.to_le_bytes());
        row[8..16].copy_from_slice(&e.previous_line.unwrap_or(0).to_le_bytes());
        row[16..24].copy_from_slice(&e.line.to_le_bytes());
        let magnitude = e.delta_us.unwrap_or(0).unsigned_abs() as u64;
        row[24..].copy_from_slice(&magnitude.to_le_bytes());
        row
    }

    fn decode(row: &[u8; ROW]) -> Result<Event, IpcError> {
        let kind = match row[2] {
            0 => FrameKind::Classic,
            1 => FrameKind::Fd,
            2 => FrameKind::Remote,
            3 => FrameKind::Error,
            _ => return Err(failed("无效的临时记录")),
        };
        let key = SeriesKey {
            channel: row[0],
            id: u32::from_le_bytes(row[4..8].try_into().unwrap()),
            extended: row[1] != 0,
            kind,
        };
        let previous = u64::from_le_bytes(row[8..16].try_into().unwrap());
        let delta = i128::from(u64::from_le_bytes(row[24..].try_into().unwrap()));
        let (issue, delta_us) = match row[3] {
            0 => (Issue::NoTimestamp, None),
            1 => (Issue::Reversal, Some(-delta)),
            2 => (Issue::TooShort, Some(delta)),
            3 => (Issue::TooLong, Some(delta)),
            _ => return Err(failed("无效的临时记录")),
        };
        Ok(Event {
            key,
            previous_line: (previous != 0).then_some(previous),
            line: u64::from_le_bytes(row[16..24].try_into().unwrap()),
            issue,
            delta_us,
        })
    }
}
