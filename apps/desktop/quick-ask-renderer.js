const prompt = document.getElementById("prompt");
const status = document.getElementById("status");
const hint = status.textContent;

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
    if (await window.useagentQuickAsk.submit(text)) {
      status.textContent = "Waiting for New thread. It starts the next time New thread opens.";
    }
  }
});
