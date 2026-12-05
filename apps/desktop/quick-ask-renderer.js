const prompt = document.getElementById("prompt");
const status = document.getElementById("status");
const hint = status.textContent;
// What the status line says after Enter; the text always stays until New thread takes it.
const answers = {
  accepted: "Waiting for New thread. It starts the next time New thread opens.",
  busy: "Not sent yet. An earlier quick ask is still waiting for New thread.",
  "too-long": "Too long to send. Shorten it and press Enter again.",
};

// Opening keeps an unsent draft.
window.useagentQuickAsk.onOpen(() => prompt.focus());

// The text stays until New thread takes it; words edited since then stay too.
window.useagentQuickAsk.onTaken((text) => {
  if (prompt.value.trim() === text) prompt.value = "";
  status.textContent = hint;
});

prompt.addEventListener("keydown", async (event) => {
  if (event.key === "Escape") {
    event.preventDefault();
    window.useagentQuickAsk.close();
    return;
  }
  if (event.key === "Enter" && !event.shiftKey && !event.isComposing && event.keyCode !== 229) {
    event.preventDefault();
    const text = prompt.value;
    if (!text.trim()) return;
    const answer = await window.useagentQuickAsk.submit(text);
    if (Object.hasOwn(answers, answer)) status.textContent = answers[answer];
  }
});
