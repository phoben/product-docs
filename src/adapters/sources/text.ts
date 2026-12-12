import { createHash } from 'node:crypto';
import type { SnapshotFile, TextSegment } from './selection.ts';

const FULL_LIMIT = 1024 * 1024;
const SEGMENT_LIMIT = 256 * 1024;

function isContinuation(byte: number) {
  return (byte & 0xc0) === 0x80;
}

function segment(bytes: Buffer, offset: number): TextSegment {
  let start = 0, end = bytes.length;
  while (start < end && isContinuation(bytes[start])) start++;
  let last = end - 1;
  while (last >= start && isContinuation(bytes[last])) last--;
  if (last >= start && bytes[last] >= 0xc0) {
    const width = bytes[last] < 0xe0 ? 2 : bytes[last] < 0xf0 ? 3 : 4;
    if (end - last < width) end = last;
  }
  return { start: offset + start, end: offset + end, content: bytes.subarray(start, end).toString('utf8') };
}

/** 全量计算字节摘要，正文只保留预算内的头尾区间。 */
export async function readSnapshotText(path: string, chunks: AsyncIterable<Buffer>): Promise<SnapshotFile | undefined> {
  const sha = createHash('sha256');
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const first: Buffer[] = [];
  const tail = Buffer.alloc(SEGMENT_LIMIT);
  let size = 0, binary = false;
  for await (const bytes of chunks) {
    if (binary) continue;
    if (bytes.includes(0)) { binary = true; continue; }
    try { decoder.decode(bytes, { stream: true }); }
    catch { binary = true; continue; }
    sha.update(bytes);
    if (size < FULL_LIMIT) first.push(Buffer.from(bytes.subarray(0, FULL_LIMIT - size)));
    const ending = bytes.subarray(Math.max(0, bytes.length - tail.length));
    const offset = (size + bytes.length - ending.length) % tail.length;
    const copied = ending.copy(tail, offset);
    ending.copy(tail, 0, copied);
    size += bytes.length;
  }
  if (binary) return;
  try { decoder.decode(); } catch { return; }
  const hash = sha.digest('hex');
  const head = Buffer.concat(first);
  if (size <= FULL_LIMIT) return { path, hash, size, content: head.toString('utf8') };
  const split = size % tail.length;
  const segments = [
    segment(head.subarray(0, SEGMENT_LIMIT), 0),
    segment(Buffer.concat([tail.subarray(split), tail.subarray(0, split)]), size - tail.length),
  ];
  return { path, hash, size, segments, uncovered: [{ start: segments[0].end, end: segments[1].start }] };
}
