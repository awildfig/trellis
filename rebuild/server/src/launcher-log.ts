/** The Unix launcher's stdout and stderr pipe, kept to two 5 MiB files. */
import { appendFileSync, closeSync, ftruncateSync, openSync, readSync, renameSync, statSync, writeFileSync } from "node:fs";

const limit = 5 * 1024 * 1024;
const file = process.argv[2];
const previous = `${file}.1`;
const sizeOf = (path: string) => statSync(path, { throwIfNoEntry: false })?.size ?? 0;

/** Older launchers may have left a large log. Preserve its newest bytes. */
function keepTail(path: string): void {
  const size = sizeOf(path);
  if (size <= limit) return;
  const fd = openSync(path, "r+");
  try {
    const tail = Buffer.allocUnsafe(limit);
    const read = readSync(fd, tail, 0, limit, size - limit);
    writeFileSync(fd, tail.subarray(0, read));
    ftruncateSync(fd, read);
  } finally {
    closeSync(fd);
  }
}

// Service managers may signal the whole process group. Finish reading until
// the server closes its output, so its shutdown messages are recorded too.
for (const signal of ["SIGTERM", "SIGINT"] as const) process.on(signal, () => {});

let initialised = false;
let reported = false;
for await (const chunk of process.stdin) {
  try {
    if (!initialised) {
      keepTail(previous);
      initialised = true;
    }
    for (let offset = 0; offset < chunk.length;) {
      let size = sizeOf(file);
      if (size >= limit) {
        renameSync(file, previous);
        keepTail(previous);
        size = 0;
      }
      const end = Math.min(chunk.length, offset + limit - size);
      appendFileSync(file, chunk.subarray(offset, end), { mode: 0o600 });
      offset = end;
    }
    reported = false;
  } catch (error) {
    // Keep draining even when the disk is unavailable; retry on the next output.
    if (!reported) console.error(`[launcher] Could not write ${file}: ${(error as Error).message}`);
    reported = true;
    initialised = false;
  }
}
