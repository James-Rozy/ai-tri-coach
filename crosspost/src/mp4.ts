// Instagram wants the moov atom at the front of the file ("fast start"). iPhone and CapCut
// exports often put it at the end, so we check the box order and remux (no re-encode) if needed.

import { execFileSync } from "node:child_process";
import { closeSync, openSync, readSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

/** Top-level MP4/MOV box types in file order. */
export function topLevelBoxes(file: string): string[] {
  const fd = openSync(file, "r");
  const size = statSync(file).size;
  const boxes: string[] = [];
  const head = Buffer.alloc(16);
  try {
    let pos = 0;
    while (pos + 8 <= size && boxes.length < 50) {
      readSync(fd, head, 0, 16, pos);
      let len = head.readUInt32BE(0);
      const type = head.toString("latin1", 4, 8);
      if (len === 1) len = Number(head.readBigUInt64BE(8));
      else if (len === 0) len = size - pos;
      if (len < 8) break;
      boxes.push(type);
      pos += len;
    }
  } finally {
    closeSync(fd);
  }
  return boxes;
}

export function isFastStart(file: string): boolean {
  const boxes = topLevelBoxes(file);
  const moov = boxes.indexOf("moov");
  const mdat = boxes.indexOf("mdat");
  return moov >= 0 && (mdat < 0 || moov < mdat);
}

/** Returns a fast-start copy of the video (or the original if it already is one). Needs ffmpeg. */
export function fastStartCopy(file: string): string {
  if (isFastStart(file)) return file;
  const out = join(tmpdir(), `faststart-${Date.now()}-${basename(file).replace(/\.[^.]+$/, "")}.mp4`);
  try {
    execFileSync("ffmpeg", ["-v", "error", "-y", "-i", file, "-c", "copy", "-movflags", "+faststart", out], { stdio: "inherit" });
  } catch (e) {
    const missing = (e as NodeJS.ErrnoException).code === "ENOENT";
    throw new Error(missing
      ? "This video needs a quick remux for Instagram (moov atom at the end), which needs ffmpeg. Run: brew install ffmpeg"
      : `ffmpeg couldn't remux the video: ${(e as Error).message}`);
  }
  return out;
}
