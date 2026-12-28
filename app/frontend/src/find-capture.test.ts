import { Text } from "@codemirror/state";
import { describe, expect, it } from "vitest";
import { captureInputs, captureValues, type CaptureRequest } from "./find-capture";
import { indexMatches, MatchIndex } from "./find-index";
import { hitOutput } from "./find-output";
import { HitText } from "./hit-text";
import type { MatchOptions } from "./replacetools";

function setup(parts: { from: number; text: string }[], find: string) {
  const options: MatchOptions = { find, mode: "regex", caseSensitive: true, multiline: true };
  const index = indexMatches(parts,options);
  const hits = new MatchIndex(index);
  const run = (template: string, extra: Partial<CaptureRequest> = {}) => captureValues(parts, {
    options, index: hits.snapshot(), ranges: [[0, hits.count]], unique: false, preview: false, template, ...extra,
  });
  return { hits, run, index };
}

describe("capture extraction from the indexed original search", () => {
  it("supports lookaround, selected ordinals, named groups, escapes and exact spelling", () => {
    const parts = [{ from: 7, text: "ECU07:012.00 V\nECU09:4 V\nECU07:012.00 V\nECU08:1 V" }];
    const { run } = setup(parts, "(?<=ECU)(?<id>\\d+):([0-9.]+)(?= V)");
    expect(run("$<id>\\t$2 | $$ $&", { ranges: [[0,1],[2,4]] })).toEqual({
      kind: "text", text:"07\t012.00 | $ 07:012.00\n07\t012.00 | $ 07:012.00\n08\t1 | $ 08:1", count:3,
    });
    expect(run("$2", { unique:true })).toEqual({ kind:"text", text:"012.00\n4\n1", count:3, skipped:1 });
    expect(run("\\\\n=$01\\r\\n$2",{ ranges: [[1,2]] })).toMatchObject({ text:"\\n=09\n4" });
    const example = run("$1\\t$2", { preview:true, unique:true });
    expect(example).toEqual({ kind:"preview", samples:["07⇥012.00","09⇥4","07⇥012.00"], groups:"$1 至 $2  $<id>" });
  });

  it("preserves the original independent scopes, even for prefix, suffix and anchors", () => {
    const parts = [{ from: 11, text:"a1" },{ from: 45, text:"b2" },{ from: 50, text:"x3z" }];
    const { run } = setup(parts,"(?<=^[abx])(\\d)");
    expect(run("$\x60 [$1] $'")).toMatchObject({ text: "a [1] \nb [2] \nx [3] z" });
    expect(run("$1",{ ranges:[[1,2]] })).toMatchObject({ text: "2" });
  });

  it("copies only the scopes needed for checked matches and the first three preview entries", () => {
    const doc = Text.of(["X1a2a3a4b5b6b7c8c9c0"]);
    const inputs = [[0,2],[2,8],[8,14],[14,20]].map(([from,to]) => ({ doc, from,to }));
    const { hits } = setup(inputs.map(({doc,from,to}) => ({ from, text:doc.sliceString(from,to) })), "(\\d)");
    expect(captureInputs(inputs,hits,[[1,4],[7,9]],false)).toEqual([inputs[1],inputs[3]]);
    expect(captureInputs(inputs,hits,[[0,2],[3,4],[7,10]],true)).toEqual([inputs[0],inputs[1]]);
    expect(captureInputs(inputs,hits,[[1,4],[7,10]],true)).toEqual([inputs[1]]);
    expect(captureInputs(inputs,hits,[[6,8]],false)).toEqual([inputs[2],inputs[3]]);
  });

  it("preserves optional empty groups but catches misspellings, absent groups and entirely empty output", () => {
    const { run } = setup([{ from:0, text:"a1 a a2" }], "a(?<v>\\d)?");
    expect(run("$<v>")).toMatchObject({ text:"1\n\n2",count:3 });
    expect(() => run("$2")).toThrow("没有第 2 个");
    expect(() => run("$<value>")).toThrow("没有名为「value」");
    expect(() => run("$1",{ ranges:[[1,2]] })).toThrow("全部为空");
    expect(run("$1",{ ranges:[[1,2]], preview:true })).toMatchObject({ samples:["（空）"] });
    expect(() => run("")).toThrow("模板");
    expect(() => run("x".repeat(4097))).toThrow("4096");
    const plain = setup([{ from:0,text:"$" }],"\\$");
    expect(() => plain.run("$<tag>")).toThrow("无捕获组");
    expect(plain.run("$$$&")).toMatchObject({ text:"$$" });
  });

  it("rejects stale offsets, reordered and out-of-range requests without returning a prefix", () => {
    const { run, index } = setup([{ from: 10, text:"x3 x5" }],"x(\\d)");
    expect(() => run("$1",{ ranges:[[1,2],[0,1]] })).toThrow("已变化");
    expect(() => run("$1",{ ranges:[[0,3]] })).toThrow("已变化");
    index.words[0] += 1;
    expect(() => run("$1")).toThrow("已变化");
  });

  it("clips trial text without splitting surrogate pairs or truncating the actual output", () => {
    const value = "x".repeat(99)+"🚗"+"z".repeat(5000);
    const { run } = setup([{ from:0, text:value }],"(.+)");
    expect(run("$1",{ preview:true })).toMatchObject({ samples:["x".repeat(99)+"…"] });
    expect(run("$1")).toMatchObject({ text:value });
    expect(() => run("$1".repeat(2048)+"$1")).toThrow("4096");
    const long = setup([{ from:0, text:"x".repeat(10240) }],"(.+)");
    expect(() => long.run("$1".repeat(2048))).toThrow("16 MiB");
  });
});

describe("exact distinct output", () => {
  it("keeps the first spelling, retains different case and applies byte limits to emitted values", async () => {
    const doc = Text.of(["a A a 车 车"]);
    const { hits } = setup([{from:0,text:doc.toString()}], "([aA车])");
    const signal = new AbortController().signal;
    const ranges = [[0,hits.count]] as const;
    await expect(hitOutput(doc,hits,ranges,"matches",signal,undefined,7,true))
      .resolves.toEqual({ text:"a\nA\n车",count:3,skipped:2 });
    await expect(hitOutput(doc,hits,ranges,"matches",signal,undefined,6,true)).rejects.toThrow("16 MiB");
  });

  it("counts encoded bytes across chunks and refuses too many distinct keys", () => {
    const text = new HitText(true,65540);
    text.append("x".repeat(65536));
    text.append("车");
    text.append("车");
    expect(text.finish()).toMatchObject({ count:2,skipped:1 });
    const many = new HitText(true);
    for (let i = 0; i < 200_000; i++) many.append(String(i));
    many.append("0");
    expect(() => many.append("new")).toThrow("20 万");
  });
});
