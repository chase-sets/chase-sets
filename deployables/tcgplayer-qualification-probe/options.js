const status = document.querySelector("#status");
const send = (type) => chrome.runtime.sendMessage({ type });
const render = (value) => {
  status.textContent = typeof value === "string" ? value : JSON.stringify(value, null, 2);
};
document.querySelector("#start").addEventListener("click", async () => render(await send("start")));
document.querySelector("#stop").addEventListener("click", async () => render(await send("stop")));
document.querySelector("#download").addEventListener("click", async () => {
  const response = await send("receipt");
  if (!response?.receipt) return render(response);
  const blob = new Blob([JSON.stringify(response.receipt, null, 2) + "\n"], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = "tcgplayer-staged-import-capture.json";
  link.click();
  URL.revokeObjectURL(url);
  render("Downloaded closed receipt");
});
chrome.runtime.sendMessage({ type: "status" }).then(render);
