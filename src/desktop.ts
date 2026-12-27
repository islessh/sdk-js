// A sandbox's desktop.
//
// `Desktop` is for programs: screenshots, and pointer and keyboard input by
// position and name. `viewDesktop` is for people: it shows the desktop in a
// canvas in the browser and sends their input. It needs only the sandbox's
// node address and token (`sandbox.info.node`), never an API key.

export { viewDesktop, ViewError, type DesktopStats, type DesktopView, type ViewEnd, type ViewOptions, type ViewState } from "./view/index.ts";


/** A mouse button. */
export type Button = "left" | "middle" | "right";

/**
 * One mouse, keyboard or clipboard action. `x` and `y` are in pixels from the top left corner of
 * the desktop. `button` is `left` by default. `count` is the number of clicks, 1 by default and at
 * most 3.
 */
export type DesktopAction =
  | { type: "move"; x: number; y: number }
  | { type: "click"; x: number; y: number; button?: Button; count?: number }
  | { type: "down"; button?: Button }
  | { type: "up"; button?: Button }
  /** Scroll by a number of mouse wheel notches. Positive numbers scroll down and right. */
  | { type: "scroll"; dx?: number; dy?: number }
  /** Type text into the window that has focus, whatever the keyboard layout. */
  | { type: "text"; text: string }
  /** Press a key or a key combination, such as `enter` or `ctrl+shift+t`. */
  | { type: "key"; key: string }
  /** Replace the text on the desktop's clipboard, ready to paste there. */
  | { type: "clipboard"; text: string };

/** @internal */
export type NodeCall = (method: string, path: string, body?: BodyInit, contentType?: string) => Promise<Response>;

/**
 * Takes screenshots of the sandbox's graphical desktop, and sends it mouse and keyboard input. Use
 * it as `box.desktop`.
 *
 * The desktop starts when you first use it or when a program opens a window. Using it wakes a
 * sleeping sandbox.
 */
export class Desktop {
  readonly #call: NodeCall;

  /** @internal */
  constructor(call: NodeCall) {
    this.#call = call;
  }

  /** Take a screenshot of the desktop. Returns a PNG. */
  async screenshot(): Promise<Uint8Array> {
    return new Uint8Array(await (await this.#call("GET", "/v1/desktop/screenshot")).arrayBuffer());
  }

  /**
   * Perform mouse, keyboard and clipboard actions in order. Returns once the desktop has processed
   * all of them. A program may need more time to respond, so a screenshot you take right after may
   * not show the result.
   */
  async input(...actions: DesktopAction[]): Promise<void> {
    await this.#call("POST", "/v1/desktop/input", JSON.stringify({ actions }), "application/json");
  }

  /**
   * Click at a position, in pixels from the top left. `count: 2` double-clicks. `button` is `left`
   * by default.
   */
  click(x: number, y: number, options: { button?: Button; count?: number } = {}): Promise<void> {
    return this.input({ type: "click", x, y, ...options });
  }

  /** Move the mouse pointer to a position, in pixels from the top left. */
  move(x: number, y: number): Promise<void> {
    return this.input({ type: "move", x, y });
  }

  /**
   * Press a mouse button at `from`, move to `to` and release it. Both are positions in pixels from
   * the top left.
   */
  drag(from: [number, number], to: [number, number], button: Button = "left"): Promise<void> {
    return this.input(
      { type: "move", x: from[0], y: from[1] },
      { type: "down", button },
      { type: "move", x: to[0], y: to[1] },
      { type: "up", button },
    );
  }

  /** Type text into the window that has focus, whatever the keyboard layout. */
  type(text: string): Promise<void> {
    return this.input({ type: "text", text });
  }

  /** Press a key or a key combination, such as `enter` or `ctrl+shift+t`. */
  key(key: string): Promise<void> {
    return this.input({ type: "key", key });
  }

  /** Get the text on the desktop's clipboard. */
  async clipboard(): Promise<string> {
    return (await this.#call("GET", "/v1/desktop/clipboard")).text();
  }

  /** Replace the text on the desktop's clipboard, ready to paste there. */
  setClipboard(text: string): Promise<void> {
    return this.input({ type: "clipboard", text });
  }

  /** Scroll by a number of mouse wheel notches. Positive numbers scroll down and right. */
  scroll(dy: number, dx = 0): Promise<void> {
    return this.input({ type: "scroll", dx, dy });
  }
}
