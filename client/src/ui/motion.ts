// Small motion helpers shared by the UI. Everything here stands still with reduced motion (styles.css).
import { useEffect, useLayoutEffect } from "react";

/** Puts the highlight (`.seg-ind`) under the picked item in `box`; `slide` lets it ease there, else it jumps. */
function placePick(box: HTMLElement | null, picked: string, slide: boolean) {
  const ind = box?.querySelector<HTMLElement>(".seg-ind");
  if (!box || !ind) return;
  const on = box.querySelector<HTMLElement>(picked);
  if (!on) { ind.style.opacity = "0"; return; }
  if (!slide) ind.style.transition = "none";
  ind.style.opacity = "1";
  ind.style.width = `${on.offsetWidth}px`;
  ind.style.height = `${on.offsetHeight}px`;
  ind.style.transform = `translate(${on.offsetLeft}px, ${on.offsetTop}px)`;
  if (!slide) { void ind.offsetWidth; ind.style.transition = ""; }
}

/**
 * Keeps a highlight (`.seg-ind`, the first child) under the picked item in `ref`, sliding when the pick changes. It's
 * placed without sliding the first time, and again when the box really changes size (the web font arriving, the
 * window changing size); never just because the pick changed, which would cut the slide short.
 */
export function useSlidingPick(ref: React.RefObject<HTMLElement | null>, picked: string, key: unknown) {
  useLayoutEffect(() => {
    const ind = ref.current?.querySelector<HTMLElement>(".seg-ind");
    placePick(ref.current, picked, ind?.dataset.placed === "1");
    if (ind) ind.dataset.placed = "1";
  }, [ref, picked, key]);

  useEffect(() => {
    const box = ref.current;
    if (!box) return;
    let size = `${box.offsetWidth}x${box.offsetHeight}`;
    const ro = new ResizeObserver(() => {
      const now = `${box.offsetWidth}x${box.offsetHeight}`;
      if (now !== size) { size = now; placePick(box, picked, false); }
    });
    ro.observe(box);
    let live = true;
    document.fonts?.ready.then(() => { if (live) placePick(box, picked, false); }); // text widths change once the web font is in
    return () => { live = false; ro.disconnect(); };
  }, [ref, picked]);
}

/**
 * Text boxes that grow with their text (CSS field-sizing: content) ease to their new height instead of jumping.
 * Installed once, for the whole page.
 */
export function useGrowingTextBoxes() {
  useEffect(() => {
    const before = new WeakMap<HTMLElement, number>();
    const grows = (t: EventTarget | null): t is HTMLTextAreaElement =>
      t instanceof HTMLTextAreaElement && getComputedStyle(t).getPropertyValue("field-sizing") === "content";
    const onBefore = (e: Event) => { if (grows(e.target)) before.set(e.target, e.target.getBoundingClientRect().height); };
    const onInput = (e: Event) => {
      const el = e.target;
      if (!grows(el) || typeof el.animate !== "function" || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
      const from = before.get(el);
      const to = el.getBoundingClientRect().height;
      if (from === undefined || Math.abs(from - to) < 1) return;
      el.animate([{ height: `${from}px` }, { height: `${to}px` }], { duration: 160, easing: "cubic-bezier(.2, .8, .2, 1)" });
    };
    document.addEventListener("beforeinput", onBefore, true);
    document.addEventListener("input", onInput, true);
    return () => {
      document.removeEventListener("beforeinput", onBefore, true);
      document.removeEventListener("input", onInput, true);
    };
  }, []);
}
