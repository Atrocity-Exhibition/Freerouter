import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { atomicWriteFile } from "../../src/util/atomic-write";

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "freerouter-atomic-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("atomicWriteFile", () => {
  it("writes privately with no temporary leftovers", async () => {
    const target = join(dir, "nested", "file.txt");
    await atomicWriteFile(target, "hello");

    expect(await readFile(target, "utf8")).toBe("hello");
    expect((await stat(target)).mode & 0o777).toBe(0o600);
    expect((await readdir(join(dir, "nested"))).filter((entry) => entry.includes(".tmp-"))).toEqual(
      [],
    );
  });

  it("replaces existing content", async () => {
    const target = join(dir, "file.txt");
    await writeFile(target, "old", "utf8");
    await atomicWriteFile(target, "new");

    expect(await readFile(target, "utf8")).toBe("new");
  });

  it("cleans up the temporary file when the rename fails", async () => {
    const target = join(dir, "target");
    await mkdir(target);

    await expect(atomicWriteFile(target, "data")).rejects.toThrow();
    expect((await readdir(dir)).filter((entry) => entry.includes(".tmp-"))).toEqual([]);
  });
});
