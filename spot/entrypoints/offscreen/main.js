// @ts-nocheck
import { onMessage, sendMessage } from "~/utils/messaging";

/**
 * 24 MB; hardlimit for message chunk (base64 string payload)
 */
const hardLimit = 24 * 1024 * 1024; // 24 MB
/** How far past the limit a recording may run before it is ended here. */
const LIMIT_GRACE_MS = 10 * 1000;

function getRecordingSettings(qualityValue) {
  const settingsMap = {
    '4k': {
      audioBitsPerSecond: 192000,
      videoBitsPerSecond: 40000000,
      width: 4096,
      height: 2160,
    },
    '1080p': {
      audioBitsPerSecond: 192000,
      videoBitsPerSecond: 8000000,
      width: 1920,
      height: 1080,
    },
    // @default
    '720p': {
      audioBitsPerSecond: 128000,
      videoBitsPerSecond: 2500000,
      width: 1280,
      height: 720,
    },
    '480p': {
      audioBitsPerSecond: 96000,
      videoBitsPerSecond: 2500000,
      width: 854,
      height: 480,
    },
    '360p': {
      audioBitsPerSecond: 96000,
      videoBitsPerSecond: 1000000,
      width: 640,
      height: 360,
    },
    '240p': {
      audioBitsPerSecond: 64000,
      videoBitsPerSecond: 500000,
      width: 426,
      height: 240,
    },
  };

  const defaultSettings = {
    audioBitsPerSecond: 128000,
    videoBitsPerSecond: 5000000,
    width: 1920,
    height: 1080,
  };

  const { audioBitsPerSecond, videoBitsPerSecond, width, height } =
    settingsMap[qualityValue] || defaultSettings;

  const duration = 3 * 60 * 1000; // 3 minutes

  const mimeTypes = [
    'video/webm;codecs=vp9,opus',
    'video/webm;codecs=vp8,opus',
    'video/webm',
  ];

  let mimeType = mimeTypes[0];
  if (MediaRecorder.isTypeSupported && !MediaRecorder.isTypeSupported(mimeType)) {
    for (let i = 1; i < mimeTypes.length; i++) {
      if (MediaRecorder.isTypeSupported(mimeTypes[i])) {
        mimeType = mimeTypes[i];
        break;
      }
    }
  }

  const constraints = {
    frameRate: { min: 20, max: 30 },
    audio: true,
    video: { width: { ideal: width }, height: { ideal: height } },
  };

  return {
    constraints,
    mimeType,
    // for retry/fallback logic at recorder construction time
    mimeTypeCandidates: mimeTypes,
    audioBitsPerSecond,
    videoBitsPerSecond,
    duration,
  };
}

class ScreenRecorder {
  audioCtx = null;
  mixDest = null;
  tabSource = null;
  micSource = null;

  isRecording = false;
  // recorded time, pauses excluded
  _activeMs = 0;
  _resumedAt = null;
  /** Called when the capture stops without being asked to. */
  onCaptureEnded = null;

  mRecorder = null;
  stream = null;
  videoStream = null;
  audioTrack = null;

  videoBlob = null;
  videoUrl = null;

  _stopPromise = null;
  _stopResolve = null;
  _stopReject = null;

  _effectiveMimeType = null;

  _placeholderAudioCtx = null;
  _placeholderOsc = null;

  constructor() {
    this.chunks = [];
    this.settings = null;
    this.durationInt = null;

    this.recorded = false;
    this._fallbackTried = false;
  }

  init(settings) {
    this.settings = settings;
  }

  get duration() {
    return (
      this._activeMs + (this._resumedAt ? Date.now() - this._resumedAt : 0)
    );
  }

  trackDuration = () => {
    if (!this._resumedAt) this._resumedAt = Date.now();
    if (this.durationInt) return;
    // The recording UI stops at the limit; this is the backstop for when no
    // tab can show that UI, so the video cannot grow without bound.
    this.durationInt = setInterval(() => {
      if (this.duration >= this.settings.duration + LIMIT_GRACE_MS) {
        this._captureEnded();
      }
    }, 1000);
  };

  clearDurationInterval = () => {
    if (this._resumedAt) {
      this._activeMs += Date.now() - this._resumedAt;
      this._resumedAt = null;
    }
    if (this.durationInt) clearInterval(this.durationInt);
    this.durationInt = null;
  };

  _captureEnded = () => {
    if (!this.isRecording) return;
    void this.stop();
    this.onCaptureEnded?.();
  };

  _cleanupAudioGraph = async () => {
    try {
      this.tabSource && this.tabSource.disconnect();
      this.micSource && this.micSource.disconnect();
      this.tabSource = null;
      this.micSource = null;
      this.mixDest = null;

      if (this.audioCtx) {
        try {
          await this.audioCtx.close();
        } catch (e) {}
        this.audioCtx = null;
      }

      if (this._placeholderOsc) {
        try {
          this._placeholderOsc.stop();
        } catch (e) {}
        this._placeholderOsc = null;
      }
      if (this._placeholderAudioCtx) {
        try {
          await this._placeholderAudioCtx.close();
        } catch (e) {}
        this._placeholderAudioCtx = null;
      }
    } catch (e) {
      console.warn('audio cleanup error:', e);
    }
  };

  clearAll() {
    this.clearDurationInterval();

    try {
      if (this.stream) {
        this.stream.getTracks().forEach((t) => {
          try {
            t.stop();
          } catch (e) {}
        });
      }
    } catch (e) {}

    try {
      if (this.videoStream) {
        this.videoStream.getTracks().forEach((t) => {
          try {
            t.stop();
          } catch (e) {}
        });
      }
    } catch (e) {}

    try {
      if (this.audioTrack) {
        try {
          this.audioTrack.stop();
        } catch (e) {}
      }
    } catch (e) {}

    void this._cleanupAudioGraph();

    try {
      if (this.videoUrl) URL.revokeObjectURL(this.videoUrl);
    } catch (e) {}

    this.isRecording = false;
    this._activeMs = 0;
    this._resumedAt = null;

    this.mRecorder = null;
    this.stream = null;
    this.videoStream = null;
    this.audioTrack = null;

    this.videoBlob = null;
    this.videoUrl = null;
    this.chunks = [];

    this.recorded = false;
    this._fallbackTried = false;

    this._stopPromise = null;
    this._stopResolve = null;
    this._stopReject = null;

    this._effectiveMimeType = null;
  }

  pause() {
    if (this.mRecorder && this.isRecording) {
      try {
        this.mRecorder.pause();
      } catch (e) {}
      this.clearDurationInterval();
    }
  }

  resume() {
    if (this.mRecorder && this.isRecording) {
      try {
        this.mRecorder.resume();
      } catch (e) {}
      this.trackDuration();
    }
  }

  muteMicrophone() {
    if (this.audioTrack) this.audioTrack.enabled = false;
  }

  unmuteMicrophone() {
    if (this.audioTrack) this.audioTrack.enabled = true;
  }

  _createStopPromise = () => {
    if (this._stopPromise) return this._stopPromise;
    this._stopPromise = new Promise((resolve, reject) => {
      this._stopResolve = resolve;
      this._stopReject = reject;
    });
    return this._stopPromise;
  };

  async startRecording(type, streamId, microphone = false, audioId) {
    if (!this.settings) throw new Error('Recorder settings not initialized.');
    if (this.isRecording) {
      throw new Error('Called startRecording while recording is in progress.');
    }

    this._activeMs = 0;
    this._resumedAt = null;
    this.recorded = false;
    this._fallbackTried = false;
    this.chunks = [];

    const combinedStream = await this._getStream(type, streamId, microphone, audioId);
    this.stream = combinedStream;

    const recorderOpts = {
      audioBitsPerSecond: this.settings.audioBitsPerSecond,
      videoBitsPerSecond: this.settings.videoBitsPerSecond,
      videoKeyFrameIntervalDuration: 1000,
    };

    const candidates =
      this.settings.mimeTypeCandidates || [this.settings.mimeType].filter(Boolean);

    const tryCreateRecorder = (candidateList) => {
      let lastErr = null;
      for (const mt of candidateList) {
        try {
          if (MediaRecorder.isTypeSupported?.(mt) === false) continue;

          this._effectiveMimeType = mt;

          const rec = new MediaRecorder(combinedStream, {
            ...recorderOpts,
            mimeType: mt,
          });
          return { recorder: rec, lastErr: null };
        } catch (e) {
          lastErr = e;
        }
      }
      return { recorder: null, lastErr };
    };

    const created = tryCreateRecorder(candidates);

    if (created.recorder) {
      this.mRecorder = created.recorder;
    } else {
      this.mRecorder = new MediaRecorder(combinedStream, recorderOpts);
      this._effectiveMimeType = this.mRecorder.mimeType || this.settings.mimeType || '';
    }

    this._createStopPromise();

    this.mRecorder.ondataavailable = this._handleDataAvailable;
    this.mRecorder.onstop = this._handleStop;

    this.mRecorder.onerror = (e) => {
      const domErr = e?.error;
      const msg = String(domErr?.message || '').toLowerCase();
      const isEncodingInitFailure =
        domErr?.name === 'EncodingError' || msg.includes('encoder initialization failed');

      if (isEncodingInitFailure && !this._fallbackTried && this.chunks.length === 0) {
        this._fallbackTried = true;

        try {
          // The failed recorder still fires `stop`; its handler would end the
          // stream the replacement is about to record from.
          const failed = this.mRecorder;
          failed.ondataavailable = null;
          failed.onstop = null;
          failed.onerror = null;
          try {
            if (failed.state !== 'inactive') failed.stop();
          } catch (_) {}

          const webmCandidates = [
            'video/webm;codecs=vp8,opus',
            'video/webm;codecs=vp9,opus',
          ];

          const next = tryCreateRecorder(webmCandidates);

          if (next.recorder) {
            this.mRecorder = next.recorder;
          } else {
            this.mRecorder = new MediaRecorder(combinedStream, recorderOpts);
            this._effectiveMimeType = this.mRecorder.mimeType || this._effectiveMimeType;
          }

          this.mRecorder.ondataavailable = this._handleDataAvailable;
          this.mRecorder.onstop = this._handleStop;
          this.mRecorder.onerror = (err) =>
            console.error('MediaRecorder error:', err, err?.error, this.mRecorder?.mimeType);

          this.mRecorder.start(1000);
          return;
        } catch (fallbackErr) {
          console.error('MediaRecorder fallback failed:', fallbackErr, e);
        }
      }

      console.error('MediaRecorder error:', e, domErr, this.mRecorder?.mimeType);
    };

    try {
      this.mRecorder.start(1000);
    } catch (e) {
      const domErr = e?.error || e;
      const msg = String(domErr?.message || '').toLowerCase();
      const isEncodingInitFailure =
        domErr?.name === 'EncodingError' || msg.includes('encoder initialization failed');

      if (isEncodingInitFailure && !this._fallbackTried && this.chunks.length === 0) {
        this._fallbackTried = true;

        const webmCandidates = [
          'video/webm;codecs=vp8,opus',
          'video/webm;codecs=vp9,opus',
        ];

        const next = tryCreateRecorder(webmCandidates);
        if (next.recorder) {
          this.mRecorder = next.recorder;
          this.mRecorder.ondataavailable = this._handleDataAvailable;
          this.mRecorder.onstop = this._handleStop;
          this.mRecorder.onerror = (err) =>
            console.error('MediaRecorder error:', err, err?.error, this.mRecorder?.mimeType);
          this.mRecorder.start(1000);
        } else {
          throw e;
        }
      } else {
        throw e;
      }
    }

    this.isRecording = true;
    this.trackDuration();
  }

  stop = async () => {
    if (!this.mRecorder) {
      this.isRecording = false;
      this.clearDurationInterval();
      return this._stopPromise || Promise.resolve();
    }

    const stopPromise = this._createStopPromise();

    try {
      try {
        this.mRecorder.requestData?.();
      } catch (e) {}
      this.mRecorder.stop();
    } catch (e) {
      console.warn('stop error:', e);
      try {
        this._stopResolve && this._stopResolve();
      } catch (e2) {}
    }

    this.isRecording = false;
    this.clearDurationInterval();

    return stopPromise;
  };

  async _getStream(type, streamId, useMicrophone = false, audioId) {
    const constraints = this.settings.constraints;

    this.videoStream = null;
    let microphoneStream = null;

    try {
      this.videoStream = await (type === 'tab'
        ? navigator.mediaDevices.getUserMedia({
            audio: {
              mandatory: {
                chromeMediaSource: 'tab',
                chromeMediaSourceId: streamId,
              },
            },
            video: {
              mandatory: {
                chromeMediaSource: 'tab',
                chromeMediaSourceId: streamId,
              },
            },
          })
        : navigator.mediaDevices.getDisplayMedia({
            ...constraints,
            video: {
              ...constraints.video,
              displaySurface: 'monitor',
            },
          }));
    } catch (e) {
      console.error('get stream error:', e);
      throw e;
    }

    try {
      microphoneStream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: false, deviceId: audioId },
      });
      this.audioTrack = microphoneStream.getAudioTracks()[0];
      if (!useMicrophone && this.audioTrack) this.audioTrack.enabled = false;
    } catch (e) {
      console.error('get audio error', e);
      this.audioTrack = this.createPlaceholderAudioTrack();
    }

    this.audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    try {
      await this.audioCtx.resume();
    } catch (e) {}

    this.mixDest = this.audioCtx.createMediaStreamDestination();

    const existingAudioTracks = this.videoStream.getAudioTracks();
    if (existingAudioTracks.length > 0) {
      existingAudioTracks.forEach((track) => (track.enabled = true));
      const tabAudioStream = new MediaStream([existingAudioTracks[0]]);
      this.tabSource = this.audioCtx.createMediaStreamSource(tabAudioStream);
      this.tabSource.connect(this.mixDest);

      // Capturing a tab mutes it, so play it back. A captured screen is still
      // audible: playing it again would echo.
      if (type === 'tab') this.tabSource.connect(this.audioCtx.destination);
    }

    if (this.audioTrack) {
      const micStream = new MediaStream([this.audioTrack]);
      this.micSource = this.audioCtx.createMediaStreamSource(micStream);
      this.micSource.connect(this.mixDest);
    }

    // "Stop sharing" in the browser's own bar, or the captured tab going away
    this.videoStream
      .getVideoTracks()
      .forEach((t) => t.addEventListener('ended', this._captureEnded));

    const mixedTrack = this.mixDest.stream.getAudioTracks()[0];

    return new MediaStream([
      ...this.videoStream.getVideoTracks(),
      ...(mixedTrack ? [mixedTrack] : []),
    ]);
  }

  createPlaceholderAudioTrack = () => {
    try {
      // use dedicated ctx so we can close it on clearAll()
      this._placeholderAudioCtx = new (window.AudioContext || window.webkitAudioContext)();
      const oscillator = this._placeholderAudioCtx.createOscillator();
      const gainNode = this._placeholderAudioCtx.createGain();
      const destination = this._placeholderAudioCtx.createMediaStreamDestination();

      oscillator.connect(gainNode);
      gainNode.connect(destination);
      gainNode.gain.value = 0; // silent
      oscillator.start();

      this._placeholderOsc = oscillator;
      return destination.stream.getAudioTracks()[0];
    } catch (e) {
      console.error('failed to create placeholder audio track', e);
      return null;
    }
  };

  _handleDataAvailable = (event) => {
    if (event?.data && event.data.size > 0) {
      this.chunks.push(event.data);
    }
  };

  recorded = false;

  _handleStop = async () => {
    try {
      const blob = new Blob(this.chunks, {
        type: this._effectiveMimeType || this.settings.mimeType,
      });

      const url = URL.createObjectURL(blob);

      this.videoBlob = blob;
      this.videoUrl = url;
      this.recorded = true;

      try {
        if (this.stream) {
          this.stream.getTracks().forEach((t) => {
            try {
              t.stop();
            } catch (e) {}
          });
        }
      } catch (e) {}

      try {
        if (this.videoStream) {
          this.videoStream.getTracks().forEach((t) => {
            try {
              t.stop();
            } catch (e) {}
          });
        }
      } catch (e) {}

      try {
        if (this.audioTrack) {
          try {
            this.audioTrack.stop();
          } catch (e) {}
        }
      } catch (e) {}

      await this._cleanupAudioGraph();

      try {
        this._stopResolve && this._stopResolve();
      } catch (e) {}
    } catch (e) {
      console.error('onstop handler error:', e);
      try {
        this._stopReject && this._stopReject(e);
      } catch (e2) {}
    }
  };

  getVideoData = async () => {
    if (this.recorded && this.videoBlob) {
      return {
        blob: this.videoBlob,
        mtype: this._effectiveMimeType || this.settings.mimeType,
      };
    }
    if (this._stopPromise) {
      try {
        await this._stopPromise;
      } catch (e) {}
    }
    return {
      blob: this.videoBlob,
      mtype: this._effectiveMimeType || this.settings.mimeType,
    };
  };
}

const blobToBase64 = (blob) =>
  new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error);
    reader.onload = () => {
      const dataUrl = reader.result;
      resolve(dataUrl.slice(dataUrl.indexOf(',') + 1));
    };
    reader.readAsDataURL(blob);
  });

const convertBlobToBase64Chunks = async (blob, maxChars = hardLimit) => {
  // 3 bytes become 4 chars; whole triplets keep every part valid on its own
  const maxRawBytes = Math.max(3, Math.floor((maxChars * 3) / 4 / 3) * 3);
  const parts = [];
  for (let offset = 0; offset < blob.size; offset += maxRawBytes) {
    parts.push(await blobToBase64(blob.slice(offset, offset + maxRawBytes)));
  }
  return { parts, bytes: blob.size };
};

let recorder = new ScreenRecorder();
recorder.init(getRecordingSettings('720p'));
recorder.onCaptureEnded = () => {
  void sendMessage('offscr:capture-ended').catch(() => {});
};

onMessage('offscr:start-recording', async ({ data: message }) => {
  recorder.clearAll();
  try {
    await recorder.startRecording(
      message.area,
      message.data,
      message.microphone,
      message.audioId,
    );
    return { success: true, time: Date.now() };
  } catch (e) {
    console.error(e);
    return { success: false, time: Date.now() };
  }
});

onMessage('offscr:check-status', () => ({
  status: recorder.isRecording,
  time: recorder.duration,
  hasVideo: recorder.recorded && recorder.videoBlob?.size > 0,
}));

onMessage('offscr:stop-discard', () => {
  void recorder.stop().finally(() => recorder.clearAll());
});

onMessage('offscr:finish-capture', () => {
  void recorder.stop();
});

onMessage('offscr:pause-recording', () => {
  recorder.pause();
});
onMessage('offscr:resume-recording', () => {
  recorder.resume();
});
onMessage('offscr:mute-microphone', () => {
  recorder.muteMicrophone();
});
onMessage('offscr:unmute-microphone', () => {
  recorder.unmuteMicrophone();
});

onMessage('offscr:stop-recording', async () => {
  return await (async () => {
      try {
        await recorder.stop();
        const duration = recorder.duration;
        const data = await recorder.getVideoData();

        if (!data.blob || data.blob.size === 0) {
          const safeTrackInfo = (t) => {
            try {
              return {
                kind: t?.kind,
                label: t?.label,
                readyState: t?.readyState,
                enabled: t?.enabled,
                muted: t?.muted,
              };
            } catch (e) {
              return null;
            }
          };

          const candidates =
            recorder?.settings?.mimeTypeCandidates ||
            [recorder?.settings?.mimeType].filter(Boolean);

          let platformInfo = null;
          try {
            platformInfo = (await browser.runtime.getPlatformInfo?.()) || null;
          } catch (e) {
            platformInfo = null;
          }

          const diag = {
            at: Date.now(),
            duration,
            blob: {
              exists: !!data?.blob,
              size: data?.blob?.size || 0,
              type: data?.blob?.type || '',
            },
            env: {
              userAgent: (() => {
                try {
                  return navigator.userAgent;
                } catch (e) {
                  return '';
                }
              })(),
              platform: platformInfo,
            },
            recorder: {
              state: recorder?.mRecorder?.state,
              mimeType: recorder?.mRecorder?.mimeType,
              effectiveMimeType: recorder?._effectiveMimeType,
              settingsMimeType: recorder?.settings?.mimeType,
            },
            mimeTypeCandidates: candidates,
            isTypeSupported: (() => {
              try {
                return candidates.reduce((acc, mt) => {
                  acc[mt] = MediaRecorder.isTypeSupported?.(mt) ?? null;
                  return acc;
                }, {});
              } catch (e) {
                return {};
              }
            })(),
            chunks: {
              count: recorder?.chunks?.length || 0,
              bytes: (() => {
                try {
                  return (recorder?.chunks || []).reduce((s, b) => s + (b?.size || 0), 0);
                } catch (e) {
                  return 0;
                }
              })(),
            },
            stream: {
              active: recorder?.stream?.active,
              tracks: (() => {
                try {
                  return (recorder?.stream?.getTracks?.() || []).map(safeTrackInfo);
                } catch (e) {
                  return [];
                }
              })(),
            },
            videoStream: {
              active: recorder?.videoStream?.active,
              videoTracks: (() => {
                try {
                  return (recorder?.videoStream?.getVideoTracks?.() || []).map(safeTrackInfo);
                } catch (e) {
                  return [];
                }
              })(),
              audioTracks: (() => {
                try {
                  return (recorder?.videoStream?.getAudioTracks?.() || []).map(safeTrackInfo);
                } catch (e) {
                  return [];
                }
              })(),
            },
            micTrack: recorder?.audioTrack ? safeTrackInfo(recorder.audioTrack) : null,
          };

          console.error('No data recorded', diag);
          recorder.clearAll();
          return { status: 'empty' };
        }

        const { parts } = await convertBlobToBase64Chunks(data.blob, hardLimit);

        if (parts.length === 0) {
          recorder.clearAll();
          return { status: 'empty' };
        }

        for (let i = 0; i < parts.length; i++) {
          void sendMessage('offscr:video-data-chunk', {
            data: parts[i],
            index: i,
            total: parts.length,
            duration,
            mtype: data.mtype,
          });
        }
        // The video stays here until it is uploaded or discarded: the upload
        // goes out from this document, which outlives the service worker.
        return { status: 'ok', duration, mtype: data.mtype };
      } catch (e) {
        console.error('stop-recording failed:', e);
        recorder.clearAll();
        return { status: 'error' };
      }
    })();
});

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/** The upload URLs are signed for 15 minutes: past that no retry can succeed. */
const UPLOAD_WINDOW_MS = 10 * 60 * 1000;
/** Attempts made in quick succession before settling into slow retries. */
const QUICK_ATTEMPTS = 3;
const SLOW_RETRY_MS = 20 * 1000;

async function attempt(request) {
  try {
    const resp = await request();
    if (resp.ok) return { ok: true };
    return {
      ok: false,
      error: `server answered ${resp.status}`,
      // a rejected request will not do better the next time
      fatal: resp.status < 500 && resp.status !== 408 && resp.status !== 429,
    };
  } catch (e) {
    return { ok: false, error: 'network error', fatal: false };
  }
}

/**
 * Upload the events and the video, then tell the server. Nobody can retry
 * this by hand (the save dialog is gone by now), so the video is held and the
 * steps that have not gone through are retried for as long as they can work.
 */
async function uploadSpot(data, video) {
  const put = (url, body, type) => () =>
    fetch(url, { method: 'PUT', headers: { 'Content-Type': type }, body });
  const files = [
    put(data.mobURL, data.mob, 'application/json'),
    put(data.videoURL, video, 'video/webm'),
  ];
  const sent = files.map(() => false);
  const sendConfirm = () =>
    fetch(data.doneURL, {
      method: 'POST',
      headers: { Authorization: `Bearer ${data.token}` },
    });
  const confirm = async () => {
    const resp = await sendConfirm();
    if (resp.status !== 401) return resp;
    // the token was replaced while the files were uploading
    const token = await sendMessage('offscr:renew-token', {
      rejected: data.token,
      url: data.doneURL,
    });
    if (!token) return resp;
    data.token = token;
    return sendConfirm();
  };
  const report = (result) =>
    void sendMessage('offscr:upload-result', {
      ...result,
      ctx: data.ctx,
    }).catch(() => {});

  const deadline = Date.now() + UPLOAD_WINDOW_MS;
  let error;
  for (let attempts = 1; ; attempts++) {
    const results = await Promise.all(
      files.map((send, i) => (sent[i] ? { ok: true } : attempt(send))),
    );
    results.forEach((r, i) => {
      sent[i] = r.ok;
    });
    const failed = results.find((r) => !r.ok) ?? (await attempt(confirm));
    if (failed.ok) {
      error = undefined;
      break;
    }
    error = failed.error;
    if (failed.fatal || Date.now() >= deadline) break;
    if (attempts === QUICK_ATTEMPTS) report({ ok: false, error, retrying: true });
    await wait(attempts < QUICK_ATTEMPTS ? 1500 * attempts : SLOW_RETRY_MS);
  }
  if (error) console.error('Spot upload failed:', error);
  if (recorder.videoBlob === video) recorder.clearAll();
  report({ ok: !error, error });
}

onMessage('offscr:upload', ({ data }) => {
  const video = recorder.videoBlob;
  if (!recorder.recorded || !video || video.size === 0) return false;
  void uploadSpot(data, video);
  return true;
});
