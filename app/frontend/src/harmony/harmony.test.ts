// @vitest-environment jsdom
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { base64ToBytes, bytesToBase64, parseChooseResult, stageBytes, type HarmonyBridge } from "./bridge";
import { clearDraft, openFile, readDraft, saveFile, writeDraft } from "./document";
import {
  BinaryFileError, canSaveInPlace, decodeBytes, detectEol, encodeText,
  normalizeEol, utf8Boundary,
} from "./encoding";
import { HarmonyEditor } from "./editor";
import { pageCount, readLastSegment, readSegment } from "./segments";

function fakeBridge(files: Map<string, Uint8Array>, name = "test.log"): HarmonyBridge & {
  accepted: () => string[];
  staged: () => Uint8Array;
} {
  let pending: Uint8Array | undefined;
  let active: Uint8Array | undefined;
  let currentName = name;
  let written = new Uint8Array(0);
  const history: string[] = [];
  const bridge: HarmonyBridge = {
    async choose() {
      pending = files.get(currentName) ?? [...files.values()][0];
      return pending ? JSON.stringify({ name: currentName, size: pending.length }) : "";
    },
    async read(candidate, offset, count) {
      const data = candidate ? pending : active;
      if (!data || count > 65536 || offset + count > data.length) throw new Error("无效读取范围");
      return bytesToBase64(data.subarray(offset, offset + count));
    },
    accept() { active = pending; pending = undefined; history.push("accept"); },
    reset() { active = undefined; pending = undefined; history.push("reset"); },
    reject() { pending = undefined; history.push("reject"); },
    begin(size) { written = new Uint8Array(size); },
    append(offset, data) {
      const bytes = base64ToBytes(data);
      written.set(bytes, offset);
      return offset + bytes.length;
    },
    async save() { active = written; return currentName; },
  };
  return Object.assign(bridge, { accepted: () => history, staged: () => written });
}

const enc = new TextEncoder();

const store = new Map<string, string>();
Object.defineProperty(globalThis, "localStorage", {
  configurable: true,
  value: {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => { store.set(k, v); },
    removeItem: (k: string) => { store.delete(k); },
    clear: () => { store.clear(); },
  },
});

beforeAll(() => {
  (Range.prototype as unknown as { getClientRects: () => DOMRectList }).getClientRects =
    () => [] as unknown as DOMRectList;
});

beforeEach(() => {
  store.clear();
});

describe("encoding", () => {
  it("detects UTF-8, UTF-8 BOM, UTF-16 BOM and GBK", () => {
    const plain = decodeBytes(enc.encode("line1\r\n中文\n"));
    expect(plain.encoding).toBe("UTF-8");
    expect(plain.bom).toBe(false);
    expect(plain.eol).toBe("CRLF");

    const bom = decodeBytes(new Uint8Array([0xef, 0xbb, 0xbf, ...enc.encode("你好")]));
    expect(bom.encoding).toBe("UTF-8 BOM");
    expect(bom.text).toBe("你好");

    const le = encodeText("你好\r\n", "UTF-16 LE", "CRLF");
    const decLe = decodeBytes(le);
    expect(decLe.encoding).toBe("UTF-16 LE");
    expect(decLe.text).toBe("你好\r\n");

    const be = encodeText("你好\n", "UTF-16 BE", "LF");
    const decBe = decodeBytes(be);
    expect(decBe.encoding).toBe("UTF-16 BE");
    expect(decBe.text).toBe("你好\n");

    // GBK 中文 = D6 D0 CE C4
    const gbk = decodeBytes(new Uint8Array([0xd6, 0xd0, 0xce, 0xc4, 0x3a, 0x20, 0x4f, 0x4b]));
    expect(gbk.encoding).toBe("GBK");
    expect(gbk.text).toBe("中文: OK");
  });

  it("rejects binary content and preserves EOL/BOM on write-back", () => {
    expect(() => decodeBytes(new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x00, 0x01]))).toThrow(BinaryFileError);
    expect(detectEol("a\r\nb\nc\r\nd")).toBe("CRLF");
    expect(normalizeEol("a\r\nb\nc\rd", "CRLF")).toBe("a\r\nb\r\nc\r\nd");
    expect(normalizeEol("a\r\nb\nc\rd", "CR")).toBe("a\rb\rc\rd");
    const saved = encodeText("中文\n", "UTF-8 BOM", "CRLF");
    expect(Array.from(saved.subarray(0, 3))).toEqual([0xef, 0xbb, 0xbf]);
    expect(new TextDecoder().decode(saved.subarray(3))).toBe("中文\r\n");
    expect(canSaveInPlace("GBK")).toBe(false);
    expect(canSaveInPlace("UTF-8 BOM")).toBe(true);
    expect(() => decodeBytes(new Uint8Array([0xef, 0xbb, 0xbf, 0xe4, 0xb8]))).toThrow(/非法字节/);
  });

  it("finds UTF-8 character boundaries without splitting multi-byte chars", () => {
    const bytes = enc.encode("a中😀b");
    expect(utf8Boundary(bytes, 2)).toBe(1);
    expect(utf8Boundary(bytes, 5)).toBe(4);
    expect(utf8Boundary(bytes, 8)).toBe(8);
  });
});

describe("bridge", () => {
  it("roundtrips base64 and stages bounded chunks", () => {
    const data = new Uint8Array(100_000).map((_, i) => i & 0xff);
    expect(base64ToBytes(bytesToBase64(data))).toEqual(data);
    const bridge = fakeBridge(new Map());
    stageBytes(bridge, data.subarray(0, 70_000));
    expect(bridge.staged().length).toBe(70_000);
    expect(Array.from(bridge.staged().subarray(69_995))).toEqual(Array.from(data.subarray(69_995, 70_000)));
    expect(parseChooseResult("")).toBeNull();
    expect(parseChooseResult('{"name":"a.log","size":12}')).toEqual({ name: "a.log", size: 12 });
  });
});

describe("document open/save", () => {
  it("opens UTF-8 and UTF-8 BOM and saves in place preserving BOM and CRLF", async () => {
    const content = new Uint8Array([0xef, 0xbb, 0xbf, ...enc.encode("甲\r\n乙\r\n")]);
    const bridge = fakeBridge(new Map([["log.txt", content]]));
    const opened = await openFile(bridge);
    expect(opened.canceled).toBe(false);
    expect(opened.doc!.encoding).toBe("UTF-8 BOM");
    expect(opened.doc!.eol).toBe("CRLF");
    expect(opened.doc!.text).toBe("甲\r\n乙\r\n");

    const saved = await saveFile(bridge, opened.doc!, "甲\r\n乙\r\n改\r\n", false);
    expect(saved.canceled).toBe(false);
    const raw = bridge.staged();
    expect(Array.from(raw.subarray(0, 3))).toEqual([0xef, 0xbb, 0xbf]);
    expect(new TextDecoder().decode(raw.subarray(3))).toBe("甲\r\n乙\r\n改\r\n");
  });

  it("forces Save As UTF-8 for GBK sources and blocks silent overwrite", async () => {
    const bridge = fakeBridge(new Map([["gbk.txt", new Uint8Array([0xd6, 0xd0, 0xce, 0xc4])]]));
    const opened = await openFile(bridge);
    expect(opened.doc!.encoding).toBe("GBK");
    await expect(saveFile(bridge, opened.doc!, "中文", false)).rejects.toThrow(/另存为 UTF-8/);
    const saved = await saveFile(bridge, opened.doc!, "中文\n", true);
    expect(saved.doc!.encoding).toBe("UTF-8");
    expect(new TextDecoder().decode(bridge.staged())).toBe("中文\n");
  });

  it("rejects binary files without promoting the candidate", async () => {
    const bridge = fakeBridge(new Map([["bin.dat", new Uint8Array([0, 1, 2, 3, 4, 5])]]));
    await expect(openFile(bridge)).rejects.toThrow(BinaryFileError);
    expect(bridge.accepted()).toEqual(["reject"]);
  });

  it("opens >4 MiB UTF-8 logs as read-only segments and rejects other encodings", async () => {
    const big = enc.encode("中".repeat(2_000_000)); // 6,000,000 bytes
    const bridge = fakeBridge(new Map([["big.log", big]]));
    const opened = await openFile(bridge);
    expect(opened.doc!.mode).toBe("segment");
    await expect(saveFile(bridge, opened.doc!, "x", false)).rejects.toThrow(/只读分段/);

    const gbkBig = new Uint8Array(4 * 1024 * 1024 + 10).fill(0xd6);
    const bridge2 = fakeBridge(new Map([["big-gbk.log", gbkBig]]));
    await expect(openFile(bridge2)).rejects.toThrow(/UTF-8 只读分段/);
  });

  it("recovers drafts from domStorage", () => {
    expect(readDraft()).toBeNull();
    writeDraft({ name: "未命名.txt", text: "草稿", encoding: "UTF-8", eol: "LF", at: 1 });
    expect(readDraft()?.text).toBe("草稿");
    clearDraft();
    expect(readDraft()).toBeNull();
  });
});

describe("segments", () => {
  it("keeps UTF-8 characters intact across adjacent segment boundaries", async () => {
    // Place a 3-byte Chinese char right across the 256 KiB boundary.
    const unit = "a".repeat(256 * 1024 - 1);
    const original = unit + "中" + "😀" + unit + "末";
    const bytes = enc.encode(original);
    const bridge = fakeBridge(new Map([["big.log", bytes]]));
    await bridge.choose();
    bridge.accept();
    expect(pageCount(bytes.length)).toBe(3);
    let joined = "";
    let previousEnd = 0;
    for (let i = 0; i < pageCount(bytes.length); i++) {
      const page = await readSegment(bridge, bytes.length, i);
      expect(page.start).toBe(previousEnd);
      previousEnd = page.end;
      joined += page.text;
    }
    expect(previousEnd).toBe(bytes.length);
    expect(joined).toBe(original);
    expect((await readLastSegment(bridge, bytes.length)).last).toBe(true);
  });

  it("opens >4 MiB UTF-8 BOM logs and skips only the BOM in the first segment", async () => {
    const text = "甲".repeat(1_500_000);
    const bytes = new Uint8Array([0xef, 0xbb, 0xbf, ...enc.encode(text)]);
    const bridge = fakeBridge(new Map([["bom-big.log", bytes]]));
    const opened = await openFile(bridge);
    expect(opened.doc!.mode).toBe("segment");
    expect(opened.doc!.bom).toBe(true);
    let joined = "";
    let previousEnd = 0;
    for (let i = 0; i < pageCount(bytes.length); i++) {
      const page = await readSegment(bridge, bytes.length, i);
      expect(page.start).toBe(previousEnd);
      previousEnd = page.end;
      joined += page.text;
    }
    expect(previousEnd).toBe(bytes.length);
    expect(joined).toBe(text);
  });
});

describe("HarmonyEditor", () => {
  it("edits, undoes, finds and replaces", () => {
    const host = document.createElement("div");
    document.body.append(host);
    const editor = new HarmonyEditor({
      parent: host,
      onChange: vi.fn(),
      onCursor: vi.fn(),
    });
    editor.setDocument("Error: 超时\nINFO: ok\n", "sample.log", false);
    expect(editor.isDirty()).toBe(false);
    expect(editor.find("超时", false, false)).toBe(true);
    expect(editor.replaceSelection("timeout")).toBe(true);
    expect(editor.getText()).toContain("Error: timeout");
    expect(editor.isDirty()).toBe(true);
    editor.undo();
    expect(editor.getText()).toContain("Error: 超时");
    editor.redo();
    expect(editor.getText()).toContain("Error: timeout");
    expect(editor.replaceAll("INFO", "DEBUG", true)).toBe(1);
    expect(editor.getText()).toContain("DEBUG: ok");

    editor.setDocument("甲\r\n乙\r\n", "crlf.txt", false);
    expect(editor.getText()).toBe("甲\n乙\n");
    expect(editor.isDirty()).toBe(false);

    editor.setDocument("只读内容", "sample.log", true);
    expect(editor.replaceAll("只读", "可写", true)).toBe(0);
    expect(editor.isDirty()).toBe(false);
    editor.destroy();
    host.remove();
  });

  it("keeps recovered drafts dirty until an explicit save", () => {
    const host = document.createElement("div");
    document.body.append(host);
    const onChange = vi.fn();
    const editor = new HarmonyEditor({ parent: host, onChange, onCursor: vi.fn() });
    editor.setDocument("未保存草稿", "未命名.txt", false, true);
    expect(editor.isDirty()).toBe(true);
    expect(onChange).toHaveBeenCalledWith("未保存草稿", true);
    editor.markSaved();
    expect(editor.isDirty()).toBe(false);
    editor.destroy();
    host.remove();
  });

  it("resets history and rejects replacing a non-matching selection", () => {
    const host = document.createElement("div");
    document.body.append(host);
    const editor = new HarmonyEditor({ parent: host, onChange: vi.fn(), onCursor: vi.fn() });
    editor.setDocument("alpha beta", "a.txt", false);
    expect(editor.find("alpha", true, false)).toBe(true);
    expect(editor.replaceSelection("missing", true, "x")).toBe(false);
    editor.setDocument("fresh", "b.txt", false);
    expect(editor.canUndo()).toBe(false);
    expect(editor.getText()).toBe("fresh");
    editor.destroy();
    host.remove();
  });
});
