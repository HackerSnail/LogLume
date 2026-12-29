//! A signal limit report shares the source, lifetime and staged export of
//! a period report. Keep the imported catalog, never copies of its labels
//! on individual frames or temporary records.
mod records;
mod rows;
pub use records::{Side, Time};
pub use rows::{Detail, Group, Selection, Sort};

use super::{failed, invalid, scan, stale, AppDocs, IpcError};
use crate::state::DbcCatalog;
use lumelog_can::dbc::Database;
use lumelog_can::frame::Frame;
use lumelog_can::limits::{self, Bounds, Options};
use serde::{Deserialize, Serialize};
use std::path::Path;
use std::sync::{Arc, Mutex};

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Settings {
    pub dbc_id: u64,
    pub signal: Option<String>,
    pub position: Option<usize>,
    pub lower: Option<f64>,
    pub upper: Option<f64>,
    pub min_frames: Option<u64>,
    pub min_span_us: Option<String>,
    pub max_gap_us: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Stats {
    definitions: usize,
    ignored_bounds: usize,
    unmatched: u64,
    no_bounds: u64,
    readings: u64,
    inactive: u64,
    short: u64,
    bad_selector: u64,
    non_finite: u64,
    above: u64,
    below: u64,
    excluded: u64,
    excluded_frames: u64,
    splits: u64,
    unknown_span: u64,
}

pub(super) struct Check<'a> {
    dbc_id: u64,
    options: Options,
    scan: limits::Scan<'a>,
    events: records::Collector,
}

impl Settings {
    pub fn prepare(self, db: &Database, scope: scan::Selection) -> Result<Check<'_>, IpcError> {
        let us = |text: Option<String>| {
            text.as_deref()
                .map(str::parse::<u64>)
                .transpose()
                .map_err(|_| invalid("时长需要非负整数微秒"))
        };
        let options = Options {
            filter: scope.filter,
            first: Some(scope.first),
            last: Some(scope.last),
            signal: self.signal,
            position: self.position,
            bounds: (self.lower.is_some() || self.upper.is_some()).then_some(Bounds {
                lower: self.lower,
                upper: self.upper,
            }),
            min_frames: self.min_frames,
            min_span_us: us(self.min_span_us)?,
            max_gap_us: us(self.max_gap_us)?,
        };
        let scan = limits::Scan::new(db, options.clone()).map_err(invalid)?;
        Ok(Check {
            dbc_id: self.dbc_id,
            options,
            scan,
            events: records::Collector::new(),
        })
    }
}

impl Check<'_> {
    pub fn push(&mut self, frame: &Frame) -> Result<u64, IpcError> {
        self.scan
            .push(frame, &mut |e| self.events.push(e))
            .map_err(failed)?;
        Ok(self.scan.selected())
    }

    pub fn finish(mut self, catalog: Arc<DbcCatalog>) -> Result<(Report, scan::Summary), IpcError> {
        let report = self
            .scan
            .finish(&mut |e| self.events.push(e))
            .map_err(failed)?;
        let t = report.totals;
        let summary = scan::Summary {
            selected: t.selected,
            groups: report.series.len(),
            issues: t.events,
            limits: Some(Stats {
                definitions: t.definitions,
                ignored_bounds: t.ignored_bounds,
                unmatched: t.unmatched,
                no_bounds: t.no_bounds,
                readings: t.readings,
                inactive: t.inactive,
                short: t.short,
                bad_selector: t.bad_selector,
                non_finite: t.non_finite,
                above: t.above,
                below: t.below,
                excluded: t.excluded,
                excluded_frames: t.excluded_frames,
                splits: t.splits,
                unknown_span: t.unknown_span,
            }),
            ..Default::default()
        };
        Ok((
            Report {
                options: self.options,
                groups: report.series,
                catalog,
                dbc_id: self.dbc_id,
                events: Mutex::new(self.events.finish(t.events)?),
            },
            summary,
        ))
    }
}

pub(super) struct Report {
    options: Options,
    groups: Vec<limits::Series>,
    events: Mutex<records::Runs>,
    dbc_id: u64,
    catalog: Arc<DbcCatalog>,
}

impl Report {
    pub fn verify(&self, docs: &AppDocs) -> Result<(), IpcError> {
        if !docs
            .get_dbc(self.dbc_id)
            .is_some_and(|d| Arc::ptr_eq(&d, &self.catalog))
        {
            return Err(stale());
        }
        Ok(())
    }

    pub fn reject_catalog_target(&self, path: &Path) -> Result<(), IpcError> {
        if crate::export_file::same_path(&self.catalog.path, path) {
            return Err(invalid("请勿覆盖检查所用的 DBC 文件"));
        }
        Ok(())
    }
}
