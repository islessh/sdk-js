export interface NodeAccess {
  url: string;
  token: string;
}

export type ViewState = "connecting" | "waking" | "streaming" | "reconnecting";

export interface ViewOptions {
  readOnly?: boolean;
  reconnect?: boolean;
  onCopy?: (text: string) => void;
  onState?: (state: ViewState) => void;
}

export interface ViewEnd {
  code: number;
  reason: string;
}

export class ViewError extends Error {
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
    outOfOrder: 0,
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

export type DesktopStats = ReturnType<typeof counters>;

export interface DesktopView {
  readonly state: ViewState;
  readonly width: number;
  readonly height: number;
  readonly closed: Promise<ViewEnd | undefined>;
  stats(): DesktopStats;
  type(text: string): void;
  setClipboard(text: string): void;
  paste(text: string): void;
  close(): void;
}
