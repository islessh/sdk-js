/** The sandbox's own address and its token, from `box.info.node`. */
export interface NodeAccess {
  url: string;
  token: string;
}

/** What a desktop view is doing. `waking` means that the sandbox was asleep and is waking. */
export type ViewState = "connecting" | "waking" | "streaming" | "reconnecting";

/** Settings for `viewDesktop()`. */
export interface ViewOptions {
  /** Show the desktop without sending it any input. The default is false. */
  readOnly?: boolean;
  /** Connect again if the connection drops. The default is true. */
  reconnect?: boolean;
  /**
   * Called with the text when someone copies it on the desktop. By default, the text goes to the
   * browser's clipboard if the page has focus and the view is not `readOnly`.
   */
  onCopy?: (text: string) => void;
  /** Called each time the state changes. It is not called for the first state, `connecting`. */
  onState?: (state: ViewState) => void;
}

/** Why a desktop view ended. */
export interface ViewEnd {
  /** A status code such as 401 or 404, or 0 if the connection was lost. */
  code: number;
  reason: string;
}

/** Thrown when `viewDesktop()` cannot show the desktop, or when text you send to the desktop is too long. */
export class ViewError extends Error {
  /**
   * `unsupported` if the browser does not have WebSocket or AV1 video, `canvas` if it cannot
   * draw on the canvas, `access` if the address or token is not valid, or `too_large` if the text
   * is too long.
   */
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "ViewError";
    this.code = code;
  }
}

export function counters() {
  return {
    frames: 0,
    shown: 0,
    keyFrames: 0,
    bytes: 0,
    decoding: 0,
    /** @deprecated WebSocket delivers frames in order. Always zero. */
    outOfOrder: 0,
    /** @deprecated Frames no longer wait for reordering. Always zero. */
    totalWaitMs: 0,
    totalDecodeMs: 0,
    totalDrawMs: 0,
    decodeMs: 0,
    roundTripMs: 0,
    copies: 0,
    pastes: 0,
    reconnects: 0,
    restarts: 0,
    restartMs: 0,
  };
}

/**
 * Measurements of a desktop view since it opened. `frames` is how many frames arrived, `shown` how
 * many were drawn, and `bytes` the size of the video. Names that end in `Ms` are in milliseconds.
 */
export type DesktopStats = ReturnType<typeof counters>;

/** A desktop shown in your page, from `viewDesktop()`. */
export interface DesktopView {
  /** What the view is doing now, such as `streaming`. */
  readonly state: ViewState;
  /** Width of the desktop in pixels, or 0 before the first frame. */
  readonly width: number;
  /** Height of the desktop in pixels, or 0 before the first frame. */
  readonly height: number;
  /** Resolves when the view ends: with the reason, or with `undefined` if you called `close()`. */
  readonly closed: Promise<ViewEnd | undefined>;
  /** Get the view's measurements so far, such as the number of frames shown. */
  stats(): DesktopStats;
  /** Type text on the desktop. Does nothing if the view is `readOnly` or not connected. */
  type(text: string): void;
  /** Replace the text on the desktop's clipboard. Does nothing if the view is `readOnly` or not connected. */
  setClipboard(text: string): void;
  /**
   * Put text on the desktop's clipboard and paste it into the window that has focus. Does nothing
   * if the view is `readOnly` or not connected.
   */
  paste(text: string): void;
  /** Close the view. The desktop keeps running in the sandbox. */
  close(): void;
}
