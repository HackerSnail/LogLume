//! Tests for the Vector ASC source (spec §7.3.2 / Review Focus 3).

use lumelog_can::frame::{Frame, SourceStats};
use lumelog_can::source::{AscSource, FrameSource, Line};

fn src(text: &str) -> AscSource<std::vec::IntoIter<Line>> {
    let lines: Vec<Line> =
        text.lines().enumerate().map(|(i, l)| ((i + 1) as u64, l.to_string())).collect();
    AscSource::new(lines.into_iter())
}

fn drain(mut s: AscSource<std::vec::IntoIter<Line>>) -> (Vec<Frame>, SourceStats) {
    let mut v = Vec::new();
    while let Some(f) = s.next_frame() {
        v.push(f);
    }
    (v, s.stats())
}

#[test]
fn parses_data_frames_with_channel_and_id() {
    let (frames, st) = drain(src("1.000000 2 123 Rx d 8 DE AD BE EF 00 11 22 33"));
    assert_eq!(frames.len(), 1);
    assert_eq!(st.decoded, 1);
    assert_eq!(st.skipped, 0);
    let f = &frames[0];
    assert_eq!(f.line_number, 1);
    assert_eq!(f.timestamp, Some(1.0));
    assert_eq!(f.channel, 2);
    assert_eq!(f.can_id, 0x123);
    assert_eq!(f.dlc, 8);
    assert_eq!(&f.data[..8], &[0xDE, 0xAD, 0xBE, 0xEF, 0x00, 0x11, 0x22, 0x33]);
    assert!(!f.flags.is_remote);
}

#[test]
fn extended_id_x_suffix() {
    let (frames, _) = drain(src("2.500000 1 1A7x Rx d 4 11 22 33 44"));
    assert_eq!(frames[0].can_id, 0x1A7);
    assert_eq!(frames[0].timestamp, Some(2.5));
    assert_eq!(frames[0].dlc, 4);
}

#[test]
fn remote_frame_rx_r() {
    let (frames, _) = drain(src("3.000000 1 321 Tx r 3"));
    assert!(frames[0].flags.is_remote);
    assert_eq!(frames[0].dlc, 3);
    assert!(frames[0].data.iter().all(|&b| b == 0));
}

#[test]
fn remote_dlc_over_64_is_skipped() {
    // A malformed remote declaration must not yield a frame whose dlc would make
    // a downstream `data[..dlc]` slice panic; it is skipped and counted instead.
    let (frames, st) = drain(src("3.000000 1 321 Tx r 200"));
    assert!(frames.is_empty());
    assert_eq!(st.skipped, 1);
}

#[test]
fn skips_boe_bcs_error_counted() {
    // boe/bcs lines carry a real timestamp+Rx but an unsupported frame type → skipped.
    let text = "4.000000 1 100 Rx boe 1 2\n5.000000 1 100 Rx bcs 8";
    let (frames, st) = drain(src(text));
    assert!(frames.is_empty());
    assert_eq!(st.decoded, 0);
    assert_eq!(st.skipped, 2);
}

#[test]
fn malformed_line_does_not_stop_stream() {
    let text = "date Mon Jul 01 10:00:00 2024\nnot a frame\n1.000000 1 123 Rx d 1 FF\nbase 0";
    let (frames, st) = drain(src(text));
    // Only the middle line is a frame; the rest are skipped and counted.
    assert_eq!(frames.len(), 1);
    assert_eq!(frames[0].can_id, 0x123);
    assert_eq!(st.decoded, 1);
    assert_eq!(st.skipped, 3, "lines 1,2,4 counted");
}

#[test]
fn fixture_file_decodes_expected_counts() {
    let text = include_str!("data/asc_basic.asc");
    let (frames, st) = drain(src(text));
    // 3 valid frames (data / extended / remote); 4 skip lines (date, boe, base, CAN-prefixed).
    assert_eq!(frames.len(), 3);
    assert_eq!(st.decoded, 3);
    assert_eq!(st.skipped, 4);
}

#[test]
fn fd_records_with_and_without_names_use_decimal_length_and_skip_metadata() {
    let (frames, st) = drain(src(concat!(
        "1.1 CANFD 2 Rx 123x Voltage 1 0 9 12 AA BB CC DD 00 01 02 03 04 05 06 07 95000 180 3000 0\n",
        "1.2 CANFD 3 Tx 200 0 1 2 2 10 20 12345 99 5000\n",
        "1.3 CANFD 1 Rx 300 0 0 8 0 0 0 10\n",
        "1.4 CANFD 1 Rx 301 0 0 0 0 0 0 1000\n",
    )));
    assert_eq!(st.decoded, 4);
    assert_eq!(frames[0].channel, 2);
    assert!(frames[0].flags.is_extended && frames[0].flags.brs);
    assert_eq!(frames[0].payload().len(), 12);
    assert_eq!(frames[0].payload()[11], 7);
    assert!(frames[1].flags.is_fd && frames[1].flags.esi);
    assert_eq!(frames[1].payload(), [0x10, 0x20]);
    assert!(frames[2].flags.is_remote && !frames[2].flags.is_fd);
    assert_eq!(frames[2].dlc, 8);
    assert!(frames[3].flags.is_fd && !frames[3].flags.is_remote);
}

#[test]
fn base_header_and_classic_declared_length_prevent_wrong_id_or_extra_payload() {
    let (frames, _) = drain(src(concat!(
        "base dec timestamps absolute\n",
        "0.1 1 291 Rx d 2 10 255 Length = 55000 BitCount = 128\n",
        "base hex timestamps absolute\n",
        "0.2 1 123 Rx d 2 10 ff 99 00\n"
    )));
    assert_eq!(frames.len(), 2);
    assert_eq!(frames[0].can_id, 0x123);
    assert_eq!(frames[0].payload(), [10, 255]);
    assert_eq!(frames[1].can_id, 0x123);
    assert_eq!(frames[1].payload(), [16, 255]);
}

#[test]
fn short_or_malformed_asc_does_not_create_zero_padded_measurements() {
    let (frames, st) = drain(src(concat!(
        "0.1 1 123 Rx d 8 10 20\n",
        "0.2 CANFD 1 Tx 100 0 0 f 64 11\n",
        "0.3 CANFD 1 Tx 100 0 0 f 65 11\n",
        "0.4 256 123 Rx d 1 01\n",
        "0.5 CANFD 1 Rx 123 1 0 2 2 AB CD\n"
    )));
    assert_eq!(st.skipped, 4);
    assert_eq!(frames[0].line_number, 5);
    assert_eq!(frames[0].payload(), [0xab, 0xcd]);
}
