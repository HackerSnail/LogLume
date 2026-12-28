import { describe, expect, it } from "vitest";
import { formatSql, sqlPlan } from "./sql-format";
import { formattedText } from "./format-plan";

describe("SQL lexical layout", () => {
  it("keeps the end of each line comment, even before a comma, closing parenthesis or final semicolon", () => {
    const src = "select a -- x , where\n, b from t -- note: select\nwhere a in (1,2 -- skip\n) -- next\n;\n";
    const result = formatSql(src);
    expect(result).toBe("SELECT a -- x , where\n,\nb\nFROM t -- note: select\nWHERE a IN (1, 2 -- skip\n) -- next\n;\n");
    expect(formatSql(result)).toBe(result);
    expect(formatSql("select 1 # note\n +2;")).toBe("SELECT 1 # note\n+2;");
    expect(formatSql("select 1 -- x\r\nfrom tbl")).toBe("SELECT 1 -- x\nFROM tbl");
  });

  it("preserves exact quoting, parameter names, operators and qualification", () => {
    const protectedParts = [
      "N' lower, -- from  '", '"a""from"', "[order]] by]", "\x60a  \x60\x60key\x60",
      "X'0fAA'", ":select", "@from", "$limit", "dept.order", "field::text", "列order",
      "payload->>'$.select'", "a- -b", "1.20e-03", "E'it\\'s'",
      "q'[that's ; -- ok ]'", "$$a '--' x\n  from, select $$", "$func$ select 1; /* xyz */\n$func$",
    ];
    const result = formatSql("select " + protectedParts.join(", ") + " from tbl");
    expect(result).toContain("SELECT ");
    expect(result).toContain("FROM tbl");
    for (const piece of protectedParts) expect(result).toContain(piece);
    expect(formatSql(result)).toBe(result);
  });

  it("retains multiline strings, nested comments, statement boundaries and GO separators", () => {
    const src = "select 'from\n    where'\n' literal' /*a/* ok */x*/ from t;\nGO 2 -- again\nselect 2;select 3;";
    expect(formatSql(src)).toBe("SELECT 'from\n    where'\n' literal' /*a/* ok */x*/\nFROM t;\nGO 2 -- again\nSELECT 2;\nSELECT 3;");
    expect(formatSql("select 1; -- test\nselect 2")).toBe("SELECT 1; -- test\nSELECT 2");
    expect(formatSql("select 1 --x\n-- y\nfrom t")).toBe("SELECT 1 --x\n-- y\nFROM t");
  });

  it("indents nested SELECT statements and keeps argument lists together", () => {
    const src = "select count(*),coalesce(a,b) from (select id,a,b from t) t left outer join u on u.id=t.id where a in(1,2,3)";
    expect(formatSql(src)).toBe([
      "SELECT COUNT(*),", "coalesce(a, b)", "FROM (", "  SELECT id,", "  a,", "  b", "  FROM t", ") t",
      "LEFT OUTER JOIN u ON u.id=t.id", "WHERE a IN (1, 2, 3)",
    ].join("\n"));
  });

  it("refuses to reflow incomplete or ambiguous fragments and client-side import commands", () => {
    for (const text of [
      "select 'broken", 'select "broken', "select [abc", "select $q$ begin", "select (x", "select x)",
      "select 1 /*oops", "select 'a\\'b'", "DELIMITER //\nselect 1//", "COPY t FROM STDIN;\na,b\n\\.",
    ]) {
      const plan = sqlPlan([{ from: 7, text: "select null" }, { from: 90, text }]);
      expect(plan.changes).toEqual([]);
      expect(plan.invalid, text).toBe(1);
      expect(plan.issues[0].at).toBeGreaterThanOrEqual(90);
      expect(formatSql(text)).toBe(text);
    }
  });

  it("bounds deeply nested fragments", () => {
    const plan = sqlPlan([{ from: 0, text: "(".repeat(66000) }]);
    expect(plan.issues[0]?.at).toBe(65536);
    expect(plan.changes).toEqual([]);
  });

  it("keeps dense edits bounded and respects distant anchors", () => {
    const statement = "select a,b from t where a = '中文  路径';\n";
    const text = statement.repeat(12000);
    const anchor = 8123 * statement.length + 30;
    const { changes } = sqlPlan([{ from: 0, text }], [anchor]);
    expect(changes.length).toBeLessThan(9000);
    expect(changes.some(c => c.from < anchor && c.to > anchor)).toBe(false);
    expect(formattedText(text, changes)).toBe("SELECT a,\nb\nFROM t\nWHERE a = '中文  路径';\n".repeat(12000));
  });
});
