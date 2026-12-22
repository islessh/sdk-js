import { coords, encode, Op, type Send } from "./protocol.ts";
import { ViewError, type DesktopStats } from "./types.ts";

const keys = new Map<string, number>();
function row(start: number, codes: string) {
  codes.split(" ").forEach((key, i) => keys.set(key, start + i));
}
row(
  1,
  "Escape Digit1 Digit2 Digit3 Digit4 Digit5 Digit6 Digit7 Digit8 Digit9 Digit0 Minus Equal Backspace Tab",
);
row(16, "KeyQ KeyW KeyE KeyR KeyT KeyY KeyU KeyI KeyO KeyP BracketLeft BracketRight Enter ControlLeft");
row(30, "KeyA KeyS KeyD KeyF KeyG KeyH KeyJ KeyK KeyL Semicolon Quote Backquote ShiftLeft Backslash");
row(
  44,
  "KeyZ KeyX KeyC KeyV KeyB KeyN KeyM Comma Period Slash ShiftRight NumpadMultiply AltLeft Space CapsLock",
);
row(59, "F1 F2 F3 F4 F5 F6 F7 F8 F9 F10 NumLock ScrollLock");
row(
  71,
  "Numpad7 Numpad8 Numpad9 NumpadSubtract Numpad4 Numpad5 Numpad6 NumpadAdd Numpad1 Numpad2 Numpad3 Numpad0 NumpadDecimal",
);
row(86, "IntlBackslash F11 F12");
row(96, "NumpadEnter ControlRight NumpadDivide PrintScreen AltRight");
row(102, "Home ArrowUp PageUp ArrowLeft ArrowRight End ArrowDown PageDown Insert Delete");
row(119, "Pause");
row(125, "MetaLeft MetaRight ContextMenu");
const modifiers = new Set([29, 42, 54, 56, 97, 100, 125, 126]);
const locks = new Set([58, 69, 70]);

export function controls(canvas: HTMLCanvasElement, stats: DesktopStats, readOnly = false) {
  const controller = new AbortController();
  const options = { signal: controller.signal, passive: false };
  const held = new Set<number>();
  const buttons = new Set<number>();
  const previous = {
    touch: canvas.style.touchAction,
    cursor: canvas.style.cursor,
    tab: canvas.getAttribute("tabindex"),
  };
  let send: Send | undefined;
  let dx = 0,
    dy = 0;

  function key(code: number, pressed: boolean) {
    send?.(Op.key, Uint8Array.of(code, code >> 8, +pressed));
  }

  function release() {
    for (const k of held) key(k, false);
    for (const b of buttons) send?.(Op.button, Uint8Array.of(b, 0));
    held.clear();
    buttons.clear();
    dx = dy = 0;
  }

  function text(kind: number, value: string) {
    if (!send) return false;
    const data = encode(value);
    if (data.length > (kind === Op.text ? 65536 : 1 << 20)) {
      throw new ViewError("too_large", "Text exceeds the desktop input limit");
    }
    send(kind, data);
    return true;
  }

  function paste(value: string) {
    if (!value || !text(Op.clipboard, value)) return;
    const restore = Array.from(held).filter((k) => modifiers.has(k));
    for (const k of restore) key(k, false);
    key(42, true);
    key(110, true);
    key(110, false);
    key(42, false);
    for (const k of restore) key(k, true);
    stats.pastes++;
  }

  function keyboard(event: KeyboardEvent) {
    const code = keys.get(event.code);
    if (!send || !code) return;
    if ((event.ctrlKey || event.metaKey) && event.code === "KeyV" && !held.has(code)) return;
    event.preventDefault();
    const down = event.type === "keydown";
    if (down && held.has(code) && (modifiers.has(code) || locks.has(code))) return;
    if (down) held.add(code);
    else if (!held.delete(code)) return;
    key(code, down);
  }

  function pointer(event: PointerEvent) {
    if (!send) return;
    const box = canvas.getBoundingClientRect();
    const pixel = (p: number, scale: number, size: number) =>
      Math.max(0, Math.min(size - 1, Math.floor((p * size) / scale)));
    const x = pixel(event.clientX - box.left, box.width, canvas.width);
    const y = pixel(event.clientY - box.top, box.height, canvas.height);
    const move = event.type === "pointermove";
    send(Op.pointer, coords(x, y), move);
    const button = event.button + 1;
    if (move || button < 1 || button > 3) return;
    const down = event.type === "pointerdown";
    if (down) {
      canvas.focus({ preventScroll: true });
      canvas.setPointerCapture(event.pointerId);
      buttons.add(button);
    } else if (!buttons.delete(button)) return;
    send(Op.button, Uint8Array.of(button, +down));
  }

  if (!readOnly) {
    if (canvas.tabIndex < 0) canvas.tabIndex = 0;
    canvas.style.touchAction = "none";
    canvas.addEventListener("keydown", keyboard, options);
    canvas.addEventListener("keyup", keyboard, options);
    canvas.addEventListener("contextmenu", (e) => e.preventDefault(), options);
    for (const kind of ["pointerdown", "pointermove", "pointerup"] as const) {
      canvas.addEventListener(kind, pointer, options);
    }
    canvas.addEventListener(
      "wheel",
      (e) => {
        e.preventDefault();
        // The desktop counts 120 per wheel notch, so a trackpad scrolls in small steps.
        const notch = 120 / ([100, 3, 1][e.deltaMode] ?? 100);
        dx += e.deltaX * notch;
        dy += e.deltaY * notch;
        const step = (value: number) => Math.max(-32767, Math.min(32767, Math.trunc(value)));
        const x = step(dx),
          y = step(dy);
        dx -= x;
        dy -= y;
        if (x || y) send?.(Op.wheel, coords(x, y));
      },
      options,
    );
    document.addEventListener(
      "paste",
      (e) => {
        if (document.activeElement !== canvas) return;
        e.preventDefault();
        paste(e.clipboardData?.getData("text/plain") ?? "");
      },
      options,
    );
    window.addEventListener("blur", release, options);
    canvas.addEventListener("blur", release, options);
    canvas.addEventListener("pointercancel", release, options);
  }

  return {
    attach(writer?: Send) {
      if (readOnly || send === writer) return;
      release();
      send = writer;
    },
    type(value: string) {
      text(Op.text, value);
    },
    setClipboard(value: string) {
      text(Op.clipboard, value);
    },
    paste,
    close() {
      release();
      send = undefined;
      controller.abort();
      canvas.style.cursor = previous.cursor;
      canvas.style.touchAction = previous.touch;
      if (previous.tab === null) canvas.removeAttribute("tabindex");
      else canvas.setAttribute("tabindex", previous.tab);
    },
  };
}
