// 녹음 중인 음성을 이 브라우저(IndexedDB)에 임시로 둔다. 저장소에 올라가면 지운다.

const opened = new Promise((resolve, reject) => {
  const request = indexedDB.open("meeting-recorder", 1);
  request.onupgradeneeded = () => {
    request.result.createObjectStore("recordings", { keyPath: "id" });
    request.result.createObjectStore("chunks"); // 키: [녹음 id, 순서]
  };
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error);
});

async function run(mode, action) {
  const transaction = (await opened).transaction(["recordings", "chunks"], mode);
  const request = action(transaction.objectStore("recordings"), transaction.objectStore("chunks"));
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve(request?.result);
    transaction.onabort = () => reject(transaction.error);
  });
}

const chunksOf = (id) => IDBKeyRange.bound([id], [id, []]);

export const saveChunk = (recording, order, chunk) => run("readwrite", (recordings, chunks) => {
  recordings.put(recording);
  chunks.put(chunk, [recording.id, order]);
});

export const listLocal = () => run("readonly", (recordings) => recordings.getAll());

export const localAudio = async (recording) =>
  new Blob(await run("readonly", (_, chunks) => chunks.getAll(chunksOf(recording.id))), { type: recording.mimeType });

export const removeLocal = (id) => run("readwrite", (recordings, chunks) => {
  recordings.delete(id);
  chunks.delete(chunksOf(id));
});
