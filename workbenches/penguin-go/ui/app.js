import { lang, S } from "./strings.js";

const $ = (id) => document.getElementById(id);

document.documentElement.lang = lang;
document.title = S.title;
for (const el of document.querySelectorAll("[data-label]")) {
  const key = el.dataset.label;
  if (key && S[key]) el.textContent = S[key];
}
$("cookie-input").placeholder = S.cookiePlaceholder;
$("apikey-input").placeholder = S.apiKeyPlaceholder;

const SDK_PATH = "../sdk/workbench.js";
let sdk = null;
let apiBase = "/api";
let projectId = "default_project";

let refreshTimer = null;
let browserWatchTimer = null;
let isRefreshing = false;
let isCheckingIn = false;
let autoCheckinAfterBrowserLogin = false;
let latestState = null;

async function ensureSdk() {
  if (sdk) return;
  try {
    const loaded = await import(SDK_PATH);
    sdk = loaded;
    apiBase = loaded.apiBase || "/api";
    const prefix = apiBase + "/projects/";
    if (location.pathname.startsWith(prefix)) {
      projectId = location.pathname.slice(prefix.length).split("/")[0] || "default_project";
    }
  } catch {
    apiBase = "/api";
  }
}

async function apiFetch(url, method = "GET", body) {
  const res = await fetch(url, {
    method,
    credentials: "same-origin",
    headers: body !== undefined ? { "Content-Type": "application/json" } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  let payload = null;
  if (res.status !== 204) {
    try {
      payload = await res.json();
    } catch {
      payload = null;
    }
  }
  if (!res.ok) {
    const msg =
      payload?.error?.message ||
      payload?.message ||
      `HTTP ${res.status}`;
    const err = new Error(msg);
    err.status = res.status;
    err.code = payload?.error?.code;
    throw err;
  }
  return payload;
}

function formatCny(val, digits = 4) {
  if (val === undefined || val === null || val === "") return "¥—";
  const num = Number(val);
  if (!Number.isFinite(num)) return `¥${val}`;
  const minDigits = num !== 0 && Math.abs(num) < 0.01 ? 4 : digits;
  return (
    "¥" +
    new Intl.NumberFormat(lang, {
      minimumFractionDigits: minDigits,
      maximumFractionDigits: Math.max(minDigits, 4),
    }).format(num)
  );
}

function formatUsd(cnyVal, rate = 7) {
  const num = Number(cnyVal);
  if (!Number.isFinite(num)) return "$—";
  const usd = num / (rate || 7);
  return (
    "$" +
    new Intl.NumberFormat(lang, {
      minimumFractionDigits: 2,
      maximumFractionDigits: 4,
    }).format(usd)
  );
}

function formatCompactTokens(tokens) {
  const num = Number(tokens || 0);
  if (!Number.isFinite(num)) return "0";
  if (num >= 1_000_000) return (num / 1_000_000).toFixed(2) + "M";
  if (num >= 1_000) return (num / 1_000).toFixed(1) + "K";
  return String(num);
}

function formatInt(n) {
  return new Intl.NumberFormat(lang).format(Number(n || 0));
}

function formatTime(iso) {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleTimeString(lang, { hour12: false });
}

function showToast(message, tone = "success") {
  const banner = $("toast-banner");
  banner.className = `banner banner-${tone}`;
  $("toast-message").textContent = message;
  banner.hidden = false;
}

$("toast-close-btn").onclick = () => {
  $("toast-banner").hidden = true;
};

/**
 * Checks if any tab in PenguinHarness's built-in browser is currently on https://go.penguin.ooo.
 * If found and logged in, reads its live /api/session, /api/me/balance, /api/me/shell,
 * and attempts to extract its cookies via CDP so the server backend stays in sync.
 */
async function probeBuiltinBrowserPenguinGo() {
  try {
    await ensureSdk();
    const { tabs } = await apiFetch(`${apiBase}/builtin-browser/tabs`);
    if (!Array.isArray(tabs) || tabs.length === 0) return null;
    const goTab = tabs.find(
      (t) => typeof t.url === "string" && /^https:\/\/go\.penguin\.ooo\b/i.test(t.url),
    );
    if (!goTab) return null;

    const probeScript = `
      (async () => {
        try {
          const [sRes, bRes, shRes] = await Promise.all([
            fetch("/api/session", { credentials: "same-origin", cache: "no-store" }),
            fetch("/api/me/balance", { credentials: "same-origin", cache: "no-store" }),
            fetch("/api/me/shell", { credentials: "same-origin", cache: "no-store" }),
          ]);
          const session = await sRes.json().catch(() => null);
          if (!session || !session.user || !session.user.id) {
            return { loggedIn: false, tabId: ${JSON.stringify(goTab.id)} };
          }
          const balance = await bRes.json().catch(() => ({}));
          const shell = await shRes.json().catch(() => ({}));
          return {
            loggedIn: true,
            tabId: ${JSON.stringify(goTab.id)},
            csrfToken: session.csrfToken,
            snapshot: {
              userId: session.user.id,
              username: session.user.username,
              avatarUrl: session.user.avatarUrl,
              accountUnits: balance.accountUnits,
              googleCreditUnits: balance.googleCreditUnits ?? "0",
              todayCostUnits: balance.todayCostUnits,
              settledCostUnits: balance.settledCostUnits,
              pendingRequestCount: balance.pendingRequestCount ?? 0,
              dailyCheckin: shell.dailyCheckin,
            },
          };
        } catch (e) {
          return { loggedIn: false, error: String(e) };
        }
      })()
    `;

    const execRes = await apiFetch(
      `${apiBase}/builtin-browser/tabs/${encodeURIComponent(goTab.id)}/exec`,
      "POST",
      { script: probeScript, noMonitor: true, timeoutMs: 8000 },
    );

    const result = execRes?.result ?? execRes?.value ?? execRes;
    if (!result || !result.loggedIn) {
      return { loggedIn: false, tabId: goTab.id };
    }

    // Also try extracting cookies via CDP Network.getCookies so the server can call go.penguin.ooo directly
    let sessionCookie = undefined;
    try {
      const cdpRes = await apiFetch(
        `${apiBase}/builtin-browser/tabs/${encodeURIComponent(goTab.id)}/cdp`,
        "POST",
        {
          method: "Network.getCookies",
          params: { urls: ["https://go.penguin.ooo/"] },
        },
      );
      const cookies = cdpRes?.result?.cookies;
      if (Array.isArray(cookies) && cookies.length > 0) {
        sessionCookie = cookies.map((c) => `${c.name}=${c.value}`).join("; ");
      }
    } catch {
      // CDP cookie extraction is optional if browserSnapshot is already obtained
    }

    return {
      loggedIn: true,
      tabId: goTab.id,
      csrfToken: result.csrfToken,
      snapshot: result.snapshot,
      sessionCookie,
    };
  } catch {
    return null;
  }
}

async function fetchLocalPenguinData(forceBalance = true) {
  await ensureSdk();
  const projectBase = `${apiBase}/projects/${encodeURIComponent(projectId)}`;
  const [balanceRes, modelsRes, usageDateRes, usageModelRes] = await Promise.allSettled([
    apiFetch(
      `${projectBase}/models/balance?provider=penguin-go${forceBalance ? "&force=1" : ""}`,
    ),
    apiFetch(`${projectBase}/models`),
    apiFetch(`${projectBase}/usage?days=7&groupBy=date`),
    apiFetch(`${projectBase}/usage?days=7&groupBy=model`),
  ]);

  return {
    balance: balanceRes.status === "fulfilled" ? balanceRes.value : null,
    models: modelsRes.status === "fulfilled" ? modelsRes.value : null,
    usageByDate: usageDateRes.status === "fulfilled" ? usageDateRes.value : null,
    usageByModel: usageModelRes.status === "fulfilled" ? usageModelRes.value : null,
  };
}

function renderAll(state, localData) {
  latestState = state;
  const upstream = state?.upstream ?? null;
  const localBal = localData?.balance ?? state?.localBridge?.balance ?? null;
  const usageDate = localData?.usageByDate ?? null;
  const usageModel = localData?.usageByModel ?? null;
  const modelsInfo = localData?.models ?? null;

  // 1. General Balance (通用余额)
  const generalCny =
    upstream?.generalBalanceCny ??
    (localBal?.ok && localBal?.amount ? localBal.amount : null);
  $("general-balance-value").textContent =
    generalCny !== null ? formatCny(generalCny, 4) : "¥—";

  const cnyPerUsd = upstream?.currency?.cnyPerUsd || 7;
  $("general-usd-equiv").textContent =
    generalCny !== null
      ? `${S.usdApprox} ${formatUsd(generalCny, cnyPerUsd)}`
      : `${S.usdApprox} $—`;

  if (upstream?.source === "web-session") {
    $("general-source-badge").textContent = S.sourceWebSession;
    $("general-source-badge").className = "badge badge-green";
  } else if (upstream?.source === "browser-tab") {
    $("general-source-badge").textContent = S.sourceBrowserTab;
    $("general-source-badge").className = "badge badge-green";
  } else if (upstream?.source === "api-key") {
    $("general-source-badge").textContent = S.sourceApiKey;
    $("general-source-badge").className = "badge badge-blue";
  } else {
    $("general-source-badge").textContent = S.sourceLocalBridge;
    $("general-source-badge").className = "badge badge-blue";
  }

  // 2. Google Dedicated Balance (Google 专用余额)
  const hasGoogleSynced =
    upstream &&
    (upstream.source === "web-session" ||
      upstream.source === "browser-tab" ||
      upstream.googleCreditCny !== undefined);
  const googleCny = upstream?.googleCreditCny ?? "0.0000";
  $("google-balance-value").textContent = formatCny(googleCny, 4);

  if (hasGoogleSynced) {
    $("google-source-badge").textContent = S.syncedLabel;
    $("google-source-badge").className = "badge badge-green";
    $("google-sync-btn").textContent = state?.dailyCheckin?.claimedToday
      ? S.checkedInBtn
      : S.checkinBtn;
  } else {
    $("google-source-badge").textContent = S.unsyncedLabel;
    $("google-source-badge").className = "badge badge-muted";
    $("google-sync-btn").textContent = S.loginToSyncGoogle;
  }

  // 3. Today's Consumed Quota (今日消耗额度)
  const localToday = usageDate?.summary?.today;
  const localLast7d = usageDate?.summary?.last7d;
  const localTotal = usageDate?.summary?.total;

  const todayCny =
    upstream?.todayConsumedCny !== undefined
      ? Number(upstream.todayConsumedCny)
      : localToday?.cost !== undefined && localToday?.cost !== null
        ? Number(localToday.cost)
        : null;

  $("today-consumed-value").textContent =
    todayCny !== null ? formatCny(todayCny, 4) : "¥0.0000";

  const todayReqs = localToday?.requests ?? 0;
  const todayTokens = localToday?.total ?? 0;
  $("today-consumed-sub").textContent = `${S.todayRequests} ${formatInt(todayReqs)} · ${S.todayTokens} ${formatCompactTokens(todayTokens)}`;

  const totalCostVal =
    upstream?.totalConsumedCny !== undefined
      ? Number(upstream.totalConsumedCny)
      : localTotal?.cost ?? 0;
  const last7dCostVal = localLast7d?.cost ?? totalCostVal;

  $("total-consumed-foot").textContent = `${S.totalConsumed} ${formatCny(totalCostVal, 4)}`;
  $("last7d-consumed-foot").textContent = `${S.last7dConsumed} ${formatCny(last7dCostVal, 4)}`;
  $("today-tokens-badge").textContent = `${formatCompactTokens(todayTokens)} Tokens`;

  // 4. Daily Check-in State (每日签到)
  const todayStr = state?.today || new Date(Date.now() + 480 * 60 * 1000).toISOString().slice(0, 10);
  const claimedToday = Boolean(state?.dailyCheckin?.claimedToday);
  const checkinConfig = state?.dailyCheckin?.config;

  $("checkin-date-badge").textContent = todayStr;
  $("hero-checkin-date").textContent = `${S.beijingDateLabel}: ${todayStr}`;

  if (checkinConfig && (checkinConfig.generalAmount > 0 || checkinConfig.googleCreditAmount > 0)) {
    const parts = [];
    if (checkinConfig.generalAmount > 0) {
      parts.push(`${S.generalBalanceTitle} +¥${checkinConfig.generalAmount}`);
    }
    if (checkinConfig.googleCreditAmount > 0) {
      parts.push(`${S.googleBalanceTitle} +¥${checkinConfig.googleCreditAmount}`);
    }
    const ruleText = `签到奖励：${parts.join(" + ")}`;
    $("checkin-reward-desc").textContent = ruleText;
    $("hero-checkin-rule").textContent = ruleText;
  } else {
    $("checkin-reward-desc").textContent = S.dailyCheckinCardSub;
    $("hero-checkin-rule").textContent = S.rewardPreviewDefault;
  }

  const checkinButtons = [
    { btn: $("header-checkin-btn"), label: $("header-checkin-label") },
    { btn: $("card-checkin-btn"), label: $("card-checkin-label") },
    { btn: $("hero-checkin-btn"), label: $("hero-checkin-label") },
  ];

  for (const { btn, label } of checkinButtons) {
    if (!btn || !label) continue;
    if (claimedToday) {
      btn.className = "btn btn-checked";
      btn.disabled = false;
      label.textContent = S.checkedInBtn;
    } else {
      btn.className = "btn btn-primary";
      btn.disabled = isCheckingIn;
      label.textContent = isCheckingIn ? S.checkingIn : S.checkinBtn;
    }
  }

  $("checkin-status-headline").textContent = claimedToday
    ? S.checkedInBtn
    : S.dailyCheckinCardTitle;

  // 5. Runtime Status Strip
  const providerMeta = modelsInfo?.providers?.["penguin-go"];
  const maskedKey =
    state?.auth?.apiKeyMasked || providerMeta?.apiKeyMasked || "ep_…";
  $("strip-api-key").textContent = maskedKey;

  const defModel = modelsInfo?.defaultModel;
  $("strip-default-model").textContent = defModel
    ? `${defModel.provider}/${defModel.modelId}`
    : "penguin-go/gemini-4-argon";

  const pendingReqs = upstream?.pendingRequestCount ?? 0;
  $("strip-pending-req").textContent = String(pendingReqs);
  $("strip-updated-at").textContent = formatTime(
    upstream?.updatedAt || localBal?.fetchedAt || new Date().toISOString(),
  );

  // Account & Auth status badges
  if (state?.auth?.webSessionConnected) {
    const uname = state.auth.username
      ? `${state.auth.username} (#${state.auth.userId})`
      : `#${state.auth.userId}`;
    $("account-user-badge").textContent = uname;
    $("account-user-badge").className = "badge badge-green";
    $("auth-state-badge").textContent = `${S.sourceWebSession}: ${uname}`;
    $("auth-state-badge").className = "badge badge-green";
  } else if (state?.auth?.hasApiKey) {
    $("auth-state-badge").textContent = `自定义 Key (${state.auth.apiKeyMasked})`;
    $("auth-state-badge").className = "badge badge-blue";
  } else {
    $("auth-state-badge").textContent = `项目密钥 (${maskedKey})`;
    $("auth-state-badge").className = "badge badge-blue";
  }

  // 6. Cost Composition Bar (Today's group in usageByDate)
  const dateGroups = Array.isArray(usageDate?.groups) ? usageDate.groups : [];
  const todayGroup = dateGroups.find((g) => g.key === todayStr) || dateGroups[0] || null;
  const parts = todayGroup?.costParts || { cacheRead: 0, cacheWrite: 0, output: 0 };
  const crCost = Number(parts.cacheRead || 0);
  const cwCost = Number(parts.cacheWrite || 0);
  const outCost = Number(parts.output || 0);
  const sumParts = crCost + cwCost + outCost;

  if (sumParts > 0) {
    $("bar-cache-read").style.width = `${((crCost / sumParts) * 100).toFixed(1)}%`;
    $("bar-cache-write").style.width = `${((cwCost / sumParts) * 100).toFixed(1)}%`;
    $("bar-output").style.width = `${((outCost / sumParts) * 100).toFixed(1)}%`;
  } else {
    $("bar-cache-read").style.width = "33.3%";
    $("bar-cache-write").style.width = "33.3%";
    $("bar-output").style.width = "33.4%";
  }

  $("val-cache-read").textContent = `${formatCny(crCost, 4)} · ${formatCompactTokens(todayGroup?.cacheRead || 0)}`;
  $("val-cache-write").textContent = `${formatCny(cwCost, 4)} · ${formatCompactTokens(todayGroup?.cacheWrite || 0)}`;
  $("val-output").textContent = `${formatCny(outCost, 4)} · ${formatCompactTokens(todayGroup?.output || 0)}`;

  // 7. Model Breakdown Table
  const modelGroups = Array.isArray(usageModel?.groups) ? usageModel.groups : [];
  const modelTbody = $("model-tbody");
  if (modelGroups.length === 0) {
    modelTbody.innerHTML = `<tr><td colspan="6" style="text-align:center;color:var(--fg-muted)">${S.noData}</td></tr>`;
  } else {
    modelTbody.replaceChildren(
      ...modelGroups.map((m) => {
        const tr = document.createElement("tr");
        const tdModel = document.createElement("td");
        const strong = document.createElement("strong");
        strong.textContent = m.key || "—";
        tdModel.append(strong);
        if (m.provider) {
          const span = document.createElement("span");
          span.style.color = "var(--fg-muted)";
          span.style.marginLeft = "6px";
          span.textContent = `(${m.provider})`;
          tdModel.append(span);
        }

        const tdReq = document.createElement("td");
        tdReq.className = "num";
        tdReq.textContent = formatInt(m.requests);

        const tdCr = document.createElement("td");
        tdCr.className = "num";
        tdCr.textContent = formatCompactTokens(m.cacheRead);

        const tdCw = document.createElement("td");
        tdCw.className = "num";
        tdCw.textContent = formatCompactTokens(m.cacheWrite);

        const tdOut = document.createElement("td");
        tdOut.className = "num";
        tdOut.textContent = formatCompactTokens(m.output);

        const tdCost = document.createElement("td");
        tdCost.className = "num";
        tdCost.style.fontWeight = "600";
        tdCost.textContent = formatCny(m.cost ?? 0, 4);

        tr.append(tdModel, tdReq, tdCr, tdCw, tdOut, tdCost);
        return tr;
      }),
    );
  }

  // 8. Daily 7d Table
  const dailyTbody = $("daily-tbody");
  if (dateGroups.length === 0) {
    dailyTbody.innerHTML = `<tr><td colspan="4" style="text-align:center;color:var(--fg-muted)">${S.noData}</td></tr>`;
  } else {
    dailyTbody.replaceChildren(
      ...dateGroups.map((g) => {
        const tr = document.createElement("tr");
        const tdDate = document.createElement("td");
        tdDate.textContent = g.key;
        const tdReq = document.createElement("td");
        tdReq.className = "num";
        tdReq.textContent = formatInt(g.requests);
        const tdTok = document.createElement("td");
        tdTok.className = "num";
        tdTok.textContent = formatCompactTokens(g.total);
        const tdCost = document.createElement("td");
        tdCost.className = "num";
        tdCost.style.fontWeight = "600";
        tdCost.textContent = formatCny(g.cost ?? 0, 4);
        tr.append(tdDate, tdReq, tdTok, tdCost);
        return tr;
      }),
    );
  }

  // 9. Check-in History Table
  const history = Array.isArray(state?.dailyCheckin?.history) ? state.dailyCheckin.history : [];
  const historyTbody = $("checkin-history-tbody");
  if (history.length === 0) {
    historyTbody.innerHTML = `<tr><td colspan="4" style="text-align:center;color:var(--fg-muted)">${S.noCheckinRecords}</td></tr>`;
  } else {
    historyTbody.replaceChildren(
      ...history.map((rec) => {
        const tr = document.createElement("tr");
        const tdDate = document.createElement("td");
        tdDate.textContent = rec.date;
        const tdGen = document.createElement("td");
        tdGen.className = "num";
        tdGen.textContent = `+¥${Number(rec.generalAmount || 0).toFixed(2)}`;
        const tdGoo = document.createElement("td");
        tdGoo.className = "num";
        tdGoo.style.color = "var(--google-fg)";
        tdGoo.style.fontWeight = "600";
        tdGoo.textContent = `+¥${Number(rec.googleCreditAmount || 0).toFixed(2)}`;
        const tdStatus = document.createElement("td");
        tdStatus.textContent = rec.alreadyClaimed ? "已领取" : "签到成功";
        tr.append(tdDate, tdGen, tdGoo, tdStatus);
        return tr;
      }),
    );
  }
}

async function syncAll(forceBalance = true) {
  if (isRefreshing) return;
  isRefreshing = true;
  $("refresh-btn").disabled = true;
  $("refresh-label").textContent = S.refreshing;

  try {
    const [localData, browserProbe] = await Promise.all([
      fetchLocalPenguinData(forceBalance),
      probeBuiltinBrowserPenguinGo(),
    ]);

    const localBridge = {
      balance: localData.balance
        ? {
            ok: Boolean(localData.balance.ok),
            amount: localData.balance.amount,
            currency: localData.balance.currency,
            fetchedAt: localData.balance.fetchedAt,
            message: localData.balance.message,
          }
        : undefined,
      usage: localData.usageByDate?.summary
        ? {
            todayCost: localData.usageByDate.summary.today?.cost ?? 0,
            todayRequests: localData.usageByDate.summary.today?.requests ?? 0,
            todayTokens: localData.usageByDate.summary.today?.total ?? 0,
            last7dCost: localData.usageByDate.summary.last7d?.cost ?? 0,
            totalCost: localData.usageByDate.summary.total?.cost ?? 0,
            totalRequests: localData.usageByDate.summary.total?.requests ?? 0,
          }
        : undefined,
    };

    const syncBody = {
      localBridge,
      ...(browserProbe?.loggedIn && browserProbe.snapshot
        ? { browserSnapshot: browserProbe.snapshot }
        : {}),
      ...(browserProbe?.sessionCookie ? { sessionCookie: browserProbe.sessionCookie } : {}),
    };

    const state = await apiFetch("../api/sync", "POST", syncBody);
    renderAll(state, localData);
  } catch (err) {
    showToast(err.message || "同步失败", "danger");
  } finally {
    isRefreshing = false;
    $("refresh-btn").disabled = false;
    $("refresh-label").textContent = S.refreshNow;
    scheduleNextRefresh();
  }
}

function scheduleNextRefresh() {
  clearTimeout(refreshTimer);
  const sec = Number($("refresh-interval").value || 0);
  if (sec <= 0) {
    $("live-text").textContent = S.pausedStatus;
    return;
  }
  $("live-text").textContent = S.liveStatus;
  // Accelerate polling to 3s while there are pending requests in flight
  const delayMs =
    (latestState?.upstream?.pendingRequestCount ?? 0) > 0
      ? Math.min(sec * 1000, 3000)
      : sec * 1000;
  refreshTimer = setTimeout(() => {
    if (!document.hidden) void syncAll(true);
    else scheduleNextRefresh();
  }, delayMs);
}

/**
 * Performs Daily Check-in:
 * 1. If a logged-in go.penguin.ooo tab exists in the built-in browser, executes POST /api/me/daily-checkin
 *    directly in that tab with its CSRF token and syncs the result + updated balances.
 * 2. Otherwise calls POST ../api/checkin on our Workbench backend (which uses saved sessionCookie).
 * 3. If no web session is connected yet, guides the user and opens the built-in browser login watcher.
 */
async function handleDailyCheckin() {
  if (isCheckingIn) return;
  if (latestState?.dailyCheckin?.claimedToday) {
    showToast(S.checkinAlreadyTitle, "success");
    return;
  }

  isCheckingIn = true;
  renderAll(latestState, null);

  try {
    // Step 1: Check built-in browser tab first
    const probe = await probeBuiltinBrowserPenguinGo();
    if (probe?.loggedIn && probe.tabId && probe.csrfToken) {
      const checkinScript = `
        (async () => {
          const res = await fetch("/api/me/daily-checkin", {
            method: "POST",
            credentials: "same-origin",
            headers: {
              "content-type": "application/json",
              "x-csrf-token": ${JSON.stringify(probe.csrfToken)},
            },
            body: "{}",
          });
          const data = await res.json().catch(() => null);
          return { ok: res.ok, status: res.status, data };
        })()
      `;
      const execRes = await apiFetch(
        `${apiBase}/builtin-browser/tabs/${encodeURIComponent(probe.tabId)}/exec`,
        "POST",
        { script: checkinScript, noMonitor: true, timeoutMs: 10000 },
      );
      const outcome = execRes?.result ?? execRes?.value ?? execRes;
      if (outcome?.ok && outcome.data) {
        const state = await apiFetch("../api/checkin", "POST", {
          browserCheckin: outcome.data,
        });
        await syncAll(true);
        const r = state.checkinResult;
        const rewardText = formatCheckinRewardToast(r);
        showToast(rewardText, "success");
        return;
      }
    }

    // Step 2: Try Workbench server-side sessionCookie check-in
    const state = await apiFetch("../api/checkin", "POST", {});
    await syncAll(true);
    const r = state.checkinResult;
    showToast(formatCheckinRewardToast(r), "success");
  } catch (err) {
    if (err.code === "web_session_required" || err.status === 401) {
      showToast(err.message, "attention");
      $("connection-panel").scrollIntoView({ behavior: "smooth", block: "nearest" });
    } else {
      showToast(err.message || "签到失败", "danger");
    }
  } finally {
    isCheckingIn = false;
    void syncAll(false);
  }
}

function formatCheckinRewardToast(r) {
  if (!r) return S.checkinSuccessTitle;
  if (r.alreadyClaimed) return S.checkinAlreadyTitle;
  const rewards = [];
  if (Number(r.generalAmount) > 0) {
    rewards.push(`¥${r.generalAmount} ${S.generalBalanceTitle}`);
  }
  if (Number(r.googleCreditAmount) > 0) {
    rewards.push(`¥${r.googleCreditAmount} ${S.googleBalanceTitle}`);
  }
  return rewards.length > 0
    ? `${S.checkinSuccessTitle} +${rewards.join(" + ")}`
    : S.checkinSuccessTitle;
}

/**
 * Opens https://go.penguin.ooo/ in PenguinHarness's built-in browser and polls until login completes.
 */
async function openBuiltinBrowserAndWatch(autoCheckin = false) {
  autoCheckinAfterBrowserLogin = autoCheckin;
  try {
    await ensureSdk();
    const { tabs } = await apiFetch(`${apiBase}/builtin-browser/tabs`).catch(() => ({ tabs: [] }));
    const existing = Array.isArray(tabs)
      ? tabs.find((t) => typeof t.url === "string" && /^https:\/\/go\.penguin\.ooo\b/i.test(t.url))
      : null;

    if (existing) {
      await apiFetch(
        `${apiBase}/builtin-browser/tabs/${encodeURIComponent(existing.id)}/activate`,
        "POST",
        {},
      );
    } else {
      await apiFetch(`${apiBase}/builtin-browser/tabs`, "POST", {
        url: "https://go.penguin.ooo/",
        activate: true,
      });
    }

    $("browser-watch-status").hidden = false;
    showToast(S.waitingBrowserLogin, "attention");

    clearInterval(browserWatchTimer);
    let attempts = 0;
    browserWatchTimer = setInterval(async () => {
      attempts++;
      if (attempts > 90) {
        clearInterval(browserWatchTimer);
        $("browser-watch-status").hidden = true;
        return;
      }
      const probe = await probeBuiltinBrowserPenguinGo();
      if (probe?.loggedIn) {
        clearInterval(browserWatchTimer);
        $("browser-watch-status").hidden = true;
        await syncAll(true);
        showToast(S.browserConnectedMsg, "success");
        if (autoCheckinAfterBrowserLogin) {
          autoCheckinAfterBrowserLogin = false;
          await handleDailyCheckin();
        }
      }
    }, 2500);
  } catch (err) {
    showToast(err.message || "打开内置浏览器失败", "danger");
  }
}

async function importCookiesFromLocalBrowser() {
  try {
    await ensureSdk();
    const { sources } = await apiFetch(`${apiBase}/builtin-browser/import/sources`);
    if (!Array.isArray(sources) || sources.length === 0) {
      showToast("未检测到可导入的本机浏览器配置", "attention");
      return;
    }
    let importedCount = 0;
    for (const src of sources) {
      if (!src.hasCookies) continue;
      const res = await apiFetch(`${apiBase}/builtin-browser/import`, "POST", {
        sourceId: src.id,
        cookies: true,
        domains: ["go.penguin.ooo", "penguin.ooo"],
      }).catch(() => null);
      if (res?.cookies?.imported > 0) {
        importedCount += res.cookies.imported;
      }
    }
    if (importedCount > 0) {
      await openBuiltinBrowserAndWatch(true);
    } else {
      showToast(
        "本机浏览器 Cookie 数据库正被占用或未找到 go.penguin.ooo 登录态，请使用「在内置浏览器打开 go.penguin.ooo」直接登录。",
        "attention",
      );
    }
  } catch (err) {
    showToast(err.message || "导入浏览器登录态失败", "danger");
  }
}

// Wire Event Listeners
$("refresh-btn").onclick = () => void syncAll(true);
$("refresh-interval").onchange = () => scheduleNextRefresh();
$("toggle-settings-btn").onclick = () => {
  $("connection-panel").scrollIntoView({ behavior: "smooth", block: "start" });
  $("cookie-input").focus();
};

$("header-checkin-btn").onclick = () => void handleDailyCheckin();
$("card-checkin-btn").onclick = () => void handleDailyCheckin();
$("hero-checkin-btn").onclick = () => void handleDailyCheckin();

$("google-sync-btn").onclick = () => {
  if (latestState?.auth?.webSessionConnected) {
    void handleDailyCheckin();
  } else {
    void openBuiltinBrowserAndWatch(false);
  }
};

$("open-builtin-browser-btn").onclick = () => void openBuiltinBrowserAndWatch(false);
$("builtin-login-checkin-btn").onclick = () => void openBuiltinBrowserAndWatch(true);
$("import-cookies-btn").onclick = () => void importCookiesFromLocalBrowser();

$("config-form").onsubmit = async (e) => {
  e.preventDefault();
  const sessionCookie = $("cookie-input").value.trim();
  const apiKey = $("apikey-input").value.trim();
  if (!sessionCookie && !apiKey) return;

  $("save-config-btn").disabled = true;
  try {
    const payload = {};
    if (sessionCookie) payload.sessionCookie = sessionCookie;
    if (apiKey) payload.apiKey = apiKey;
    await apiFetch("../api/config", "POST", payload);
    $("cookie-input").value = "";
    $("apikey-input").value = "";
    showToast(S.configSavedMsg, "success");
    await syncAll(true);
  } catch (err) {
    showToast(err.message, "danger");
  } finally {
    $("save-config-btn").disabled = false;
  }
};

$("clear-config-btn").onclick = async () => {
  try {
    await apiFetch("../api/config?target=all", "DELETE");
    showToast(S.configClearedMsg, "attention");
    await syncAll(true);
  } catch (err) {
    showToast(err.message, "danger");
  }
};

window.addEventListener("focus", () => void syncAll(false));
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) void syncAll(false);
});

// Initial bootstrap
async function init() {
  try {
    const initial = await apiFetch("../api/state");
    renderAll(initial, null);
  } catch {
    // Ignore initial cache read failure
  }
  await syncAll(true);
}

void init();
