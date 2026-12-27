import { controls } from "./controls.ts";
import { session } from "./transport.ts";
import { decoderConfig } from "./video.ts";
import {
  counters,
  ViewError,
  type DesktopView,
  type NodeAccess,
  type ViewEnd,
  type ViewOptions,
  type ViewState,
} from "./types.ts";

export {
  ViewError,
  type DesktopStats,
  type DesktopView,
  type NodeAccess,
  type ViewEnd,
  type ViewOptions,
  type ViewState,
} from "./types.ts";

function delay(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve) => {
    function done() {
      signal.removeEventListener("abort", done);
      clearTimeout(timer);
      resolve();
    }
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}

/**
 * Show a sandbox's desktop in a `<canvas>` on your web page, and send it mouse and keyboard input
 * from the canvas. Call it in the browser.
 *
 *     const view = await viewDesktop(document.querySelector("canvas")!, { url, token });
 *
 * `url` and `token` are from `box.info.node`. Get them on your server and send only those to the
 * page, never your API key. The token expires after an hour.
 *
 * Throws `ViewError` with the code `unsupported` if the browser does not have WebTransport and AV1
 * video.
 */
export async function viewDesktop(
  canvas: HTMLCanvasElement,
  node: NodeAccess,
  options: ViewOptions = {},
): Promise<DesktopView> {
  const config =
    typeof WebTransport !== "undefined" && typeof VideoDecoder !== "undefined"
      ? await decoderConfig(navigator.userAgent)
      : undefined;
  if (!config) {
    throw new ViewError("unsupported", "This desktop requires WebTransport and AV1 video decoding");
  }
  const context = canvas.getContext("2d", { alpha: false });
  if (!context) throw new ViewError("canvas", "Cannot draw on this canvas");
  if (!node.token || new URL(node.url).protocol !== "https:")
    throw new ViewError("access", "Invalid desktop link");

  const abort = new AbortController();
  const { signal } = abort;
  const stats = counters();
  const input = controls(canvas, stats, options.readOnly);
  let state: ViewState = "connecting";

  function change(next: ViewState) {
    if (next === state || signal.aborted) return;
    state = next;
    options.onState?.(state);
  }

  function copy(value: string) {
    if (options.onCopy) options.onCopy(value);
    else if (!options.readOnly && document.hasFocus())
      void navigator.clipboard?.writeText(value).catch(() => {});
  }

  async function run(
    ctx: CanvasRenderingContext2D,
    config: VideoDecoderConfig,
  ): Promise<ViewEnd | undefined> {
    let backoff = 250;
    try {
      while (!signal.aborted) {
        const before = stats.shown;
        const end = await session({
          config,
          context: ctx,
          node,
          signal,
          stats,
          change,
          copy,
          attach: input.attach,
        });
        if (signal.aborted) return;
        input.attach();
        if (options.reconnect === false || [401, 403, 404, 409].includes(end.code)) return end;
        if (stats.shown !== before) backoff = 250;
        change("reconnecting");
        if (signal.aborted) return;
        await delay(backoff, signal);
        if (signal.aborted) return;
        stats.reconnects++;
        backoff = Math.min(backoff * 2, 4000);
      }
    } finally {
      input.close();
    }
  }

  return {
    get width() {
      return stats.shown ? canvas.width : 0;
    },
    get height() {
      return stats.shown ? canvas.height : 0;
    },
    get state() {
      return state;
    },
    closed: run(context, config),
    stats: () => ({ ...stats }),
    type: input.type,
    paste: input.paste,
    setClipboard: input.setClipboard,
    close: () => abort.abort(),
  };
}
