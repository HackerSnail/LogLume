//! Common selection and reporting options for whole-capture analyses.
use super::{flag, has};
use lumelog_can::timing::{FrameKind, SeriesFilter};

pub(super) struct Selection {
    pub filter: SeriesFilter,
    pub events: Option<u64>,
    pub csv: bool,
    pub check: bool,
}

impl Selection {
    pub fn parse(args: &[String]) -> Result<Self, &'static str> {
        let number = |key: &str| flag(args, key).map(str::parse::<u64>).transpose();
        let events = match flag(args, "--events") {
            Some("all") => Some(u64::MAX),
            _ => {
                number("--events").map_err(|_| "--events requires a non-negative integer or all")?
            }
        };
        let id = flag(args, "--id")
            .map(|s| {
                let value = match s.strip_prefix("0x").or_else(|| s.strip_prefix("0X")) {
                    Some(hex) => u32::from_str_radix(hex, 16),
                    None => s.parse::<u32>(),
                };
                value
                    .ok()
                    .filter(|&n| n <= 0x1fff_ffff)
                    .ok_or("--id must be 0..0x1FFFFFFF (decimal or 0x-prefixed)")
            })
            .transpose()?;
        let channel = flag(args, "--channel")
            .map(str::parse::<u8>)
            .transpose()
            .map_err(|_| "--channel must be 0..255")?;
        let kind = match flag(args, "--kind") {
            None => None,
            Some("classic") => Some(FrameKind::Classic),
            Some("fd") => Some(FrameKind::Fd),
            Some("remote") => Some(FrameKind::Remote),
            Some("error") => Some(FrameKind::Error),
            _ => return Err("--kind must be classic, fd, remote or error"),
        };
        let extended = match flag(args, "--id-format") {
            None => None,
            Some("standard") => Some(false),
            Some("extended") => Some(true),
            _ => return Err("--id-format must be standard or extended"),
        };
        let csv = match flag(args, "--out") {
            None | Some("jsonl") => false,
            Some("csv") => true,
            _ => return Err("--out must be csv or jsonl"),
        };
        Ok(Self {
            filter: SeriesFilter {
                id_from: id,
                id_to: id,
                channel,
                extended,
                kind,
            },
            events,
            csv,
            check: has(args, "--check"),
        })
    }
}
