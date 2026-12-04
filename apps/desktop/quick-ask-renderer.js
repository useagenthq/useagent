const prompt = document.getElementById("prompt");

// Opening keeps an unsent draft; only a quick ask the app accepted clears the field.
window.useagentQuickAsk.onOpen(() => prompt.focus());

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
    const accepted = await window.useagentQuickAsk.submit(text);
    if (accepted && prompt.value === text) prompt.value = "";
  }
});
