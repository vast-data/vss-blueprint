import { Injectable, inject } from '@angular/core';
import { VideoService } from './video.service';

export enum ClipPriority {
  /** Cards on or near the screen. */
  Background = 0,
  /** The clip the player needs next. */
  Next = 1,
  /** The user is hovering over it or has opened it. */
  Urgent = 2,
}

export interface ClipHandle {
  /** Local URL of the whole clip. Valid until release(). Rejects if it cannot be loaded. */
  readonly url: Promise<string>;
  setPriority(priority: ClipPriority): void;
  release(): void;
}

interface Entry {
  source: string;
  state: 'queued' | 'loading' | 'ready';
  order: number;
  handles: Map<ClipHandle, ClipPriority>;
  abort: AbortController;
  received: number;
  total: number;
  blobUrl: string;
  lastUsed: number;
  promise: Promise<string>;
  resolve: (url: string) => void;
  reject: (reason: unknown) => void;
}

const MAX_PARALLEL = 3;
const MAX_CACHE_BYTES = 300 * 1024 * 1024;
const MAX_CLIP_BYTES = 60 * 1024 * 1024;

/**
 * Downloads each clip once and shares it between cards and the player.
 * A clip nobody holds is dropped from the queue, or kept for reuse until space is needed.
 */
@Injectable({ providedIn: 'root' })
export class ClipCacheService {
  private videoService = inject(VideoService);
  private entries = new Map<string, Entry>();
  private counter = 0;
  private active = 0;
  private holds = 0;
  private token = '';

  acquire(source: string, priority: ClipPriority): ClipHandle {
    this.syncToken();
    let entry = this.entries.get(source);
    if (!entry) {
      entry = this.createEntry(source);
      this.entries.set(source, entry);
    }
    const held = entry;
    const handle: ClipHandle = {
      url: held.promise,
      setPriority: (next) => {
        if (!held.handles.has(handle)) return;
        held.handles.set(handle, next);
        this.pump();
      },
      release: () => this.release(held, handle),
    };
    held.handles.set(handle, priority);
    held.lastUsed = ++this.counter;
    this.pump();
    return handle;
  }

  /**
   * For the player. Returns the clip when it is here or at least half downloaded.
   * Otherwise returns null: streaming starts sooner than waiting for the whole file,
   * so the background download of the same clip is stopped.
   */
  acquireForPlayback(source: string): ClipHandle | null {
    const entry = this.entries.get(source);
    if (!entry) return null;
    const nearlyHere =
      entry.state === 'ready' ||
      (entry.state === 'loading' && entry.total > 0 && entry.received >= entry.total / 2);
    if (nearlyHere) return this.acquire(source, ClipPriority.Urgent);
    this.drop(entry, new Error('Streaming instead'));
    this.pump();
    return null;
  }

  /** Start no new background downloads until the returned function is called. */
  holdBackground(): () => void {
    this.holds++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.holds--;
      this.pump();
    };
  }

  private createEntry(source: string): Entry {
    let resolve!: (url: string) => void;
    let reject!: (reason: unknown) => void;
    const promise = new Promise<string>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    // Released clips reject with nobody listening.
    promise.catch(() => undefined);
    return {
      source,
      state: 'queued',
      order: ++this.counter,
      handles: new Map(),
      abort: new AbortController(),
      received: 0,
      total: 0,
      blobUrl: '',
      lastUsed: 0,
      promise,
      resolve,
      reject,
    };
  }

  private release(entry: Entry, handle: ClipHandle): void {
    if (!entry.handles.delete(handle) || entry.handles.size > 0) return;
    if (this.entries.get(entry.source) !== entry) {
      if (entry.blobUrl) URL.revokeObjectURL(entry.blobUrl);
      return;
    }
    if (entry.state === 'ready') {
      entry.lastUsed = ++this.counter;
      this.evict();
    } else {
      this.drop(entry, new Error('Released'));
    }
    this.pump();
  }

  private priorityOf(entry: Entry): ClipPriority {
    return Math.max(...entry.handles.values());
  }

  private pump(): void {
    for (;;) {
      let next: Entry | undefined;
      for (const entry of this.entries.values()) {
        if (entry.state !== 'queued' || !entry.handles.size) continue;
        const diff = next ? this.priorityOf(entry) - this.priorityOf(next) : 1;
        if (diff > 0 || (diff === 0 && entry.order < next!.order)) next = entry;
      }
      if (!next) return;
      // An urgent clip gets one extra slot instead of waiting for a background one.
      const urgent = this.priorityOf(next) === ClipPriority.Urgent;
      const allowed = urgent ? MAX_PARALLEL + 1 : this.holds > 0 ? 0 : MAX_PARALLEL;
      if (this.active >= allowed) return;
      void this.load(next);
    }
  }

  private async load(entry: Entry): Promise<void> {
    entry.state = 'loading';
    this.active++;
    try {
      const response = await fetch(this.videoService.getStreamUrl(entry.source, this.token), {
        signal: entry.abort.signal,
      });
      if (!response.ok || !response.body) throw new Error(`Clip request failed: ${response.status}`);
      entry.total = Number(response.headers.get('Content-Length')) || 0;
      if (entry.total > MAX_CLIP_BYTES) throw new Error('Clip too large to preload');

      const parts: BlobPart[] = [];
      const reader = response.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        parts.push(value);
        entry.received += value.byteLength;
        if (entry.received > MAX_CLIP_BYTES) throw new Error('Clip too large to preload');
      }
      if (this.entries.get(entry.source) !== entry) return;

      const type = response.headers.get('Content-Type') ?? 'video/mp4';
      entry.blobUrl = URL.createObjectURL(new Blob(parts, { type }));
      entry.state = 'ready';
      entry.resolve(entry.blobUrl);
      this.evict();
    } catch (err) {
      this.drop(entry, err);
    } finally {
      this.active--;
      this.pump();
    }
  }

  private drop(entry: Entry, reason: unknown): void {
    if (this.entries.get(entry.source) === entry) this.entries.delete(entry.source);
    entry.abort.abort();
    entry.reject(reason);
    // A clip still on screen keeps its URL until its last holder lets go.
    if (entry.blobUrl && !entry.handles.size) URL.revokeObjectURL(entry.blobUrl);
  }

  private evict(): void {
    const ready = [...this.entries.values()].filter((e) => e.state === 'ready');
    let bytes = ready.reduce((sum, e) => sum + e.received, 0);
    const idle = ready.filter((e) => !e.handles.size).sort((a, b) => a.lastUsed - b.lastUsed);
    for (const entry of idle) {
      if (bytes <= MAX_CACHE_BYTES) return;
      bytes -= entry.received;
      this.drop(entry, new Error('Evicted'));
    }
  }

  /** Clips loaded for one login are not reused by the next. */
  private syncToken(): void {
    const token = localStorage.getItem('video_lab_token') ?? '';
    if (token === this.token) return;
    this.token = token;
    for (const entry of [...this.entries.values()]) this.drop(entry, new Error('Login changed'));
  }
}
