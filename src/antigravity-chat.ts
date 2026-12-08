type Project = { id: string; name: string };

export function mountAntigravityChat(root: HTMLElement) {
  root.innerHTML = `
    <h2>Antigravity CLI</h2>
    <p>Planning mode · Each request is independent. CLI permission settings still apply.</p>
    <p data-agy-state role="status">Checking CLI…</p>
    <form data-agy-form style="display:grid;gap:12px">
      <label>Project <select data-agy-project required style="width:100%"></select></label>
      <label>Prompt <textarea data-agy-prompt rows="4" required maxlength="16000" style="width:100%;box-sizing:border-box"></textarea></label>
      <div class="ix-actions"><button type="submit" class="primary" disabled>Run plan</button><button type="button" data-agy-stop disabled>Cancel request</button></div>
    </form>
    <div data-agy-history aria-live="polite" style="max-height:55vh;overflow:auto;overflow-wrap:anywhere"></div>`;
  const form = root.querySelector<HTMLFormElement>("[data-agy-form]")!;
  const project = root.querySelector<HTMLSelectElement>("[data-agy-project]")!;
  const prompt = root.querySelector<HTMLTextAreaElement>("[data-agy-prompt]")!;
  const state = root.querySelector<HTMLElement>("[data-agy-state]")!;
  const history = root.querySelector<HTMLElement>("[data-agy-history]")!;
  const submit = form.querySelector<HTMLButtonElement>("[type=submit]")!;
  const stop = form.querySelector<HTMLButtonElement>("[data-agy-stop]")!;
  let installed = false;
  let active: AbortController | null = null;
  function sync() {
    submit.disabled = !installed || !project.value || Boolean(active);
    stop.disabled = !active;
    project.disabled = Boolean(active);
  }
  function append(label: string, value: string) {
    const row = document.createElement("section");
    const heading = document.createElement("strong");
    const body = document.createElement("pre");
    heading.textContent = label;
    body.textContent = value;
    body.style.whiteSpace = "pre-wrap";
    row.append(heading, body);
    history.append(row);
    while (history.childElementCount > 20) history.firstElementChild?.remove();
    history.scrollTop = history.scrollHeight;
  }
  project.addEventListener("change", sync);
  stop.addEventListener("click", () => active?.abort());
  form.addEventListener("submit", async event => {
    event.preventDefault();
    if (active || !installed || !project.value || !prompt.value.trim()) return;
    if (!window.confirm("Send this prompt and selected project context to Antigravity? CLI tools follow host permission settings.")) return;
    const controller = new AbortController();
    active = controller;
    const text = prompt.value;
    append("You", text);
    prompt.value = "";
    state.textContent = "Running Antigravity…";
    sync();
    try {
      const response = await fetch("/api/integrations/antigravity/chat", {
        method: "POST",
        headers: { "content-type": "application/json", "x-pocket-operation-id": crypto.randomUUID?.() || Date.now().toString(36) + Math.random().toString(36).slice(2) },
        body: JSON.stringify({ projectId: project.value, prompt: text }),
        signal: controller.signal
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || "Request failed");
      append("Antigravity", result.output || "(No text output)");
      if (result.notice) append("CLI notice", result.notice);
      state.textContent = "Finished";
    } catch (error) {
      state.textContent = controller.signal.aborted ? "Request cancelled" : error instanceof Error ? error.message : "Request failed";
    } finally {
      active = null;
      sync();
    }
  });
  return {
    update(projects: Project[], ready: boolean, version: string | null) {
      installed = ready;
      const previous = project.value;
      project.replaceChildren();
      for (const item of projects) {
        const option = document.createElement("option");
        option.value = item.id;
        option.textContent = item.name;
        project.append(option);
      }
      if (projects.some(item => item.id === previous)) project.value = previous;
      if (!active) state.textContent = ready ? "CLI available" + (version ? " · " + version : "") + " · Sign-in checked on execution" : "CLI not detected. Install and sign in on the host.";
      sync();
    }
  };
}
