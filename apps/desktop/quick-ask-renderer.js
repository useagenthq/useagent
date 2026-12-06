const prompt = document.getElementById("prompt");
const status = document.getElementById("status");
const hint = status.textContent;
// What the status line says after Enter; the text always stays until New thread takes it.
const answers = {
  accepted: "Waiting. It starts the next time New thread opens in the workspace you sent it from.",
  busy: "Not sent yet. An earlier quick ask is still waiting for New thread.",
  "too-long": "Too long to send. Shorten it and press Enter again.",
  "signed-out": "Not sent yet. Sign in to a workspace in UseAgent, then press Enter again.",
  changed: "Not sent yet. This was typed in another workspace. Press Enter to send it to the one open now.",
  unchecked: "Not sent yet. Press Enter again to send it to the workspace open now.",
  failed: "Not sent yet. Something went wrong. Press Enter to try again.",
};
let empty = true;
let submitting = false;

// Opening keeps an unsent draft.
window.useagentQuickAsk.onOpen(() => prompt.focus());

// Text typed into an empty field starts a new draft: the app notes the workspace it was typed in.
prompt.addEventListener("input", () => {
  if (empty && prompt.value.trim()) window.useagentQuickAsk.draftStarted();
  empty = !prompt.value.trim();
});

// The text stays until New thread takes it; words edited since then stay too.
window.useagentQuickAsk.onTaken((text) => {
  if (prompt.value.trim() === text) prompt.value = "";
  empty = !prompt.value.trim();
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
    // One Enter at a time, and never a held key: each answer is on the status line before the next Enter.
    if (!text.trim() || submitting || event.repeat) return;
    submitting = true;
    try {
      const answer = await window.useagentQuickAsk.submit(text);
      if (Object.hasOwn(answers, answer)) status.textContent = answers[answer];
    } finally {
      submitting = false;
    }
  }
});
