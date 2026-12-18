// 大曲库的路径与哈希可能超过 localStorage 配额，只将发布记录放在 localStorage。
async function cacheFile(value?: string): Promise<string | undefined> {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const req = indexedDB.open('musix-hashes', 1);
        req.onupgradeneeded = () => req.result.createObjectStore('cache');
        req.onerror = () => reject(req.error);
        req.onsuccess = () => resolve(req.result);
    });
    try {
        return await new Promise<string | undefined>((resolve, reject) => {
            const tx = db.transaction('cache', value === undefined ? 'readonly' : 'readwrite');
            const store = tx.objectStore('cache');
            const read = value === undefined ? store.get('files') : undefined;
            if (value !== undefined) store.put(value, 'files');
            tx.oncomplete = () => resolve(read?.result);
            tx.onabort = () => reject(tx.error);
        });
    } finally {
        db.close();
    }
}
export { cacheFile };
