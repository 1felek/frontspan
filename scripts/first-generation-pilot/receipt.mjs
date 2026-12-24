import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import process from "node:process";

export async function retainReceipt(root, directory, path, receipt) {
  const location = relative(root, directory);
  if (
    !isAbsolute(directory) ||
    !isAbsolute(path) ||
    resolve(path) !== path ||
    dirname(path) !== directory ||
    (location !== ".." && !location.startsWith(`..${sep}`)) ||
    (await realpath(directory)) !== directory
  )
    throw new Error("Invalid receipt destination");

  const { O_RDONLY, O_DIRECTORY, O_NOFOLLOW, O_WRONLY, O_CREAT, O_EXCL } =
    constants;
  const parent = await open(directory, O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
  try {
    const before = await parent.stat();
    if (before.uid !== process.geteuid() || (before.mode & 0o777) !== 0o700)
      throw new Error("Invalid receipt directory");
    const file = await open(
      path,
      O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW,
      0o600,
    );
    try {
      const created = await file.stat();
      if (
        !created.isFile() ||
        created.uid !== before.uid ||
        (created.mode & 0o777) !== 0o600
      )
        throw new Error("Invalid receipt permissions");
      await file.writeFile(`${JSON.stringify(receipt)}\n`);
      await file.sync();
      const [after, retained] = await Promise.all([
        lstat(directory),
        lstat(path),
      ]);
      if (
        after.dev !== before.dev ||
        after.ino !== before.ino ||
        after.mode !== before.mode ||
        after.uid !== before.uid ||
        retained.dev !== created.dev ||
        retained.ino !== created.ino ||
        retained.mode !== created.mode ||
        retained.uid !== created.uid ||
        (await realpath(directory)) !== directory
      )
        throw new Error("Receipt destination changed");
      await parent.sync();
      return retained;
    } finally {
      await file.close();
    }
  } finally {
    await parent.close();
  }
}
