// Small motion helpers shared by the UI. Everything here stands still with reduced motion (styles.css).
import { useEffect, useLayoutEffect } from "react";

/**
 * Keeps a highlight (`.seg-ind`, the first child) under the picked item in `ref`, sliding when the pick changes. It's
 * placed without sliding the first time, and again when the box resizes (fonts loading, the window changing size).
 */
export function useSlidingPick(ref: React.RefObject<HTMLElement | null>, picked: string, key: unknown) {
  useLayoutEffect(() => {
    const box = ref.current;
    const ind = box?.querySelector<HTMLElement>(".seg-ind");
    if (!box || !ind) return;
    const place = (slide: boolean) => {
      const on = box.querySelector<HTMLElement>(picked);
      if (!on) { ind.style.opacity = "0"; return; }
      if (!slide) ind.style.transition = "none";
      ind.style.opacity = "1";
      ind.style.width = `${on.offsetWidth}px`;
      ind.style.height = `${on.offsetHeight}px`;
      ind.style.transform = `translate(${on.offsetLeft}px, ${on.offsetTop}px)`;
      if (!slide) { void ind.offsetWidth; ind.style.transition = ""; }
    };
    place(ind.dataset.placed === "1");
    ind.dataset.placed = "1";
    const ro = new ResizeObserver(() => place(false));
    ro.observe(box);
    let live = true;
    document.fonts?.ready.then(() => { if (live) place(false); }); // text widths change once the web font is in
    return () => { live = false; ro.disconnect(); };
  }, [ref, picked, key]);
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
