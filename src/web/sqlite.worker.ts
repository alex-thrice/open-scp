import initSqlJs from 'sql.js';
import wasmUrl from 'sql.js/dist/sql-wasm-browser.wasm?url';
import { readDesktopDatabase } from './readDesktopDatabase';

self.onmessage = async ({ data: file }: MessageEvent<File>) => {
  try {
    const sql = await initSqlJs({ locateFile: () => wasmUrl });
    const database = new sql.Database(new Uint8Array(await file.arrayBuffer()));
    try {
      self.postMessage(readDesktopDatabase(database));
    } finally {
      database.close();
    }
  } catch {
    self.postMessage(null);
  }
};
