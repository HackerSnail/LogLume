import { describe, expect, it } from "vitest";
import { formattedText } from "./format-plan";
import { xmlPlan, xmlText } from "./xml-format";

function check(input: string, output: string): void {
  expect(xmlText(input, "xml-check")).toEqual({ ok: true, text: "" });
  expect(xmlText(input, "xml")).toEqual({ ok: true, text: output });
  expect(xmlPlan([{ from: 0, text: output }], "xml").changes).toEqual([]);
}

describe("XML source layout", () => {
  it("preserves declarations, the internal subset, instructions, comments and the original tokens", () => {
    const tokens = [
      '\uFEFF<?xml version="1.0" encoding="UTF-8"?>',
      '<!DOCTYPE ecu [<!ENTITY flag "warm"><!ELEMENT value ANY>]>',
      '<?target    hello \u{1F697} ?>',
      '<ecu xmlns:c="urn:can" x = \'1 > 0\' state="&flag;">',
      '  <!-- <value/> -->',
      '  <c:value unit="V" code=\'&quot;&#00065;&#x2f;\' >  0.70  </c:value>',
      '  <a />',
      '  <e></e>',
      '  <t>  \t </t>',
      '</ecu>',
      '<!--end-->\n',
    ];
    check(tokens.map(s => s.replace(/^  /, "")).join(""), tokens.join("\n"));
  });

  it("uses the whole parent to detect mixed content, even when the text comes last", () => {
    const parts = [
      "<p><a><x/></a><b/> tail </p>",
      "<p>one <b>two</b>  <i>three</i></p>",
      "<p><b>hello</b> <i>world</i></p>",
      "<p><b/>  &#32;<x/></p>",
      "<p><![CDATA[   ]]><a><x/></a></p>",
      "<p><a/><!--x--><![CDATA[</p>&x;]]></p>",
      "<p>🚗<parsererror/>😁</p>",
    ];
    check("<r>" + parts.join("") + "</r>", "<r>\n  " + parts.join("\n  ") + "\n</r>");
    check("<parsererror><x/></parsererror>", "<parsererror>\n  <x/>\n</parsererror>");
  });

  it("honours xml:space inheritance and default on a nested subtree", () => {
    const start = '<r xml:space="preserve">  <a><b/><c/></a> <d xml:space="default">';
    const end = "</d>  <e><f/></e></r>";
    check(start + "<q/><x/>" + end, start + "\n    <q/>\n    <x/>\n  " + end);
    check("<r>\n  <x/>\n\n <v/>\n</r>", "<r>\n  <x/>\n  <v/>\n</r>");
  });

  it("retains general references locally without expanding them, loading an external subset or leaking names", () => {
    const dtd = '<!DOCTYPE a [<!ENTITY a1 "abc"><!ENTITY a2 \'&a1;&a1;\'>]>';
    check(dtd + "<a>&a2;</a>", dtd + "\n<a>&a2;</a>");
    for (const subset of [
      ' SYSTEM "missing.dtd"',
      ' [<!ENTITY a2 SYSTEM "missing.txt">]',
      ' [<!-- <!ENTITY a2 "hi"> -->]',
      ' [<!ENTITY dec \'<!ENTITY a2 "hi">\'>]',
      ' [<!ENTITY % a2 "value">]',
      "",
    ]) {
      const text = "<!DOCTYPE a" + subset + "><a>&a2;</a>";
      const plan = xmlPlan([{ from: 0, text }], "xml-check");
      expect(plan.issues[0]?.at, subset).toBe(text.lastIndexOf("&a2;"));
      expect(plan.issues[0]?.message).toContain("未加载外部资源");
    }
  });

  it("flags malformed input and unresolved namespaces, including structurally invalid character data", () => {
    for (const text of [
      "", "<!--only-->", "<a/><b/>", "<a>", "<x:a/>", "<r a='1' a='1'/>",
      '<r xmlns:a="urn:x" xmlns:b="urn:x" a:x="1" b:x="2"/>',
      "<r x=1/>", "<r><!--bad--comment--></r>", "<r>&bogus;</r>", "<r>&#0;</r>",
      "<r>text]]></r>", "<r>\0</r>", "prefix<r/>", "<r/>suffix", "<r><![CDATA[",
    ]) {
      expect(xmlText(text, "xml-check").ok, text).toBe(false);
      expect(xmlText(text, "xml").ok, text).toBe(false);
    }
  });

  it("uses absolute UTF-16 positions and discards all changes across selections on any error", () => {
    const bad = "<r>🚗\n<a></r>";
    const plan = xmlPlan([
      { from: 2, text: "<x><a/></x>" },
      { from: 22, text: bad },
      { from: 52, text: "<r>&#0;</r>" },
      { from: 80, text: "<z><y/></z>" },
    ], "xml");
    expect(plan).toMatchObject({ records: 4, invalid: 2, changes: [] });
    expect(plan.issues.map(i => i.at)).toEqual([22 + bad.indexOf("</r>"), 55]);
    expect(plan.issues[0].message).toContain("结束标签");
    const src = "a<x><y/></x> b <p><t/></p>.";
    const good = xmlPlan([{ from: 1, text: "<x><y/></x>" }, { from: 15, text: "<p><t/></p>" }], "xml");
    expect(formattedText(src, good.changes)).toBe("a<x>\n  <y/>\n</x> b <p>\n  <t/>\n</p>.");
  });

  it("checks deep inputs without recursive traversal and bounds element depth", () => {
    const start = "<x>".repeat(4095);
    const end = "</x>".repeat(4095);
    expect(xmlText(start + "<a/>" + end, "xml-check").ok).toBe(true);
    const text = start + "<x><a/></x>" + end;
    const issue = xmlPlan([{ from: 0, text }], "xml").issues[0];
    expect(issue.at).toBe(text.indexOf("<a/>"));
    expect(issue.message).toContain("4,096");
  });

  it("coalesces dense changes without overwriting bookmarks or navigation anchors", () => {
    const tag = "<record serial='1'/>";
    const text = "<x>" + tag.repeat(16000) + "</x>";
    const anchor = 3 + tag.length * 13000 + 7;
    const plan = xmlPlan([{ from: 0, text }], "xml", [anchor]);
    expect(plan.changes.length).toBeLessThan(8400);
    expect(plan.changes.some(c => c.from < anchor && c.to > anchor)).toBe(false);
    expect(formattedText(text, plan.changes)).toBe("<x>" + ("\n  " + tag).repeat(16000) + "\n</x>");
  });
});
