import { describe, expect, it } from "vitest";
import {
  mergeBookmarks,
  parseBookmarkStore,
  serializeBookmarkStore,
  BOOKMARKS_PER_DOC_MAX,
} from "./bookmarks-store";

it("merges marked hits without truncating existing rows at the limit", () => {
  const marks = Array.from({ length: BOOKMARKS_PER_DOC_MAX - 1 }, (_, i) => i + 2);
  expect(mergeBookmarks(marks, [4, 2, 1, 1])).toEqual([1, ...marks]);
  expect(() => mergeBookmarks(marks, [1, 4, 3000])).toThrow("超过 2000");
  expect(marks[0]).toBe(2);
  expect(marks.length).toBe(BOOKMARKS_PER_DOC_MAX - 1);
});

describe("parseBookmarkStore", () => {
  it("returns {} for null/corrupt input", () => {
    expect(parseBookmarkStore(null)).toEqual({});
    expect(parseBookmarkStore("{oops")).toEqual({});
    expect(parseBookmarkStore("42")).toEqual({});
  });

  it("dedupes, sorts, drops non-positive and empty docs", () => {
    const json = JSON.stringify({
      "a.log": [9, 2, 2, 1, 0, -3, 5.5],
      "": [1],
      "b.log": "nope",
      "c.log": [],
    });
    expect(parseBookmarkStore(json)).toEqual({ "a.log": [1, 2, 9] });
  });

  it("caps lines per document", () => {
    const json = JSON.stringify({
      "a.log": Array.from({ length: BOOKMARKS_PER_DOC_MAX + 10 }, (_, i) => i + 1),
    });
    expect(parseBookmarkStore(json)["a.log"]).toHaveLength(BOOKMARKS_PER_DOC_MAX);
  });

  it("round-trips through serialize", () => {
    const store = { "a.log": [1, 5, 9], "b.log": [3] };
    expect(parseBookmarkStore(serializeBookmarkStore(store))).toEqual(store);
  });
});

it("only accepts safe line numbers and treats object property names as paths", () => {
  expect(parseBookmarkStore("[[1,2]]")).toEqual({});
  const data = parseBookmarkStore('{"__proto__":[1,4], "file":[9007199254740992,3,4.2]}');
  expect(data["__proto__"]).toEqual([1, 4]);
  expect(data.file).toEqual([3]);
});
