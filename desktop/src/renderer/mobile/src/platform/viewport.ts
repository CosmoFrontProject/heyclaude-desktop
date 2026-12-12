export function trackViewport() {
  const viewport = window.visualViewport;
  const style = document.documentElement.style;
  function update() {
    const height = viewport?.height ?? window.innerHeight;
    const top = viewport?.offsetTop ?? 0;
    style.setProperty("--visible-height", height + "px");
    style.setProperty("--visible-top", top + "px");
    style.setProperty("--keyboard-inset", Math.max(0, window.innerHeight - height - top) + "px");
  }
  update();
  viewport?.addEventListener("resize", update);
  viewport?.addEventListener("scroll", update);
  window.addEventListener("resize", update);
  return () => {
    viewport?.removeEventListener("resize", update);
    viewport?.removeEventListener("scroll", update);
    window.removeEventListener("resize", update);
  };
}
