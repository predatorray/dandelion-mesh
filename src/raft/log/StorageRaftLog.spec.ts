import test from 'ava';

import { StorageRaftLog, StorageRaftLogOptions } from './StorageRaftLog';
import { runStorageRaftLogTests } from './StorageRaftLog.test-util';

/** Storage that throws QuotaExceededError when `fail(key, value)` says so */
class FlakyStorage implements Storage {
  store = new Map<string, string>();
  fail: (key: string, value: string) => boolean = () => false;

  getItem(key: string): string | null {
    return this.store.has(key) ? this.store.get(key)! : null;
  }

  setItem(key: string, value: string): void {
    if (this.fail(key, value)) {
      throw new Error('QuotaExceededError');
    }
    this.store.set(key, String(value));
  }

  removeItem(key: string): void {
    this.store.delete(key);
  }

  clear(): void {
    this.store.clear();
  }

  key(index: number): string | null {
    return [...this.store.keys()][index] ?? null;
  }

  get length(): number {
    return this.store.size;
  }

  logKeys(): string[] {
    return [...this.store.keys()].filter((k) => k.includes(':log:'));
  }
}

class TestLog extends StorageRaftLog<string> {
  constructor(
    storage: Storage,
    namespace: string,
    options?: StorageRaftLogOptions
  ) {
    super(storage, namespace, options);
  }
}

const entry = (term: number, command: string) => ({ term, command });

test('behaves like any storage log while writes succeed', (t) => {
  const storage = new FlakyStorage();
  runStorageRaftLogTests(t, (ns) => new TestLog(storage, ns));
  t.false(new TestLog(storage, 'x').degraded);
});

test('a failed append switches to memory without throwing or losing entries', (t) => {
  const storage = new FlakyStorage();
  const errors: unknown[] = [];
  const log = new TestLog(storage, 'quota', {
    onStorageError: (e) => errors.push(e),
  });
  log.saveState({ currentTerm: 2, votedFor: 'a' });
  log.append([entry(1, 'a'), entry(1, 'b')]);

  // the storage is "full" from now on for log entries
  storage.fail = (key) => key.includes(':log:');
  t.notThrows(() => log.append([entry(2, 'c'), entry(2, 'd')]));

  t.true(log.degraded);
  t.is(errors.length, 1);
  t.deepEqual(
    log.getEntries(1, 10).map((e) => e.command),
    ['a', 'b', 'c', 'd']
  );
  t.is(log.lastIndex(), 4);
  t.is(log.lastTerm(), 2);
  t.is(log.getEntry(5), undefined);
  t.deepEqual(log.loadState(), { currentTerm: 2, votedFor: 'a' });
  // stored entries were removed, so a reload starts with an empty log
  t.deepEqual(storage.logKeys(), []);

  // keeps working in memory
  log.append([entry(3, 'e')]);
  log.truncateFrom(3);
  t.deepEqual(
    log.getEntries(1, 10).map((e) => e.command),
    ['a', 'b']
  );
  log.truncateFrom(0);
  t.is(log.length(), 2);
  t.is(errors.length, 1);

  // the vote/term is still persisted (best effort) and survives a reload
  log.saveState({ currentTerm: 3, votedFor: 'b' });
  t.deepEqual(log.loadState(), { currentTerm: 3, votedFor: 'b' });
  const reloaded = new TestLog(storage, 'quota');
  t.is(reloaded.length(), 0);
  t.deepEqual(reloaded.loadState(), { currentTerm: 3, votedFor: 'b' });
});

test('a partially written batch is cleaned up', (t) => {
  const storage = new FlakyStorage();
  const log = new TestLog(storage, 'partial');
  log.append([entry(1, 'a')]);
  // the second entry of the next batch does not fit
  storage.fail = (key) => key.endsWith(':log:3');
  log.append([entry(1, 'b'), entry(1, 'c'), entry(1, 'd')]);
  t.true(log.degraded);
  t.deepEqual(
    log.getEntries(1, 10).map((e) => e.command),
    ['a', 'b', 'c', 'd']
  );
  t.deepEqual(storage.logKeys(), []);
});

test('failures in saveState and truncateFrom also degrade gracefully', (t) => {
  const storage = new FlakyStorage();
  const log = new TestLog(storage, 'state');
  log.append([entry(1, 'a'), entry(1, 'b'), entry(1, 'c')]);
  storage.fail = (key) => key.endsWith(':log:length');
  t.notThrows(() => log.truncateFrom(2));
  t.true(log.degraded);
  t.deepEqual(
    log.getEntries(1, 10).map((e) => e.command),
    ['a']
  );

  const storage2 = new FlakyStorage();
  const log2 = new TestLog(storage2, 'state2');
  storage2.fail = () => true;
  t.notThrows(() => log2.saveState({ currentTerm: 5, votedFor: 'z' }));
  t.true(log2.degraded);
  t.deepEqual(log2.loadState(), { currentTerm: 5, votedFor: 'z' });
  // still failing while degraded: swallowed
  t.notThrows(() => log2.saveState({ currentTerm: 6, votedFor: null }));
  t.deepEqual(log2.loadState(), { currentTerm: 6, votedFor: null });
});

test('clear() empties a degraded log', (t) => {
  const storage = new FlakyStorage();
  const log = new TestLog(storage, 'clear');
  storage.fail = (key) => key.includes(':log:');
  log.saveState({ currentTerm: 1, votedFor: 'x' });
  log.append([entry(1, 'a')]);
  t.true(log.degraded);
  log.clear();
  t.is(log.length(), 0);
  t.deepEqual(log.loadState(), { currentTerm: 0, votedFor: null });
  t.is(storage.getItem('dandelion-raft:clear:state'), null);
});
