const status = document.querySelector("#handoff-status");
const retry = document.querySelector("#retry");
retry.addEventListener("click", () => location.reload());

try {
  const params = new URLSearchParams(location.search);
  const worker = params.get("worker"), thread = params.get("thread");
  if (!worker || !thread) throw new Error("Open this page using an ‘Open in T3’ link in Studio.");
  const response = await fetch(`/api/workers/${encodeURIComponent(worker)}/browser-link`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ thread }), cache: "no-store",
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error ?? "T3 sign-in failed. Check this computer's connection in Studio.");
  const url = new URL(data.url);
  if (!["http:", "https:"].includes(url.protocol)) throw new Error("T3 returned an invalid browser address.");
  location.replace(url.href);
} catch (e) {
  status.textContent = e.message ?? "Could not open T3. Check the computer's connection in Studio.";
  retry.hidden = false;
}
