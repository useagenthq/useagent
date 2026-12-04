const prompt = document.getElementById("prompt");

function resetAndFocus() {
  prompt.value = "";
  prompt.focus();
}

window.useagentQuickAsk.onOpen(resetAndFocus);

prompt.addEventListener("keydown", (event) => {
  if (event.key === "Escape") {
    event.preventDefault();
    window.useagentQuickAsk.close();
    return;
  }
  if (event.key === "Enter" && !event.shiftKey && !event.isComposing && event.keyCode !== 229) {
    event.preventDefault();
    if (prompt.value.trim()) window.useagentQuickAsk.submit(prompt.value);
  }
});
