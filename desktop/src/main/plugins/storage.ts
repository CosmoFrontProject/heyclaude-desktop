import { lstatSync } from "node:fs";
import path from "node:path";
import { isObject, readStateFile, writePrivateAtomic } from "../state-files";
import { validId } from "./manifest";

export function readDictionary(file: string, maxBytes = Infinity): Record<string, unknown> {
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.nlink !== 1 || stat.size > maxBytes)) throw new Error("插件状态文件无效");
  return Object.assign(Object.create(null), readStateFile(file, data => {
    const obj: unknown = JSON.parse(data.toString());
    if (!isObject(obj)) throw new Error();
    return obj;
  }));
}

export function pluginStorage(root: string, id: string, key: unknown, change?: { value: unknown }) {
  if (!validId(id) || typeof key !== "string" || !key || key.length > 128) throw new Error("存储键无效");
  const directory = path.join(root, "plugins-data");
  const stat = lstatSync(directory, { throwIfNoEntry: false });
  if (stat && !stat.isDirectory()) throw new Error("插件存储目录无效");
  const file = path.join(directory, id + ".json");
  const data = readDictionary(file, 65536);
  if (change) {
    data[key] = change.value;
    const json = JSON.stringify(data);
    if (Buffer.byteLength(json) > 65536) throw new Error("存储超过 64 KiB");
    writePrivateAtomic(file, json);
  }
  return data[key] ?? null;
}
