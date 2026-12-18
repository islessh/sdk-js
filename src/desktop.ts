// A sandbox's desktop.
//
// `Desktop` is for programs: screenshots, and pointer and keyboard input by
// position and name. `viewDesktop` is for people: it shows the desktop in a
// canvas in the browser and sends their input. It needs only the sandbox's
// node address and token (`sandbox.info.node`), never an API key.

export { viewDesktop, ViewError, type DesktopStats, type DesktopView, type ViewEnd, type ViewOptions, type ViewState } from "./view/index.ts";


export type Button = "left" | "middle" | "right";

/** One desktop action. Positions are in desktop pixels from the top left. */
export type DesktopAction =
  | { type: "move"; x: number; y: number }
  | { type: "click"; x: number; y: number; button?: Button; count?: number }
  | { type: "down"; button?: Button }
  | { type: "up"; button?: Button }
  /** Scroll by wheel notches. Down and right are positive. */
  | { type: "scroll"; dx?: number; dy?: number }
  /** Type text, independent of the keyboard layout. */
  | { type: "text"; text: string }
  /** Press a key or combination, such as `enter` or `ctrl+shift+t`. */
  | { type: "key"; key: string }
  /** Put text on the clipboard, for the next paste. */
  | { type: "clipboard"; text: string };

/** @internal */
export type NodeCall = (method: string, path: string, body?: BodyInit, contentType?: string) => Promise<Response>;

export class Desktop {
  readonly #call: NodeCall;

  /** @internal */
  constructor(call: NodeCall) {
    this.#call = call;
  }

  /** Return the screen as a PNG. Starts the desktop if it is not running. */
  async screenshot(): Promise<Uint8Array> {
    return new Uint8Array(await (await this.#call("GET", "/v1/desktop/screenshot")).arrayBuffer());
  }

  /**
   * Perform actions in order. Resolves once the display has processed them
   * all, so the next screenshot shows their effect as far as programs have
   * responded.
   */
  async input(...actions: DesktopAction[]): Promise<void> {
    await this.#call("POST", "/v1/desktop/input", JSON.stringify({ actions }), "application/json");
  }

  click(x: number, y: number, options: { button?: Button; count?: number } = {}): Promise<void> {
    return this.input({ type: "click", x, y, ...options });
  }

  move(x: number, y: number): Promise<void> {
    return this.input({ type: "move", x, y });
  }

  /** Press at one position, release at another. */
  drag(from: [number, number], to: [number, number], button: Button = "left"): Promise<void> {
    return this.input(
      { type: "move", x: from[0], y: from[1] },
      { type: "down", button },
      { type: "move", x: to[0], y: to[1] },
      { type: "up", button },
    );
  }

  type(text: string): Promise<void> {
    return this.input({ type: "text", text });
  }

  key(key: string): Promise<void> {
    return this.input({ type: "key", key });
  }

  /** Return the text on the sandbox's clipboard. */
  async clipboard(): Promise<string> {
    return (await this.#call("GET", "/v1/desktop/clipboard")).text();
  }

  /** Put text on the sandbox's clipboard, for the next paste there. */
  setClipboard(text: string): Promise<void> {
    return this.input({ type: "clipboard", text });
  }

  scroll(dy: number, dx = 0): Promise<void> {
    return this.input({ type: "scroll", dx, dy });
  }
}
