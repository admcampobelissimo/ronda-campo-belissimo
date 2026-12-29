// Checklists de festa guardados no aparelho até serem enviados, e uma cópia
// da lista de espaços e festas para funcionar sem internet.
function withStore(store, mode, run) {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open("festasCB_db", 1);
    open.onupgradeneeded = () => {
      open.result.createObjectStore("inspections", { keyPath: "id" });
      open.result.createObjectStore("cache");
    };
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction(store, mode);
      const req = run(tx.objectStore(store));
      tx.oncomplete = () => { db.close(); resolve(req.result); };
      tx.onabort = tx.onerror = () => { db.close(); reject(tx.error); };
    };
  });
}

export const putInspection = (rec) => withStore("inspections", "readwrite", (s) => s.put(rec));
export const deleteInspection = (id) => withStore("inspections", "readwrite", (s) => s.delete(id));
export const getInspections = () => withStore("inspections", "readonly", (s) => s.getAll());
export const putCache = (key, value) => withStore("cache", "readwrite", (s) => s.put(value, key));
export const getCache = (key) => withStore("cache", "readonly", (s) => s.get(key));
