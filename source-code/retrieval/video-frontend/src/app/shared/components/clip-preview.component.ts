import {
  AfterViewInit,
  Component,
  ElementRef,
  Input,
  OnChanges,
  OnDestroy,
  SimpleChanges,
  ViewChild,
  inject,
  signal,
} from '@angular/core';
import { MatIconModule } from '@angular/material/icon';
import { MatProgressSpinnerModule } from '@angular/material/progress-spinner';
import { ClipCacheService, ClipHandle, ClipPriority } from '../services/clip-cache.service';
import { VideoService } from '../services/video.service';
import {
  claimHoverPreview,
  playHoverPreview,
  releaseHoverPreview,
  stopHoverPreview,
} from '../utils/video-hover-preview.util';

/**
 * Card picture. Shows a small image right away, loads the clip in the background
 * while the card is near the screen, and plays it on hover.
 */
@Component({
  selector: 'app-clip-preview',
  standalone: true,
  imports: [MatIconModule, MatProgressSpinnerModule],
  template: `
    <video #videoElement class="media" muted loop playsinline preload="auto"></video>
    @if (thumbUrl() && !thumbFailed()) {
      <img
        class="media still"
        [class.hidden]="playing()"
        [src]="thumbUrl()"
        alt=""
        (load)="thumbReady.set(true)"
        (error)="onThumbError()" />
    }
    @if (waiting()) {
      <div class="preview-loading"><mat-spinner diameter="32"></mat-spinner></div>
    }
    @if (!playing() && !waiting() && !thumbReady() && !frameReady()) {
      <div class="play-overlay"><mat-icon>play_circle_filled</mat-icon></div>
    }
  `,
  styles: [`
    :host {
      position: absolute;
      inset: 0;
      display: block;
    }

    .media {
      position: absolute;
      inset: 0;
      width: 100%;
      height: 100%;
      object-fit: cover;
      display: block;
    }

    .still.hidden { visibility: hidden; }

    .preview-loading, .play-overlay {
      position: absolute;
      inset: 0;
      display: flex;
      align-items: center;
      justify-content: center;
      pointer-events: none;
    }

    .preview-loading { background: rgba(0, 0, 0, 0.3); }
    .play-overlay { background: rgba(0, 0, 0, 0.35); }

    .play-overlay mat-icon {
      font-size: 3.5rem;
      width: 3.5rem;
      height: 3.5rem;
      color: #fff;
    }
  `],
})
export class ClipPreviewComponent implements OnChanges, AfterViewInit, OnDestroy {
  private clips = inject(ClipCacheService);
  private videoService = inject(VideoService);
  private host = inject<ElementRef<HTMLElement>>(ElementRef);

  @Input({ required: true }) source = '';
  @ViewChild('videoElement', { static: true }) videoElement!: ElementRef<HTMLVideoElement>;

  thumbUrl = signal('');
  thumbReady = signal(false);
  thumbFailed = signal(false);
  frameReady = signal(false);
  playing = signal(false);
  waiting = signal(false);

  private observer?: IntersectionObserver;
  private nearScreen = false;
  private handle?: ClipHandle;
  private hoverAbort?: AbortController;

  ngOnChanges(changes: SimpleChanges) {
    if (!changes['source']) return;
    this.stop();
    this.unload();
    const token = localStorage.getItem('video_lab_token');
    this.thumbReady.set(false);
    this.thumbFailed.set(false);
    this.thumbUrl.set(token && this.source ? this.videoService.getThumbnailUrl(this.source, token) : '');
    if (this.nearScreen) this.preload();
  }

  ngAfterViewInit() {
    // One screen of margin, so the next row is ready before it is scrolled to.
    this.observer = new IntersectionObserver(
      (records) => {
        this.nearScreen = records[records.length - 1].isIntersecting;
        if (this.nearScreen) {
          this.preload();
        } else {
          this.stop();
          this.unload();
        }
      },
      { rootMargin: '100% 0px' },
    );
    this.observer.observe(this.host.nativeElement);
  }

  ngOnDestroy() {
    this.observer?.disconnect();
    this.stop();
    this.unload();
  }

  async play() {
    if (!this.source) return;
    this.hoverAbort?.abort();
    const abort = new AbortController();
    this.hoverAbort = abort;
    const video = this.videoElement.nativeElement;
    claimHoverPreview(video);
    this.waiting.set(true);
    this.preload(ClipPriority.Urgent);
    try {
      const url = await this.handle!.url;
      if (abort.signal.aborted) return;
      const played = await playHoverPreview(video, url, { signal: abort.signal });
      if (!abort.signal.aborted) this.playing.set(played);
    } catch {
      // The image stays. A later hover tries again.
      if (!abort.signal.aborted) this.unload();
    } finally {
      if (this.hoverAbort === abort) this.waiting.set(false);
    }
  }

  stop() {
    this.hoverAbort?.abort();
    this.hoverAbort = undefined;
    this.waiting.set(false);
    this.playing.set(false);
    this.handle?.setPriority(ClipPriority.Background);
    const video = this.videoElement.nativeElement;
    stopHoverPreview(video);
    releaseHoverPreview(video);
  }

  onThumbError() {
    this.thumbFailed.set(true);
    if (this.handle) this.showFirstFrame(this.handle);
  }

  private preload(priority = ClipPriority.Background) {
    if (!this.source) return;
    if (this.handle) {
      this.handle.setPriority(priority);
      return;
    }
    const handle = this.clips.acquire(this.source, priority);
    this.handle = handle;
    handle.url.catch(() => {
      if (this.handle === handle) this.unload();
    });
    if (this.thumbFailed()) this.showFirstFrame(handle);
  }

  /** Without an image, the clip itself supplies the picture. */
  private showFirstFrame(handle: ClipHandle) {
    handle.url.then(
      (url) => {
        const video = this.videoElement.nativeElement;
        if (this.handle !== handle || video.getAttribute('src') === url) return;
        video.addEventListener('loadeddata', () => this.frameReady.set(true), { once: true });
        video.src = url;
      },
      () => undefined,
    );
  }

  private unload() {
    const video = this.videoElement.nativeElement;
    if (video.hasAttribute('src')) {
      video.removeAttribute('src');
      video.load();
    }
    this.frameReady.set(false);
    this.handle?.release();
    this.handle = undefined;
  }
}
