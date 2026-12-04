const byId = (id) => document.getElementById(id);
const prompt = byId("prompt");
const operator = byId("operator");
const live = byId("live");
const statusLabels = {
  approved: "Approved", provisioning: "Provisioning", ready: "Ready", cleaning: "Cleaning",
  removed: "Removed", failed: "Provisioning failed", cleanup_failed: "Cleanup incomplete",
};
const caseLabels = { success: "Succeed", retry: "Recover after retry", fail: "Always fail" };
let snapshot;
let actionPending = false;
let appliedRequest = 0;
let nextRequest = 0;

function node(tag, content, className) {
  const element = document.createElement(tag);
  if (content) element.textContent = content;
  if (className) element.className = className;
  return element;
}

function notice(message) {
  const element = byId("notice");
  element.textContent = message;
  element.hidden = !message;
}

async function request(path, body) {
  const sequence = ++nextRequest;
  const headers = {};
  const key = byId("operator-key").value;
  if (key && body) headers["x-aero-operator"] = key;
  if (body) headers["content-type"] = "application/json";
  const response = await fetch(`/api/${path}`, {
    method: body ? "POST" : "GET",
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await response.json();
  if (!response.ok) throw new Error(json.error ?? "The request failed.");
  if (sequence > appliedRequest) {
    snapshot = json;
    appliedRequest = sequence;
    render();
  }
  return json;
}

function renderMessages() {
  if (!snapshot.messages.length) return;
  const list = byId("messages");
  const signature = JSON.stringify(snapshot.messages);
  if (list.dataset.signature === signature) return;
  list.dataset.signature = signature;
  list.replaceChildren(...snapshot.messages.map(({ role, content }) =>
    node("p", content, `bubble ${role}`),
  ));
  list.scrollTop = list.scrollHeight;
}

function renderPlan(plan, run) {
  const target = byId("plan");
  if (!plan) {
    target.replaceChildren(node("p", "Your deployment plan will appear here for approval.", "empty"));
    return;
  }
  const list = node("dl", "", "plan-grid");
  const items = [
    ["Workload", plan.name], ["Primary queue", plan.queueName, "code"],
    ["Dead-letter", plan.deadLetterName, "code"], ["Retries", String(plan.retries)],
    ["Lifetime", `${plan.ttlMinutes} min from approval`],
  ];
  if (run?.plan.id === plan.id) items.push(["Expires", new Date(run.expiresAt).toLocaleString()]);
  for (const [key, value, className] of items) list.append(node("dt", key), node("dd", value, className));
  target.replaceChildren(list);
}

function render() {
  if (!snapshot) return;
  const { plan, run, timeline, tests } = snapshot;
  const active = run && ["approved", "provisioning", "ready", "cleaning", "cleanup_failed"].includes(run.phase);
  const ready = run?.phase === "ready" && run.expiresAt > Date.now();
  byId("mode").replaceChildren(node("span", "", "signal"), document.createTextNode(
    (run && (active || run.plan.id === plan?.id) ? run.mode === "cloudflare" : live.checked) ? " Live Cloudflare" : " Simulation",
  ));
  byId("phase").textContent = run ? statusLabels[run.phase] : plan ? "Approval required" : "Waiting for a plan";
  renderMessages();
  renderPlan(active ? run.plan : plan, run);
  byId("send").disabled = actionPending;
  byId("plan-actions").hidden = !plan || active || run?.plan.id === plan.id;
  byId("approve").disabled = actionPending;
  byId("tests").hidden = !ready && !Object.keys(tests).length;
  byId("run").hidden = !run;
  byId("cleanup").hidden = run?.phase !== "ready";
  byId("cleanup").disabled = actionPending;
  for (const button of document.querySelectorAll("[data-scenario]")) {
    button.disabled = actionPending || !ready || Boolean(tests[button.dataset.scenario]);
  }
  const results = byId("test-results");
  const signature = JSON.stringify(tests);
  if (results.dataset.signature !== signature) {
    results.dataset.signature = signature;
    const expanded = new Set([...results.querySelectorAll("details[open]")].map((item) => item.dataset.event));
    const testRows = Object.entries(tests).map(([scenario, result]) => {
      const row = node("div");
      row.append(node("p", `${caseLabels[scenario]} · ${result.status} · ${result.eventId}`, "test-status"));
      if (result.deadLetterPayload) {
        const detail = node("details", "", "payload");
        detail.dataset.event = result.eventId;
        detail.open = expanded.has(result.eventId);
        detail.append(node("summary", "Inspect dead-letter payload"), node("pre", JSON.stringify(result.deadLetterPayload, null, 2)));
        row.append(detail);
      }
      return row;
    });
    results.replaceChildren(...testRows);
  }
  const items = timeline.map((event) => {
    const item = node("li");
    const time = new Date(event.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
    item.append(node("strong", event.label), node("small", `${time} · ${event.detail}`));
    return item;
  });
  byId("timeline").replaceChildren(...items);
}

async function act(callback) {
  if (actionPending || !snapshot) return;
  actionPending = true;
  notice("");
  render();
  try {
    await callback();
  } catch (error) {
    notice(error.message);
  } finally {
    actionPending = false;
    render();
  }
}

byId("chat").addEventListener("submit", (event) => {
  event.preventDefault();
  const message = prompt.value.trim();
  if (!message) return;
  void act(async () => {
    const list = byId("messages");
    const pending = node("p", "Preparing a reply…", "bubble assistant pending");
    list.append(pending);
    list.scrollTop = list.scrollHeight;
    try {
      await request("chat", { message });
      if (prompt.value.trim() === message) prompt.value = "";
    } finally {
      pending.remove();
    }
  });
});
prompt.addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    byId("chat").requestSubmit();
  }
});
byId("sample").addEventListener("click", () => {
  prompt.value = "Set up a sandbox for order webhooks. Retry failed events twice, keep failed events in a dead-letter queue, and tear it down in 15 minutes.";
  prompt.focus();
});
byId("operator-button").addEventListener("click", () => {
  operator.hidden = !operator.hidden;
  byId("operator-button").setAttribute("aria-expanded", String(!operator.hidden));
  if (!operator.hidden) byId("operator-key").focus();
});
live.addEventListener("change", render);
byId("approve").addEventListener("click", () => void act(() => request("approve", {
  planId: snapshot.plan.id, live: live.checked, injectFault: byId("inject").checked,
})));
byId("cleanup").addEventListener("click", () => void act(() => request("cleanup", { runId: snapshot.run.plan.id })));
for (const button of document.querySelectorAll("[data-scenario]")) {
  button.addEventListener("click", () => void act(() => request("test", {
    runId: snapshot.run.plan.id, scenario: button.dataset.scenario,
  })));
}

async function refresh() {
  try {
    if (!actionPending && !document.hidden) await request("lab");
  } catch (error) {
    if (!snapshot) notice(error.message);
  } finally {
    const running = ["approved", "provisioning", "ready", "cleaning"].includes(snapshot?.run?.phase);
    setTimeout(refresh, running ? 1700 : 5000);
  }
}
void refresh();
