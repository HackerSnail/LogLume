import { common } from '@kit.AbilityKit';
import { fileIo as fs, picker } from '@kit.CoreFileKit';
import { util } from '@kit.ArkTS';

const EDIT_LIMIT = 4 * 1024 * 1024;
const CHUNK = 64 * 1024;

class Document {
  uri: string;
  size: number;
  mtime: number;

  constructor(uri: string, size: number, mtime: number) {
    this.uri = uri;
    this.size = size;
    this.mtime = mtime;
  }

  name(): string {
    const raw = this.uri.substring(this.uri.lastIndexOf('/') + 1);
    try {
      return decodeURIComponent(raw);
    } catch {
      return raw;
    }
  }

  check(stat: fs.Stat): void {
    if (stat.size !== this.size || stat.mtime !== this.mtime) {
      throw new Error('文件已在外部改变，请重新打开或另存');
    }
  }
}

// Keep the old document until the Web layer has decoded the candidate successfully.
export class Files {
  private active?: Document;
  private pending?: Document;
  private codec = new util.Base64Helper();
  private staged = new Uint8Array(0);
  private filled = 0;

  private context: common.UIAbilityContext;

  constructor(context: common.UIAbilityContext) {
    this.context = context;
  }

  async choose(): Promise<string> {
    this.pending = undefined;
    const urls = await new picker.DocumentViewPicker(this.context).select({ maxSelectNumber: 1 });
    if (!urls.length) return '';
    const file = await fs.open(urls[0], fs.OpenMode.READ_ONLY);
    try {
      const stat = await fs.stat(file.fd);
      if (!stat.isFile()) throw new Error('请选择普通文件');
      this.pending = new Document(urls[0], stat.size, stat.mtime);
      return JSON.stringify({ name: this.pending.name(), size: stat.size });
    } finally {
      await fs.close(file);
    }
  }

  accept(): void {
    this.active = this.pending;
    this.pending = undefined;
  }

  reset(): void {
    this.pending = undefined;
    this.active = undefined;
  }

  // Drop only the candidate so a failed open keeps the current active document.
  reject(): void {
    this.pending = undefined;
  }

  async read(candidate: boolean, offset: number, count: number): Promise<string> {
    const doc = candidate ? this.pending : this.active;
    if (!doc || !Number.isSafeInteger(offset) || offset < 0 || !Number.isInteger(count) ||
      count < 1 || count > CHUNK || offset + count > doc.size) {
      throw new Error('无效读取范围');
    }
    const file = await fs.open(doc.uri, fs.OpenMode.READ_ONLY);
    try {
      doc.check(await fs.stat(file.fd));
      const buffer = new ArrayBuffer(count);
      const length = await fs.read(file.fd, buffer, { offset: offset });
      if (length !== count) throw new Error('读取不完整');
      return this.codec.encodeToStringSync(new Uint8Array(buffer));
    } finally {
      await fs.close(file);
    }
  }

  // Stage all bridge chunks before touching a user file.
  begin(size: number): void {
    if (!Number.isInteger(size) || size < 0 || size > EDIT_LIMIT) throw new Error('超出编辑上限');
    this.staged = new Uint8Array(size);
    this.filled = 0;
  }

  append(offset: number, data: string): number {
    if (offset !== this.filled || data.length > 90000) return -1;
    const bytes = this.codec.decodeSync(data);
    if (offset + bytes.length > this.staged.length) return -1;
    this.staged.set(bytes, offset);
    this.filled += bytes.length;
    return this.filled;
  }

  async save(asCopy: boolean, name: string): Promise<string> {
    const source = this.active;
    if (this.staged.length !== this.filled || (source && source.size > EDIT_LIMIT)) {
      throw new Error('内容不完整或只读');
    }
    let uri = source?.uri ?? '';
    if (asCopy || !uri) {
      const suggested = name.replace(/[\\/:*?"<>|]/g, '_');
      const urls = await new picker.DocumentViewPicker(this.context).save({ newFileNames: [suggested] });
      if (!urls.length) return '';
      uri = urls[0];
      if (uri === source?.uri) throw new Error('另存时请选择不同的文件');
    }
    // WRITE_ONLY may truncate immediately on some file providers. Check the
    // source before opening, then use READ_WRITE for in-place writes so an
    // external change is never erased before the guard runs.
    if (source && !asCopy) {
      const checkFile = await fs.open(uri, fs.OpenMode.READ_ONLY);
      try {
        source.check(await fs.stat(checkFile.fd));
      } finally {
        await fs.close(checkFile);
      }
    }
    const mode = source && !asCopy
      ? fs.OpenMode.READ_WRITE
      : fs.OpenMode.WRITE_ONLY | fs.OpenMode.TRUNC;
    const file = await fs.open(uri, mode);
    try {
      if (source && !asCopy) source.check(await fs.stat(file.fd));
      const size = this.staged.length;
      if (size && await fs.write(file.fd, this.staged.buffer) !== size) throw new Error('写入不完整');
      await fs.truncate(file.fd, size);
      await fs.fsync(file.fd);
      const stat = await fs.stat(file.fd);
      if (stat.size !== size) throw new Error('保存后大小不一致');
      this.active = new Document(uri, size, stat.mtime);
      return this.active.name();
    } finally {
      this.staged = new Uint8Array(0);
      this.filled = 0;
      if (file) await fs.close(file);
    }
  }
}
