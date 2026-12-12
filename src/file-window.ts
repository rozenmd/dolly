import { Buffer } from "node:buffer";

export const READ_LINES = 2000;
export const READ_BYTES = 50 * 1024;

export type FileRange = { readonly offset?: number; readonly limit?: number };

export type FileWindow = {
                                                                
  readonly text: string;
  readonly startLine: number;
                                                                        
  readonly endLine: number;
                                                                      
  readonly nextOffset: number | undefined;
                                                                                   
  readonly lineCut: boolean;
};

export class LineWindow {
  private line = 1;
  private bytes = 0;
  private readonly lines: string[] = [];
  private partial = "";
                                                                         
  private skipping = false;
  private lineCut = false;
  private nextOffset: number | undefined;
  done = false;
  private readonly offset: number;
  private readonly limit: number;

  constructor(
    range: FileRange = {},
    private readonly maxBytes = READ_BYTES,
  ) {
    this.offset = range.offset ?? 1;
    this.limit = Math.min(range.limit ?? READ_LINES, READ_LINES);
  }

  push(chunk: string) {
    if (this.done) return true;
    const text = this.partial + chunk;
    let start = 0;

    while (!this.done) {
      const end = text.indexOf("\n", start);

      if (end < 0) break;
      this.take(text.slice(start, end + 1));
      start = end + 1;
    }

    this.partial = this.done ? "" : text.slice(start);

    if (!this.done) {
                                                                                     
      if (this.line < this.offset) {
        this.skipping = this.skipping || this.partial !== "";
        this.partial = "";
      } else if (Buffer.byteLength(this.partial) > this.maxBytes - this.bytes) {
        this.take(this.partial);
        this.partial = "";
      }
    }

    return this.done;
  }

  finish(): FileWindow {
    if (!this.done && this.partial) this.take(this.partial);

    return {
      text: this.lines.join(""),
      startLine: this.offset,
      endLine: this.offset + this.lines.length - 1,
      nextOffset: this.nextOffset,
      lineCut: this.lineCut,
    };
  }

  get totalLines() {
    return this.line - 1 + (this.partial || this.skipping ? 1 : 0);
  }

  private take(line: string) {
    if (this.line < this.offset) {
      this.skipping = false;
      this.line++;

      return;
    }

    const size = Buffer.byteLength(line);

    if (this.lines.length >= this.limit || this.bytes + size > this.maxBytes) {
      if (this.lines.length === 0) {
                                                                                      
        this.lines.push(Buffer.from(line).subarray(0, this.maxBytes).toString());
        this.lineCut = true;
        this.nextOffset = this.line + 1;
      } else this.nextOffset = this.line;
      this.done = true;

      return;
    }

    this.lines.push(line);
    this.bytes += size;
    this.line++;
  }
}

export function windowText(text: string, range: FileRange = {}) {
  const window = new LineWindow(range);

  window.push(text);
  const total = window.totalLines;

  return { ...window.finish(), totalLines: window.done ? undefined : total };
}

export function describeWindow(window: FileWindow, totalLines?: number) {
  const notes: string[] = [];

  if (window.endLine < window.startLine && window.startLine > 1)
    notes.push(
      `[offset ${window.startLine} is past the end of the file${totalLines === undefined ? "" : ` (${totalLines} lines)`}.]`,
    );

  if (window.lineCut)
    notes.push(
      `[Line ${window.startLine} exceeds 50 KiB and was cut; use a shell command such as cut or head -c to read the rest.]`,
    );

  if (window.nextOffset !== undefined)
    notes.push(
      `[Showing lines ${window.startLine}-${window.endLine}. Use offset=${window.nextOffset} to continue.]`,
    );

  if (!notes.length) return window.text;

  return `${window.text}${window.text.endsWith("\n") || !window.text ? "" : "\n"}\n${notes.join("\n")}`;
}
