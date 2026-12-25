(() => {
  const issuer = document.documentElement.dataset.issuer;
  const byId = id => document.getElementById(id);
  const access = byId("access"), workspace = byId("workspace"), form = byId("scope");
  const coverage = byId("coverage"), repair = byId("repair"), run = byId("run"), airflow = byId("airflow");
  let channel, attempt, token, csrf, current, expires = 0, ready = false, stopped = false;
  let busy = false, exchanging = false, nextPoll = 0, refreshAttempted = false, lastActivityAt = 0;
  const errors = {
    invalid_period: "Выбери прошедшие даты. Период может содержать до 62 дней.",
    cabinet_denied: "Кабинет недоступен.",
    access_denied: "Доступ к действию не подтверждён.",
    source_unavailable: "Не удалось подтвердить данные за этот период.",
    airflow_unavailable: "Airflow не подтвердил состояние. Проверь журнал позже.",
    overlapping_run: "По пересекающимся датам уже есть активное задание.",
    repair_rejected: "Airflow отклонил запуск. Проверь настройки процесса.",
  };
  function send(type, fields = {}) {
    if (channel) parent.postMessage({ v: 1, type, channel, ...fields }, issuer);
  }
  function reportActivity(event) {
    if (!event.isTrusted || !ready || stopped || !channel) return;
    const now = Date.now();
    if (now - lastActivityAt < 25000) return;
    lastActivityAt = now;
    send("activity", { path: "/overview" });
  }
  for (const name of ["pointerdown", "keydown", "wheel"]) {
    window.addEventListener(name, reportActivity, { passive: true });
  }
  function size() {
    send("height", { height: Math.min(6000, Math.max(260, document.body.scrollHeight)) });
  }
  new ResizeObserver(size).observe(document.body);
  async function api(path, payload) {
    const headers = {};
    if (token) headers["Authorization"] = "Bearer " + token;
    const options = { cache: "no-store", signal: AbortSignal.timeout(11000) };
    if (payload !== undefined) {
      options.method = "POST";
      headers["Content-Type"] = "application/json";
      headers["X-CSRF-Token"] = csrf || "";
      options.body = JSON.stringify(payload);
    }
    if (Object.keys(headers).length) options.headers = headers;
    const response = await fetch(path, options);
    const data = await response.json();
    if (!response.ok) {
      const error = new Error(errors[data.error] || "Операция не подтверждена. Проверь состояние перед повтором.");
      error.status = response.status;
      throw error;
    }
    return data;
  }
  function stop(error) {
    stopped = true;
    ready = false;
    workspace.hidden = true;
    access.hidden = false;
    access.textContent = "Доступ к приложению не подтверждён.";
    send("error", { error });
  }
  async function prepare() {
    if (exchanging || stopped) return;
    exchanging = true;
    try {
      const result = await api("/bridge/prepare", { channel });
      attempt = result.attempt;
      send("ready", { attempt, challenge: result.challenge, contract: 1 });
    } catch {
      stop("center_unavailable");
    } finally {
      exchanging = false;
    }
  }
  function yesterday() {
    const parts = new Intl.DateTimeFormat("en", { timeZone: "Europe/Moscow", year: "numeric", month: "numeric", day: "numeric" }).formatToParts();
    const fields = Object.fromEntries(parts.map(part => [part.type, part.value]));
    return new Date(Date.UTC(Number(fields.year), Number(fields.month) - 1, Number(fields.day) - 1)).toISOString().slice(0, 10);
  }
  async function show() {
    const data = await api("/bridge/cabinets");
    const select = byId("cabinet");
    select.replaceChildren(...Object.entries(data.cabinets).map(([key, label]) => new Option(label, key)));
    for (const id of ["date-from", "date-to"]) {
      const input = byId(id);
      input.value = input.max = yesterday();
    }
    workspace.hidden = false;
    access.hidden = true;
    ready = true;
    send("loaded", { version: "1.0.0" });
    size();
  }
  const shape = {
    init: ["theme", "path"], authorize: ["code", "attempt"], theme: ["theme"], flush: ["request"], suspend: [],
  };
  window.addEventListener("message", async event => {
    if (event.origin !== issuer || event.source !== parent || parent === window) return;
    const m = event.data;
    if (!m || typeof m !== "object" || m.v !== 1 || !/^[a-f0-9]{32}$/.test(m.channel || "") ||
        !Object.hasOwn(shape, m.type) ||
        Object.keys(m).sort().join(",") !== ["v", "type", "channel", ...shape[m.type]].sort().join(",")) return;
    if (m.type === "init") {
      if (channel || m.path !== "/overview") return;
      channel = m.channel;
      document.documentElement.dataset.theme = m.theme === "dark" ? "dark" : "light";
      await prepare();
      return;
    }
    if (m.channel !== channel || stopped) return;
    if (m.type === "suspend") return stop("session_expired");
    if (m.type === "theme") document.documentElement.dataset.theme = m.theme === "dark" ? "dark" : "light";
    if (m.type === "flush") send("flushed", { request: m.request, ok: true });
    if (m.type !== "authorize" || exchanging || m.attempt !== attempt || !/^[A-Za-z0-9_-]{43}$/.test(m.code)) return;
    exchanging = true;
    try {
      const result = await api("/bridge/exchange", { attempt, channel, code: m.code });
      token = result.token;
      csrf = result.csrf;
      expires = result.expires * 1000;
      refreshAttempted = false;
      if (!ready) await show();
    } catch (error) {
      stop(error.status === 401 || error.status === 403 ? "access_denied" : "center_unavailable");
    } finally {
      exchanging = false;
    }
  });
  function display(value) {
    const runId = value.run_id;
    run.hidden = !/^basework__[a-f0-9]{32}$/.test(runId || "");
    if (run.hidden) run.removeAttribute("href");
    else run.href = new URL("/dags/ozon_postings_dag/runs/" + runId, airflow.href).href;
    const resolvedCoverage = value.coverage === "complete" || value.coverage === "empty";
    repair.hidden = resolvedCoverage || value.coverage !== "missing" || ["queued", "running", "unknown", "success"].includes(value.state);
    if (value.state === "queued") coverage.textContent = "Сбор в очереди.";
    else if (value.state === "running") coverage.textContent = "Сбор идёт.";
    else if (value.state === "unknown") coverage.textContent = "Запуск пока не подтверждён. BaseWork проверяет его состояние.";
    else if (resolvedCoverage) coverage.textContent = value.coverage === "complete" ?
      "Данные за выбранный период подтверждены." : "Период подтверждён. Отправлений нет.";
    else if (value.state === "failed") {
      coverage.textContent = "Сбор завершился ошибкой. Подробности в Airflow.";
      repair.hidden = value.coverage !== "missing" && value.coverage !== undefined;
    } else if (value.coverage === "missing") coverage.textContent = value.state === "success" ?
      "Airflow завершил сбор, покрытие пока не подтверждено." : "За выбранный период есть пропуски.";
    nextPoll = ["queued", "running", "unknown"].includes(value.state) ? Date.now() + 4000 : 0;
  }
  form.oninput = () => {
    current = null;
    nextPoll = 0;
    repair.hidden = run.hidden = true;
    coverage.textContent = "";
  };
  form.onsubmit = async event => {
    event.preventDefault();
    if (!ready || busy) return;
    const values = Object.fromEntries(new FormData(form));
    current = values;
    busy = true;
    coverage.textContent = "Проверяем период…";
    repair.hidden = run.hidden = true;
    nextPoll = 0;
    try {
      const query = new URLSearchParams(values);
      const [result, job] = await Promise.all([api("/bridge/coverage?" + query), api("/bridge/job?" + query)]);
      if (current === values) display({ ...result, ...job });
    } catch (error) {
      if (current === values) coverage.textContent = error.message;
    } finally {
      busy = false;
    }
  };
  repair.onclick = async () => {
    const values = current;
    if (!values || !ready || busy) return;
    busy = repair.disabled = true;
    coverage.textContent = "Проверяем и ставим сбор в очередь…";
    try {
      const value = await api("/bridge/repair", values);
      if (current === values) display(value);
    } catch (error) {
      if (current === values) coverage.textContent = error.message;
    } finally {
      busy = repair.disabled = false;
    }
  };
  setInterval(async () => {
    if (!ready || stopped) return;
    if (!exchanging && Date.now() > expires - 25000) {
      await prepare();
      return;
    }
    if (exchanging || busy) return;
    try {
      await api("/bridge/access");
      if (!current || !nextPoll || Date.now() < nextPoll) return;
      const values = current;
      nextPoll = Date.now() + 4000;
      const result = await api("/bridge/job?" + new URLSearchParams(values));
      if (current === values) display(result);
    } catch (error) {
      if (error.status === 401 && !refreshAttempted) {
        refreshAttempted = true;
        token = undefined;
        await prepare();
      } else if (error.status === 401 || error.status === 403) stop("session_expired");
      else coverage.textContent = error.message;
    }
  }, 5000);
})();
