import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const sha = (...parts: string[]): string => {
  const h = createHash("sha256");
  for (const p of parts) h.update(p).update("\0");
  return h.digest("hex").slice(0, 16);
};

export const toPosix = (p: string): string => p.split(path.sep).join("/");

export const readJson = <T>(file: string): T | undefined => {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw e;
  }
  return JSON.parse(text) as T;
};

/** Files under `.radiosonde/` are local state (caches, backups, results) and never committed. */
export const statePath = (root: string, ...p: string[]): string => path.join(root, ".radiosonde", ...p);

export const writeState = (root: string, rel: string, content: string): void => {
  const file = statePath(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const ignore = statePath(root, ".gitignore");
  if (!fs.existsSync(ignore)) fs.writeFileSync(ignore, "*\n");
  writeAtomic(file, content);
};

export const writeAtomic = (file: string, content: string): void => {
  const mode = fs.existsSync(file) ? fs.statSync(file).mode : undefined;
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, content, mode === undefined ? {} : { mode });
  fs.renameSync(tmp, file);
};
