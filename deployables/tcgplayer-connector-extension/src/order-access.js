const button = document.querySelector("button");
const message = document.querySelector('[role="status"]');
async function granted() {
  button.hidden = true;
  message.textContent = "Order access is on. You can close this tab.";
  await chrome.storage.session.remove(["orderHistoryPrompt", "orderHistoryDeclined"]);
  // An older tab must not replace a newer pause, hold or pairing warning.
  if ((await chrome.action.getTitle({})) === document.querySelector("h1").textContent)
    await chrome.action.setTitle({ title: "paired-idle" });
}
async function prepare() {
  const session = await chrome.storage.session.get(["orderHistoryPrompt"]);
  if (await chrome.permissions.contains({ origins: orderOrigins })) return granted();
  if (!session.orderHistoryPrompt) {
    message.textContent = "Open Channels and check your pairing to continue.";
    button.hidden = true;
    return;
  }
  button.disabled = false;
}
async function requestAccess() {
  const pending = chrome.permissions.request({ origins: orderOrigins });
  button.disabled = true;
  if (await pending.catch(() => false)) return granted();
  message.textContent = "Access is still off. Choose Try again to allow it.";
  button.textContent = "Try again";
  button.disabled = false;
}
button.addEventListener("click", () => void requestAccess());
void prepare();
