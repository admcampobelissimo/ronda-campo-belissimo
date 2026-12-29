// Turnos da portaria guardados no aparelho até serem totalmente enviados.
// Banco separado do da ronda de propósito: "Iniciar Nova Ronda" limpa as
// fotos e a fila da ronda, e não pode levar junto ocorrências da portaria.
const STORE = "reports";

function withStore(mode, run) {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open("portariaCB_db", 1);
    open.onupgradeneeded = () => open.result.createObjectStore(STORE, { keyPath: "id" });
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction(STORE, mode);
      const req = run(tx.objectStore(STORE));
      tx.oncomplete = () => { db.close(); resolve(req.result); };
      tx.onabort = tx.onerror = () => { db.close(); reject(tx.error); };
    };
  });
}

export const putReport = (report) => withStore("readwrite", (s) => s.put(report));
export const deleteReport = (id) => withStore("readwrite", (s) => s.delete(id));
export const getReports = () => withStore("readonly", (s) => s.getAll());
