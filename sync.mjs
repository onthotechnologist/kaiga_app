export function createSync({ api, read, write, apply, validate, onStatus, uuid, isEmpty = () => false, delay = 700 }) {
  let record = read() || { snapshot: null, revision: null, dirty: false, pending: null, conflict: null, backup: null };
  let running = null;
  let timer;
  let closed = false;
  const show = (status, error) => onStatus(status, record, error);
  const persist = () => write(record);
  const clone = value => validate(structuredClone(value));
  const applySnapshot = value => apply(value === null ? null : clone(value));
  const same = (left, right) => JSON.stringify(left) === JSON.stringify(right);

  function conflict(remote) {
    record.conflict = { revision: remote.revision, snapshot: remote.state };
    record.pending = null;
    persist();
    show('conflict');
  }

  function accept(remote) {
    record.snapshot = remote.state === null ? null : clone(remote.state);
    record.revision = remote.revision;
    record.dirty = false;
    record.pending = null;
    record.conflict = null;
    persist();
    applySnapshot(record.snapshot);
    show('synced');
  }

  async function pull() {
    const remote = await api.read();
    if (closed) return;
    if (remote.state !== null) remote.state = clone(remote.state);
    if (record.dirty) {
      if (record.revision === null && remote.revision === 0) record.revision = 0;
      else if (record.revision !== remote.revision) {
        conflict(remote);
        return;
      }
    } else if (record.revision !== remote.revision) {
      accept(remote);
    }
    persist();
  }

  async function push() {
    if (!record.pending) {
      record.pending = {
        revision: record.revision,
        snapshot: clone(record.snapshot),
        id: uuid()
      };
      persist();
    }
    const outgoing = record.pending;
    const result = await api.write(outgoing);
    if (closed) return;
    if (result.status === 'conflict') {
      if (result.state !== null) result.state = clone(result.state);
      conflict(result);
      return;
    }
    if (result.status !== 'saved' || !Number.isSafeInteger(result.revision)) {
      throw new Error('Сервер вернул неизвестный ответ.');
    }
    record.revision = result.revision;
    record.dirty = !same(record.snapshot, outgoing.snapshot);
    record.pending = null;
    persist();
  }

  function run(refresh = false) {
    if (closed) return Promise.resolve();
    if (running) return running;
    clearTimeout(timer);
    running = Promise.resolve().then(async () => {
      if (record.conflict) return show('conflict');
      try {
        show('syncing');
        if (record.revision === null || (refresh && !record.dirty)) await pull();
        while (!closed && record.dirty && !record.conflict) await push();
        if (!closed && !record.conflict) show('synced');
      } catch (error) {
        if (!closed) show('error', error);
      }
    }).finally(() => { running = null; });
    return running;
  }

  return {
    start() {
      applySnapshot(record.snapshot);
      return run(true);
    },
    change(value) {
      if (closed) return;
      const snapshot = clone(value);
      if (same(record.snapshot, snapshot) || (record.snapshot === null && isEmpty(snapshot))) return;
      record.snapshot = snapshot;
      record.dirty = true;
      persist();
      if (record.conflict) return show('conflict');
      show('queued');
      clearTimeout(timer);
      timer = setTimeout(() => run(), delay);
    },
    refresh() { return run(true); },
    resolve(choice) {
      if (!record.conflict || !['remote', 'local'].includes(choice) || closed) return;
      const { revision, snapshot } = record.conflict;
      record.backup = { savedAt: new Date().toISOString(), revision, local: record.snapshot, cloud: snapshot };
      record.conflict = null;
      if (choice === 'remote') {
        accept({ revision, state: snapshot });
        return;
      }
      record.revision = revision;
      record.dirty = true;
      persist();
      return run();
    },
    copies() {
      if (record.conflict) return { revision: record.conflict.revision, local: record.snapshot, cloud: record.conflict.snapshot };
      return record.backup;
    },
    close() {
      closed = true;
      clearTimeout(timer);
    }
  };
}
