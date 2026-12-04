import {mkdir, readFile, rename, writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {emptyData, validateData} from './schema.js';

// One JSON file. A missing file reads as an empty store; saves replace the
// file atomically so a crash never leaves half a store behind.
export class FileStore {
  constructor(file) {
    this.file = path.resolve(file);
  }

  async load() {
    let text;
    try {
      text = await readFile(this.file, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') return emptyData();
      throw error;
    }
    return validateData(JSON.parse(text));
  }

  async save(data) {
    validateData(data);
    await mkdir(path.dirname(this.file), {recursive: true});
    const temp = `${this.file}.${process.pid}.tmp`;
    await writeFile(temp, JSON.stringify(data, null, 2) + '\n');
    await rename(temp, this.file);
  }
}

// --store wins, then TOCK_STORE, then ~/.tock.json.
export function locateStore(option, env = process.env) {
  if (option) return path.resolve(option);
  if (env.TOCK_STORE) return path.resolve(env.TOCK_STORE);
  return path.join(os.homedir(), '.tock.json');
}
