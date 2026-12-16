export type Pictures = { id?: string; file: File; inline: boolean }[];

// A picked file can disappear on reload. Keep the bytes until receipt or dismissal.
export function pictures(id: string, value?: Pictures | null): Promise<Pictures> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open("wink-waiting-pictures", 1);
    open.onupgradeneeded = () => open.result.createObjectStore("pictures");
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction("pictures", "readwrite");
      const store = tx.objectStore("pictures");
      const read = value === undefined ? store.get(id) : undefined;
      tx.oncomplete = () => resolve(read?.result ?? []);
      tx.onabort = () => reject(tx.error);
      db.close();
      if (value === null) store.delete(id);
      else if (value) store.put(value, id);
    };
  });
}

export function forgetPictures(sendId: string) {
  void pictures(sendId, null).catch(() => {});
}
