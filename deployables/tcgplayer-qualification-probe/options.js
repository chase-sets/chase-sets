const CONFIRMATION = "RUN ONE BATCH";
const READ_ONLY_CONFIRMATION = "RUN READ ONLY";
const status = document.querySelector("#status");
const baseline = document.querySelector("#baseline");
const confirmation = document.querySelector("#confirmation");
const run = document.querySelector("#run");
const readOnlyBaseline = document.querySelector("#readOnlyBaseline");
const readOnlyConfirmation = document.querySelector("#readOnlyConfirmation");
const runReadOnly = document.querySelector("#runReadOnly");
const moveBaseline = document.querySelector("#moveBaseline");
const moveStagedBaseline = document.querySelector("#moveStagedBaseline");
const moveConfirmation = document.querySelector("#moveConfirmation");
// Each Move to Live step has its own button, armed only by its own phrase.
const moveButtons = [...document.querySelectorAll("button[data-step]")];
const send = (type) => chrome.runtime.sendMessage({ type });
const render = (value) => {
  status.textContent = typeof value === "string" ? value : JSON.stringify(value, null, 2);
};
// The worker runs the batch only while this page holds its port open, and each ping is an event that keeps
// the worker alive between the batch's requests.
let port = chrome.runtime.connect({ name: "qualification-probe-options" });
port.onMessage.addListener((message) => {
  if (message?.type === "batch-result" || message?.type === "read-only-result" || message?.type === "move-step-result")
    render(message.result);
});
port.onDisconnect.addListener(() => {
  port = null;
  run.disabled = true;
  runReadOnly.disabled = true;
  for (const button of moveButtons) button.disabled = true;
  render("The worker connection closed. A running batch has stopped. Reload this page.");
});
setInterval(() => {
  try {
    port?.postMessage({ type: "ping" });
  } catch {
    // The disconnect handler reports a closed port.
  }
}, 20_000);
const ready = () => {
  run.disabled = !(port && baseline.files?.length === 1 && confirmation.value === CONFIRMATION);
};
baseline.addEventListener("change", ready);
confirmation.addEventListener("input", ready);
const readOnlyReady = () => {
  runReadOnly.disabled = !(
    port &&
    readOnlyBaseline.files?.length === 1 &&
    readOnlyConfirmation.value === READ_ONLY_CONFIRMATION
  );
};
readOnlyBaseline.addEventListener("change", readOnlyReady);
readOnlyConfirmation.addEventListener("input", readOnlyReady);
async function startBatch() {
  if (run.disabled || !port) return;
  run.disabled = true;
  const typed = confirmation.value;
  confirmation.value = "";
  // The baseline stays in this browser: it goes to the worker for this one batch and is never stored.
  const text = await baseline.files[0].text();
  render("Batch running. Keep this page open: five requests, one minute apart.");
  port?.postMessage({ type: "run-batch", confirmation: typed, baseline: text });
}
async function startReadOnly() {
  if (runReadOnly.disabled || !port) return;
  runReadOnly.disabled = true;
  const typed = readOnlyConfirmation.value;
  readOnlyConfirmation.value = "";
  // The page export stays in this browser: it goes to the worker for this one run and is never stored.
  const text = await readOnlyBaseline.files[0].text();
  render("Read-only run in progress. Keep this page open: three reads, one minute apart.");
  port?.postMessage({ type: "run-read-only", confirmation: typed, baseline: text });
}
const moveReady = () => {
  for (const button of moveButtons)
    button.disabled = !(
      port &&
      moveBaseline.files?.length === 1 &&
      moveStagedBaseline.files?.length === 1 &&
      moveConfirmation.value === button.dataset.phrase
    );
};
moveBaseline.addEventListener("change", moveReady);
moveStagedBaseline.addEventListener("change", moveReady);
moveConfirmation.addEventListener("input", moveReady);
async function startMoveStep(button) {
  if (button.disabled || !port) return;
  for (const other of moveButtons) other.disabled = true;
  const typed = moveConfirmation.value;
  moveConfirmation.value = "";
  // The two exports stay in this browser: they go to the worker for this one step and are never stored.
  const text = await moveBaseline.files[0].text();
  const stagedText = await moveStagedBaseline.files[0].text();
  render("Move to Live step running. Keep this page open until its result appears.");
  port?.postMessage({
    type: "run-move-step",
    step: button.dataset.step,
    confirmation: typed,
    baseline: text,
    stagedBaseline: stagedText,
  });
}
for (const button of moveButtons) button.addEventListener("click", () => void startMoveStep(button));
async function downloadReceipt(command = "receipt", name = "tcgplayer-staged-import-capture.json") {
  const response = await send(command);
  if (!response?.receipt) return render(response);
  const blob = new Blob([JSON.stringify(response.receipt, null, 2) + "\n"], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
  URL.revokeObjectURL(url);
  render("Downloaded closed receipt");
}
run.addEventListener("click", () => void startBatch());
runReadOnly.addEventListener("click", () => void startReadOnly());
document.querySelector("#start").addEventListener("click", () => void send("start").then(render));
document.querySelector("#stop").addEventListener("click", () => void send("stop").then(render));
document.querySelector("#download").addEventListener("click", () => void downloadReceipt());
document
  .querySelector("#downloadReadOnly")
  .addEventListener(
    "click",
    () => void downloadReceipt("read-only-receipt", "tcgplayer-staged-read-only-observation.json"),
  );
document
  .querySelector("#downloadMove")
  .addEventListener("click", () => void downloadReceipt("move-receipt", "tcgplayer-move-to-live-capture.json"));
chrome.runtime.sendMessage({ type: "status" }).then(render);
