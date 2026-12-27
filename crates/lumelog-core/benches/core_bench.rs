//! `cargo bench --locked -p lumelog-core --bench core_bench`
//! Include both sparse and dense errors: restarting the encoder per character
//! or revisiting untouched pages on each error is expensive on real logs.
use criterion::{criterion_group, criterion_main, Criterion, Throughput};
use lumelog_core::encoding::{encode_all, EncodingLabel};
use std::hint::black_box;

fn encode_gbk(c: &mut Criterion) {
    let mut group = c.benchmark_group("encode_gbk");
    let log =
        "2026-12-27 19:53:12 台架 电机转速=1250 逆变器温度=57°C 电池=24.1V\r\n".repeat(140_000);
    for (name, input, missing) in [
        ("plain", log.clone(), 0),
        ("one_at_end", log + "🚘", 1),
        ("alternating", "电池🚘ABC💧".repeat(250_000), 500_000),
    ] {
        let encode = || encode_all(EncodingLabel::Gbk, black_box(&input));
        assert_eq!(encode().replace_count, missing);
        group.throughput(Throughput::Bytes(input.len() as u64));
        group.bench_function(name, |b| b.iter(encode));
    }
    group.finish();
}

criterion_group!(benches, encode_gbk);
criterion_main!(benches);
