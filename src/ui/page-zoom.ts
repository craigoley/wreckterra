/**
 * Keeps Play in reach on a phone.
 *
 * A pinch with one finger beside the map used to enlarge the whole page, not the map. Play then lay off the screen, and
 * with the map all over the screen every swipe moved the map, so nothing brought Play back. A page can't undo that by
 * itself (browsers have no call for it), so a pinch never enlarges the page here: `touch-action` on the page says so, and
 * `refusePagePinch` says it to Safari on a phone. The browser's own text size still makes everything larger.
 *
 * A page can still arrive enlarged, and the keyboard covers its bottom. While either holds, the Play bar follows the
 * part of the page that can be seen, at its normal size, and an enlarged page can be pinched smaller but not larger.
 */
import { useLayoutEffect, useState, type CSSProperties } from "react";

/** A page enlarged less than this looks the same, and Play is still on the screen. */
const ENLARGED = 1.02;
const TYPED_IN = "input:not([type=radio]):not([type=checkbox]), textarea";

const isEnlarged = () => (window.visualViewport?.scale ?? 1) > ENLARGED;

/** Where the bar has to lie on the page so that it fills the bottom of what the player sees. */
export function barOnScreen(view: Pick<VisualViewport, "pageLeft" | "pageTop" | "width" | "height" | "scale">): CSSProperties {
  return {
    position: "absolute", left: view.pageLeft, top: view.pageTop + view.height, right: "auto", bottom: "auto", margin: 0,
    width: view.width * view.scale, maxWidth: "none",
    transform: `scale(${1 / view.scale}) translateY(-100%)`, transformOrigin: "0 0",
  };
}

/** How far two fingers are apart. */
function apart({ touches }: TouchEvent): number {
  const [a, b] = [touches[0]!, touches[1]!];
  return Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
}

/**
 * Refuse every pinch that would enlarge the page. On an enlarged page `touch-action` has to allow a pinch, so that the
 * player can make it smaller; there the first movement of the two fingers says which way they go.
 */
export function refusePagePinch(page: Document): () => void {
  // Safari on a phone reports a pinch as a gesture of its own, and enlarges the page unless that is refused.
  const gesture = (event: Event) => {
    const larger = "scale" in event && typeof event.scale === "number" && event.scale > 1;
    if (!isEnlarged() || larger) event.preventDefault();
  };
  let start = 0;
  const down = (event: TouchEvent) => { if (event.touches.length === 2) start = apart(event); };
  const move = (event: TouchEvent) => {
    if (event.touches.length === 2 && event.cancelable && isEnlarged() && apart(event) > start) event.preventDefault();
  };
  const active = { passive: false };
  page.addEventListener("gesturestart", gesture, active);
  page.addEventListener("gesturechange", gesture, active);
  page.addEventListener("touchstart", down, { passive: true });
  page.addEventListener("touchmove", move, active);
  return () => {
    page.removeEventListener("gesturestart", gesture);
    page.removeEventListener("gesturechange", gesture);
    page.removeEventListener("touchstart", down);
    page.removeEventListener("touchmove", move);
  };
}

/** The style that keeps the Play bar on the screen, or undefined while it lies at the bottom of the page as usual. */
export function useBarOnScreen(): CSSProperties | undefined {
  const [bar, setBar] = useState<CSSProperties | undefined>(undefined);
  useLayoutEffect(() => {
    const view = window.visualViewport;
    if (!view) return undefined;
    let frame = 0;
    const look = () => {
      frame = 0;
      const enlarged = isEnlarged();
      document.documentElement.classList.toggle("page-enlarged", enlarged);
      const typing = document.activeElement?.matches(TYPED_IN) ?? false;
      setBar(enlarged || typing ? barOnScreen(view) : undefined);
    };
    const soon = () => { frame ||= requestAnimationFrame(look); };
    look();
    const changes = [[view, "resize"], [view, "scroll"], [window, "scroll"], [document, "focusin"], [document, "focusout"]] as const;
    for (const [target, event] of changes) target.addEventListener(event, soon);
    return () => {
      cancelAnimationFrame(frame);
      for (const [target, event] of changes) target.removeEventListener(event, soon);
      document.documentElement.classList.remove("page-enlarged");
    };
  }, []);
  return bar;
}
