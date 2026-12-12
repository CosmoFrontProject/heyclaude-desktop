let ended;
function update() {
  const seconds = ended === undefined ? undefined : Math.max(0, Math.ceil((ended + 300000 - Date.now()) / 1000));
  const text = seconds === undefined ? "缓存 —" : seconds === 0 ? "缓存已过期"
    : "缓存 " + Math.floor(seconds / 60) + ":" + String(seconds % 60).padStart(2, "0");
  heyclaude.send({ type: "statusBar.set", text, tone: seconds < 60 ? "warn" : "normal" });
}
heyclaude.on(data => {
  if (data.type !== "sessions") return;
  ended = undefined;
  for (const s of data.sessions) {
    if (s.live && Number.isFinite(s.lastTurnEndedAt) && (ended === undefined || s.lastTurnEndedAt > ended)) ended = s.lastTurnEndedAt;
  }
  update();
});
heyclaude.send({ type: "session.observe" });
update();
setInterval(update, 1000);
