/*
 * Copyright (c) 2026 Wenhao Ji <predator.ray@gmail.com>
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 *
 */

import { LogEntry, RaftPersistentState } from '../types';

import { RaftLog } from './RaftLog';

export interface StorageRaftLogOptions {
  /**
   * Called once when a write to storage fails (typically `QuotaExceededError`). The log then keeps
   * working in memory; see {@link StorageRaftLog.degraded}.
   */
  onStorageError?: (error: unknown) => void;
}

/**
 * Common base class for Storage-backed Raft log implementations (localStorage or sessionStorage).
 *
 * Storage layout (all keys prefixed with `{prefix}`):
 *   `{prefix}:state`          → JSON of RaftPersistentState
 *   `{prefix}:log:length`     → number of log entries
 *   `{prefix}:log:{index}`    → JSON of LogEntry at 1-based index
 *
 * Storage quotas are small (about 5 MB), and a long-running cluster can outgrow them. Instead of
 * throwing from inside the Raft node, the first failed write switches the log to an in-memory copy
 * of its last consistent state, and the stored entries are removed (a reload then starts with an
 * empty log and catches up from the leader instead of resuming from a log with entries missing).
 * The persistent state (term and vote) is small and is still written on a best-effort basis.
 */
export abstract class StorageRaftLog<T = unknown> implements RaftLog<T> {
  protected readonly prefix: string;
  private fallback: {
    state: RaftPersistentState;
    entries: LogEntry<T>[];
  } | null = null;

  constructor(
    protected readonly storage: Storage,
    namespace: string,
    private readonly options: StorageRaftLogOptions = {}
  ) {
    this.prefix = `dandelion-raft:${namespace}`;
  }

  /** True once a storage write failed and the log is kept in memory only */
  get degraded(): boolean {
    return this.fallback !== null;
  }

  // --- Persistent state ---

  loadState(): RaftPersistentState {
    if (this.fallback) return { ...this.fallback.state };
    return this.readState();
  }

  saveState(state: RaftPersistentState): void {
    if (this.fallback) {
      this.fallback.state = { ...state };
      try {
        this.storage.setItem(`${this.prefix}:state`, JSON.stringify(state));
      } catch {
        // best effort only while degraded
      }
      return;
    }
    this.write(
      () => this.storage.setItem(`${this.prefix}:state`, JSON.stringify(state)),
      (memory) => (memory.state = { ...state })
    );
  }

  // --- Log operations ---

  length(): number {
    if (this.fallback) return this.fallback.entries.length;
    return this.storedLength();
  }

  protected setLength(len: number): void {
    this.storage.setItem(`${this.prefix}:log:length`, String(len));
  }

  getEntry(index: number): LogEntry<T> | undefined {
    if (index < 1 || index > this.length()) return undefined;
    if (this.fallback) return this.fallback.entries[index - 1];
    const raw = this.storage.getItem(`${this.prefix}:log:${index}`);
    return raw ? JSON.parse(raw) : undefined;
  }

  getTerm(index: number): number {
    return this.getEntry(index)?.term ?? 0;
  }

  append(entries: LogEntry<T>[]): void {
    this.write(
      () => {
        const start = this.storedLength();
        let len = start;
        try {
          for (const entry of entries) {
            len++;
            this.storage.setItem(
              `${this.prefix}:log:${len}`,
              JSON.stringify(entry)
            );
          }
          this.setLength(len);
        } catch (error) {
          // undo the partial write: the stored length still points at the last complete entry
          for (let i = start + 1; i <= len; i++) {
            this.storage.removeItem(`${this.prefix}:log:${i}`);
          }
          throw error;
        }
      },
      (memory) => memory.entries.push(...entries)
    );
  }

  truncateFrom(index: number): void {
    if (index < 1) return;
    this.write(
      () => {
        const len = this.storedLength();
        for (let i = index; i <= len; i++) {
          this.storage.removeItem(`${this.prefix}:log:${i}`);
        }
        this.setLength(index - 1);
      },
      (memory) =>
        (memory.entries.length = Math.min(memory.entries.length, index - 1))
    );
  }

  getEntries(startIndex: number, endIndex: number): LogEntry<T>[] {
    const len = this.length();
    if (startIndex > endIndex || startIndex > len) return [];
    const result: LogEntry<T>[] = [];
    const end = Math.min(endIndex, len);
    for (let i = startIndex; i <= end; i++) {
      const entry = this.getEntry(i);
      if (entry) result.push(entry);
    }
    return result;
  }

  lastIndex(): number {
    return this.length();
  }

  lastTerm(): number {
    const len = this.length();
    if (len === 0) return 0;
    return this.getTerm(len);
  }

  /** Remove all stored data for this namespace from storage */
  clear(): void {
    this.removeStoredLog();
    this.storage.removeItem(`${this.prefix}:state`);
    if (this.fallback) {
      this.fallback = {
        state: { currentTerm: 0, votedFor: null },
        entries: [],
      };
    }
  }

  // --- Internals ---

  private readState(): RaftPersistentState {
    const raw = this.storage.getItem(`${this.prefix}:state`);
    if (!raw) return { currentTerm: 0, votedFor: null };
    return JSON.parse(raw);
  }

  private storedLength(): number {
    const raw = this.storage.getItem(`${this.prefix}:log:length`);
    return raw ? parseInt(raw, 10) : 0;
  }

  private removeStoredLog(): void {
    const len = this.storedLength();
    for (let i = 1; i <= len; i++) {
      this.storage.removeItem(`${this.prefix}:log:${i}`);
    }
    this.storage.removeItem(`${this.prefix}:log:length`);
  }

  /**
   * Run a storage mutation; if it throws, switch to memory and apply the same change there.
   * The stored length is only updated after all entries are written, so the stored log is always
   * a consistent prefix to copy from.
   */
  private write(
    toStorage: () => void,
    toMemory: (memory: {
      state: RaftPersistentState;
      entries: LogEntry<T>[];
    }) => void
  ): void {
    if (!this.fallback) {
      try {
        toStorage();
        return;
      } catch (error) {
        this.degrade(error);
      }
    }
    toMemory(this.fallback!);
  }

  private degrade(error: unknown): void {
    const entries: LogEntry<T>[] = [];
    const len = this.storedLength();
    for (let i = 1; i <= len; i++) {
      entries.push(
        JSON.parse(this.storage.getItem(`${this.prefix}:log:${i}`)!)
      );
    }
    this.fallback = { state: this.readState(), entries };
    // free the space, and make sure a reload never resumes from an incomplete log
    this.removeStoredLog();
    this.options.onStorageError?.(error);
  }
}
