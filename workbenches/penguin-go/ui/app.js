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
if ($("import-curl-input")) {
  $("import-curl-input").placeholder = S.importQuickPastePlaceholder;
}

const SDK_PATH = "../sdk/workbench.js";
let sdk = null;
let apiBase = "/api";
let projectId = "default_project";

let refreshTimer = null;
let browserWatchTimer = null;
let browserLayoutRaf = 0;
let isRefreshing = false;
let isCheckingIn = false;
let autoCheckinAfterBrowserLogin = false;
let latestState = null;

// Built-in browser modal state
let isBrowserModalOpen = false;
let activeBrowserTabId = null;
let activePageEl = null;
let activeWebviewEl = null;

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

function buildProbeScript(tabIdLiteral = '"direct"') {
  return `
    (async () => {
      try {
        if (!/^https:\\/\\/go\\.penguin\\.ooo\\b/i.test(location.href)) {
          return { loggedIn: false, url: location.href, tabId: ${tabIdLiteral} };
        }
        const [sRes, bRes, shRes] = await Promise.all([
          fetch("/api/session", { credentials: "same-origin", cache: "no-store" }),
          fetch("/api/me/balance", { credentials: "same-origin", cache: "no-store" }),
          fetch("/api/me/shell", { credentials: "same-origin", cache: "no-store" }),
        ]);
        const session = await sRes.json().catch(() => null);
        if (!session || !session.user || !session.user.id) {
          return { loggedIn: false, url: location.href, tabId: ${tabIdLiteral} };
        }
        const balance = await bRes.json().catch(() => ({}));
        const shell = await shRes.json().catch(() => ({}));
        return {
          loggedIn: true,
          url: location.href,
          tabId: ${tabIdLiteral},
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
}

/**
 * Checks if any tab in PenguinHarness's built-in browser (or the active modal webview)
 * is currently logged in on https://go.penguin.ooo.
 * Extracts live /api/session, /api/me/balance, /api/me/shell, and CDP cookies.
 */
async function probeBuiltinBrowserPenguinGo() {
  try {
    await ensureSdk();

    // 1. Try direct webview execution if mounted and on go.penguin.ooo
    if (activeWebviewEl && typeof activeWebviewEl.executeJavaScript === "function") {
      try {
        const currentUrl =
          typeof activeWebviewEl.getURL === "function"
            ? activeWebviewEl.getURL()
            : activeWebviewEl.getAttribute("src") || "";
        if (currentUrl && $("browser-modal-url") && document.activeElement !== $("browser-modal-url")) {
          $("browser-modal-url").value = currentUrl;
        }
        if (/^https:\/\/go\.penguin\.ooo\b/i.test(currentUrl)) {
          const directRes = await activeWebviewEl.executeJavaScript(
            buildProbeScript(JSON.stringify(activeBrowserTabId || "webview")),
          );
          if (directRes && directRes.loggedIn) {
            let sessionCookie = undefined;
            if (activeBrowserTabId) {
              sessionCookie = await extractTabCookiesViaCdp(activeBrowserTabId);
            }
            return {
              loggedIn: true,
              tabId: activeBrowserTabId || "webview",
              csrfToken: directRes.csrfToken,
              snapshot: directRes.snapshot,
              sessionCookie,
            };
          }
        }
      } catch {
        // Fall through to REST API probe
      }
    }

    // 2. Check tabs via PenguinHarness built-in browser API
    const { tabs } = await apiFetch(`${apiBase}/builtin-browser/tabs`).catch(() => ({ tabs: [] }));
    if (!Array.isArray(tabs) || tabs.length === 0) return null;

    if (activeBrowserTabId) {
      const tracked = tabs.find((t) => t.id === activeBrowserTabId);
      if (
        tracked?.url &&
        $("browser-modal-url") &&
        document.activeElement !== $("browser-modal-url")
      ) {
        $("browser-modal-url").value = tracked.url;
      }
    }

    const goTab =
      tabs.find(
        (t) =>
          t.id === activeBrowserTabId &&
          typeof t.url === "string" &&
          /^https:\/\/go\.penguin\.ooo\b/i.test(t.url),
      ) ||
      tabs.find(
        (t) => typeof t.url === "string" && /^https:\/\/go\.penguin\.ooo\b/i.test(t.url),
      );
    if (!goTab) return null;

    const execRes = await apiFetch(
      `${apiBase}/builtin-browser/tabs/${encodeURIComponent(goTab.id)}/exec`,
      "POST",
      {
        script: buildProbeScript(JSON.stringify(goTab.id)),
        noMonitor: true,
        timeoutMs: 8000,
      },
    );

    const result = execRes?.result ?? execRes?.value ?? execRes;
    if (!result || !result.loggedIn) {
      return { loggedIn: false, tabId: goTab.id };
    }

    const sessionCookie = await extractTabCookiesViaCdp(goTab.id);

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

async function extractTabCookiesViaCdp(tabId) {
  try {
    const cdpRes = await apiFetch(
      `${apiBase}/builtin-browser/tabs/${encodeURIComponent(tabId)}/cdp`,
      "POST",
      {
        method: "Network.getCookies",
        params: { urls: ["https://go.penguin.ooo/", "https://qying.site/"] },
      },
    );
    const cookies = cdpRes?.result?.cookies;
    if (Array.isArray(cookies) && cookies.length > 0) {
      const goCookies = cookies.filter((c) =>
        /penguin\.ooo$/i.test(String(c.domain || "").replace(/^\./, "")),
      );
      const chosen = goCookies.length > 0 ? goCookies : cookies;
      return chosen.map((c) => `${c.name}=${c.value}`).join("; ");
    }
  } catch {
    // Optional if browserSnapshot is already obtained
  }
  return undefined;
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

  // Auto Daily Check-in Bar
  const autoCheckin = state?.autoCheckin ?? { enabled: true };
  const autoEnabled = autoCheckin.enabled !== false;
  if ($("auto-checkin-badge")) {
    $("auto-checkin-badge").textContent = autoEnabled
      ? S.autoCheckinOnBadge
      : S.autoCheckinOffBadge;
    $("auto-checkin-badge").className = autoEnabled ? "badge badge-green" : "badge badge-muted";
  }
  if ($("auto-checkin-toggle-btn")) {
    $("auto-checkin-toggle-btn").setAttribute("aria-checked", String(autoEnabled));
    $("auto-checkin-toggle-btn").textContent = autoEnabled
      ? S.autoCheckinBtnTurnOff
      : S.autoCheckinBtnTurnOn;
  }
  if ($("auto-checkin-desc")) {
    if (!autoEnabled) {
      $("auto-checkin-desc").textContent = S.autoCheckinOffDesc;
    } else if (autoCheckin.lastMessage && autoCheckin.lastRunAt) {
      $("auto-checkin-desc").textContent = `${S.autoCheckinOnDesc} · ${autoCheckin.lastMessage} (${formatTime(autoCheckin.lastRunAt)})`;
    } else if (autoCheckin.lastMessage) {
      $("auto-checkin-desc").textContent = `${S.autoCheckinOnDesc} · ${autoCheckin.lastMessage}`;
    } else {
      $("auto-checkin-desc").textContent = S.autoCheckinOnDesc;
    }
  }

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
        tdStatus.textContent = rec.alreadyClaimed
          ? S.statusAlreadyClaimed
          : rec.auto
            ? S.statusAutoClaimed
            : S.statusManualClaimed;
        tr.append(tdDate, tdGen, tdGoo, tdStatus);
        return tr;
      }),
    );
  }
}

let lastBrowserAutoAttemptAt = 0;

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

    // If the server just performed an automatic daily check-in during this sync, notify the user
    if (state?.autoCheckinResult && !state.autoCheckinResult.alreadyClaimed) {
      showToast(formatCheckinRewardToast(state.autoCheckinResult, true), "success");
    } else if (
      state?.autoCheckin?.enabled !== false &&
      !state?.dailyCheckin?.claimedToday &&
      browserProbe?.loggedIn &&
      Date.now() - lastBrowserAutoAttemptAt > 180_000
    ) {
      // If a built-in browser tab is logged in and today is not yet claimed, run auto check-in
      lastBrowserAutoAttemptAt = Date.now();
      setTimeout(() => {
        void handleDailyCheckin({ isAuto: true });
      }, 200);
    }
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
 * 3. If no web session is connected yet (and not silent auto-run), opens the built-in browser login modal.
 */
async function handleDailyCheckin(options = {}) {
  const isAuto = Boolean(options?.isAuto);
  if (isCheckingIn) return;
  if (latestState?.dailyCheckin?.claimedToday) {
    if (!isAuto) showToast(S.checkinAlreadyTitle, "success");
    return;
  }

  isCheckingIn = true;
  renderAll(latestState, null);

  try {
    // Step 1: Check built-in browser tab first
    const probe = await probeBuiltinBrowserPenguinGo();
    if (probe?.loggedIn && probe.csrfToken) {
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
      let outcome = null;
      if (activeWebviewEl && typeof activeWebviewEl.executeJavaScript === "function") {
        outcome = await activeWebviewEl.executeJavaScript(checkinScript).catch(() => null);
      }
      if (!outcome && probe.tabId && probe.tabId !== "webview") {
        const execRes = await apiFetch(
          `${apiBase}/builtin-browser/tabs/${encodeURIComponent(probe.tabId)}/exec`,
          "POST",
          { script: checkinScript, noMonitor: true, timeoutMs: 10000 },
        );
        outcome = execRes?.result ?? execRes?.value ?? execRes;
      }
      if (outcome?.ok && outcome.data) {
        const state = await apiFetch("../api/checkin", "POST", {
          browserCheckin: outcome.data,
          auto: isAuto,
        });
        await syncAll(true);
        const r = state.checkinResult;
        showToast(formatCheckinRewardToast(r, isAuto), "success");
        return;
      }
    }

    // Step 2: Try Workbench server-side sessionCookie check-in
    const state = await apiFetch("../api/checkin", "POST", { auto: isAuto });
    await syncAll(true);
    const r = state.checkinResult;
    showToast(formatCheckinRewardToast(r, isAuto), "success");
  } catch (err) {
    if (isAuto) {
      // Do not pop up login modal unprompted during background auto-checkin
      return;
    }
    if (err.code === "web_session_required" || err.status === 401) {
      showToast(err.message, "attention");
      void openBuiltinBrowserAndWatch(true);
    } else {
      showToast(err.message || "签到失败", "danger");
    }
  } finally {
    isCheckingIn = false;
    void syncAll(false);
  }
}

function formatCheckinRewardToast(r, isAuto = false) {
  const title = isAuto || r?.auto ? S.autoCheckinSuccessTitle : S.checkinSuccessTitle;
  if (!r) return title;
  if (r.alreadyClaimed) return S.checkinAlreadyTitle;
  const rewards = [];
  if (Number(r.generalAmount) > 0) {
    rewards.push(`¥${r.generalAmount} ${S.generalBalanceTitle}`);
  }
  if (Number(r.googleCreditAmount) > 0) {
    rewards.push(`¥${r.googleCreditAmount} ${S.googleBalanceTitle}`);
  }
  return rewards.length > 0 ? `${title} +${rewards.join(" + ")}` : title;
}

/**
 * Resolves the host document where PenguinHarness's `<div data-testid="builtin-browser-layer">` lives,
 * and ensures a visible `<div data-testid="builtin-browser-page"><webview>` is attached and positioned
 * right over `#browser-modal-viewport`.
 */
function getHostDocument() {
  try {
    if (window.parent && window.parent !== window && window.parent.document) {
      return window.parent.document;
    }
  } catch {
    // Cross-origin fallback
  }
  return document;
}

function ensureHostBrowserPage(initialUrl) {
  const hostDoc = getHostDocument();
  let layer = hostDoc.querySelector('[data-testid="builtin-browser-layer"]');

  if (!layer) {
    layer = hostDoc.createElement("div");
    layer.id = "penguin-go-fallback-browser-layer";
    layer.setAttribute("data-testid", "builtin-browser-layer");
    layer.style.cssText =
      "position:fixed;inset:0;pointer-events:none;z-index:2147483640;";
    hostDoc.body.appendChild(layer);
  } else {
    layer.style.zIndex = "2147483640";
    layer.style.pointerEvents = "none";
  }

  const pages = Array.from(layer.querySelectorAll('[data-testid="builtin-browser-page"]'));
  let targetPage =
    pages.find((p) => {
      const wv = p.querySelector("webview");
      const src = wv?.getAttribute("src") || "";
      return /penguin\.ooo|qying\.site/i.test(src);
    }) || pages[pages.length - 1] || null;

  if (!targetPage) {
    targetPage = hostDoc.createElement("div");
    targetPage.setAttribute("data-testid", "builtin-browser-page");
    targetPage.setAttribute("data-penguin-go-fallback", "1");
    targetPage.style.cssText =
      "position:fixed;left:-20000px;top:0;width:1024px;height:680px;pointer-events:none;overflow:hidden;background:#ffffff;";
    const wv = hostDoc.createElement("webview");
    wv.setAttribute("partition", "persist:penguin-browser");
    wv.setAttribute("allowpopups", "true");
    wv.setAttribute("src", initialUrl);
    wv.style.cssText = "width:100%;height:100%;border:0;display:inline-flex;";
    targetPage.appendChild(wv);
    layer.appendChild(targetPage);
  }

  for (const p of pages) {
    if (p !== targetPage) {
      p.style.left = "-20000px";
      p.style.top = "0px";
      p.style.pointerEvents = "none";
      p.style.zIndex = "auto";
    }
  }

  activePageEl = targetPage;
  activeWebviewEl = targetPage.querySelector("webview");
  return { layer, page: targetPage, webview: activeWebviewEl };
}

function startBrowserViewportSyncLoop(initialUrl) {
  cancelAnimationFrame(browserLayoutRaf);

  const tick = () => {
    if (!isBrowserModalOpen) return;
    const viewport = $("browser-modal-viewport");
    if (viewport) {
      const { page, webview } = ensureHostBrowserPage(initialUrl);
      const vpRect = viewport.getBoundingClientRect();
      let offsetLeft = 0;
      let offsetTop = 0;
      try {
        if (window.frameElement) {
          const frameRect = window.frameElement.getBoundingClientRect();
          offsetLeft = frameRect.left;
          offsetTop = frameRect.top;
        }
      } catch {
        // Ignore
      }

      const left = Math.round(offsetLeft + vpRect.left);
      const top = Math.round(offsetTop + vpRect.top);
      const width = Math.max(300, Math.round(vpRect.width));
      const height = Math.max(220, Math.round(vpRect.height));

      if (page) {
        page.style.position = "fixed";
        page.style.left = `${left}px`;
        page.style.top = `${top}px`;
        page.style.width = `${width}px`;
        page.style.height = `${height}px`;
        page.style.zIndex = "2147483641";
        page.style.pointerEvents = "auto";
        page.style.background = "#ffffff";
        page.style.borderRadius = "0 0 12px 12px";
        page.style.overflow = "hidden";
        page.style.boxShadow = "none";
      }
      if (webview) {
        webview.style.width = `${width}px`;
        webview.style.height = `${height}px`;
        webview.style.border = "0";
      }
    }
    browserLayoutRaf = requestAnimationFrame(tick);
  };

  browserLayoutRaf = requestAnimationFrame(tick);
}

function parkHostBrowserPageOffscreen() {
  cancelAnimationFrame(browserLayoutRaf);
  browserLayoutRaf = 0;
  try {
    const hostDoc = getHostDocument();
    const pages = hostDoc.querySelectorAll('[data-testid="builtin-browser-page"]');
    for (const p of pages) {
      p.style.left = "-20000px";
      p.style.top = "0px";
      p.style.pointerEvents = "none";
      p.style.zIndex = "auto";
    }
  } catch {
    // Ignore
  }
  if (activeBrowserTabId) {
    void apiFetch(`${apiBase}/builtin-browser/tabs/on-screen`, "POST", {
      tabId: null,
    }).catch(() => {});
  }
}

export function closeBuiltinBrowserModal() {
  isBrowserModalOpen = false;
  $("browser-modal").hidden = true;
  $("browser-watch-status").hidden = true;
  clearInterval(browserWatchTimer);
  parkHostBrowserPageOffscreen();
}

async function navigateBuiltinBrowser(targetUrl) {
  const url = String(targetUrl || "").trim();
  if (!url) return;
  $("browser-modal-url").value = url;

  if (activeWebviewEl) {
    try {
      if (typeof activeWebviewEl.loadURL === "function") {
        await activeWebviewEl.loadURL(url);
        return;
      }
      activeWebviewEl.setAttribute("src", url);
    } catch {
      // Fall through to REST navigate
    }
  }
  if (activeBrowserTabId) {
    await apiFetch(
      `${apiBase}/builtin-browser/tabs/${encodeURIComponent(activeBrowserTabId)}/navigate`,
      "POST",
      { url },
    ).catch(() => {});
  }
}

/**
 * Opens the in-panel Built-in Browser Modal (`#browser-modal`), mounts and positions
 * the Electron `<webview>` directly inside `#browser-modal-viewport`, and polls until
 * Penguin Go login completes.
 */
async function openBuiltinBrowserAndWatch(
  autoCheckin = false,
  initialUrl = "https://go.penguin.ooo/api/auth/oauth/login",
) {
  autoCheckinAfterBrowserLogin = autoCheckin;
  $("import-modal").hidden = true;
  $("browser-modal").hidden = false;
  isBrowserModalOpen = true;

  $("browser-modal-badge").textContent = S.browserModalWaiting;
  $("browser-modal-badge").className = "badge badge-amber";
  $("browser-modal-url").value = initialUrl;
  $("browser-watch-status").hidden = false;

  try {
    await ensureSdk();
    const { tabs } = await apiFetch(`${apiBase}/builtin-browser/tabs`).catch(() => ({
      tabs: [],
    }));
    const existing = Array.isArray(tabs)
      ? tabs.find(
          (t) =>
            typeof t.url === "string" &&
            /^https:\/\/(go\.penguin\.ooo|qying\.site)\b/i.test(t.url),
        )
      : null;

    if (existing) {
      activeBrowserTabId = existing.id;
      await apiFetch(
        `${apiBase}/builtin-browser/tabs/${encodeURIComponent(existing.id)}/activate`,
        "POST",
        {},
      ).catch(() => {});
      if (existing.url && existing.url !== "about:blank") {
        $("browser-modal-url").value = existing.url;
      } else {
        await navigateBuiltinBrowser(initialUrl);
      }
    } else {
      const created = await apiFetch(`${apiBase}/builtin-browser/tabs`, "POST", {
        url: initialUrl,
        activate: true,
        projectId,
      }).catch(() => null);
      if (created?.tab?.id) {
        activeBrowserTabId = created.tab.id;
      }
    }

    if (activeBrowserTabId) {
      void apiFetch(`${apiBase}/builtin-browser/tabs/on-screen`, "POST", {
        tabId: activeBrowserTabId,
      }).catch(() => {});
    }

    startBrowserViewportSyncLoop(initialUrl);

    clearInterval(browserWatchTimer);
    let attempts = 0;
    browserWatchTimer = setInterval(async () => {
      if (!isBrowserModalOpen) {
        clearInterval(browserWatchTimer);
        return;
      }
      attempts++;
      if (attempts > 180) {
        clearInterval(browserWatchTimer);
        return;
      }
      const probe = await probeBuiltinBrowserPenguinGo();
      if (probe?.loggedIn) {
        clearInterval(browserWatchTimer);
        $("browser-modal-badge").textContent = S.browserModalConnected;
        $("browser-modal-badge").className = "badge badge-green";
        await syncAll(true);
        closeBuiltinBrowserModal();
        showToast(S.browserConnectedMsg, "success");
        if (autoCheckinAfterBrowserLogin) {
          autoCheckinAfterBrowserLogin = false;
          await handleDailyCheckin();
        }
      }
    }, 1800);
  } catch (err) {
    showToast(err.message || "打开内置浏览器失败", "danger");
  }
}

/**
 * Opens `#import-modal`, scans all local browsers + extensions, attempts importing
 * cookies for `go.penguin.ooo`, `penguin.ooo`, and `qying.site`, and displays clear
 * per-browser diagnostics plus 1-click fallback actions.
 */
async function openLocalBrowserImportModal() {
  closeBuiltinBrowserModal();
  $("import-modal").hidden = false;
  await runLocalBrowserImportScan();
}

async function runLocalBrowserImportScan() {
  const listEl = $("import-sources-list");
  $("import-retry-btn").disabled = true;
  listEl.innerHTML = `<div class="import-source-item"><div class="import-source-detail">${S.importModalIntro}</div></div>`;

  try {
    await ensureSdk();
    const { sources } = await apiFetch(`${apiBase}/builtin-browser/import/sources`).catch(
      () => ({ sources: [] }),
    );

    if (!Array.isArray(sources) || sources.length === 0) {
      listEl.innerHTML = `<div class="import-source-item"><div class="import-source-head"><span>未检测到本机浏览器配置</span><span class="badge badge-muted">0</span></div><div class="import-source-detail">请点击下方「改用内置浏览器窗口直接登录（推荐）」或在下方粘贴 Cookie / cURL。</div></div>`;
      return;
    }

    let totalImported = 0;
    const itemNodes = [];

    for (const src of sources) {
      const card = document.createElement("div");
      card.className = "import-source-item";

      const head = document.createElement("div");
      head.className = "import-source-head";
      const titleSpan = document.createElement("span");
      titleSpan.textContent = `${src.browserName || src.browser} — ${src.profileLabel || src.profile || src.id}`;
      const statusBadge = document.createElement("span");

      const detail = document.createElement("div");
      detail.className = "import-source-detail";

      if (!src.hasCookies) {
        statusBadge.className = "badge badge-muted";
        statusBadge.textContent = "无 Cookie 数据库";
        detail.textContent = "该浏览器配置下未找到 Cookie 存储文件。";
      } else {
        const targetDomains = ["go.penguin.ooo", "penguin.ooo", "qying.site"];
        const [resProj, resGlobal] = await Promise.all([
          apiFetch(`${apiBase}/builtin-browser/import`, "POST", {
            sourceId: src.id,
            cookies: true,
            domains: targetDomains,
            projectId,
          }).catch(() => null),
          apiFetch(`${apiBase}/builtin-browser/import`, "POST", {
            sourceId: src.id,
            cookies: true,
            domains: targetDomains,
          }).catch(() => null),
        ]);

        const res = resProj || resGlobal;
        const imported = Math.max(
          Number(resProj?.cookies?.imported || 0),
          Number(resGlobal?.cookies?.imported || 0),
        );
        const notes = Array.isArray(res?.notes) ? res.notes : [];
        const skips = Array.isArray(res?.cookies?.skips) ? res.cookies.skips : [];
        const isBusy = notes.some((n) => n.code === "store_busy");
        const hasAppBound = skips.some((s) => s.reason === "app_bound");

        if (imported > 0) {
          totalImported += imported;
          statusBadge.className = "badge badge-green";
          statusBadge.textContent = `已导入 ${imported} 条登录 Cookie`;
          detail.textContent =
            "已成功将 Cookie 导入 PenguinHarness 内置浏览器分区，正在验证会话状态…";
        } else if (isBusy) {
          statusBadge.className = "badge badge-amber";
          statusBadge.textContent = "浏览器运行中，Cookie 库被锁定";
          detail.textContent = `检测到 ${src.browserName || "该浏览器"} 正在后台或前台运行，Windows 独占锁定了其 Network/Cookies 文件（EBUSY）。你可以：① 点击下方「改用内置浏览器窗口直接登录（推荐）」；② 完全关闭 ${src.browserName || "该浏览器"} 后点击「重新扫描并尝试导入」；③ 免关闭浏览器，直接在下方粘贴「复制为 cURL」命令。`;
        } else if (hasAppBound) {
          statusBadge.className = "badge badge-amber";
          statusBadge.textContent = "Windows App-Bound (v20) 加密保护";
          detail.textContent = `${src.browserName || "该浏览器"} 使用了 Windows App-Bound Encryption (v20) 保护会话 Cookie，外部程序无法直接解密。请点击下方「改用内置浏览器窗口直接登录（推荐）」或在下方直接粘贴「复制为 cURL」命令。`;
        } else {
          statusBadge.className = "badge badge-muted";
          statusBadge.textContent = "未找到登录态 Cookie";
          detail.textContent =
            "该浏览器配置中未找到 go.penguin.ooo 或 qying.site 的有效登录 Cookie。";
        }
      }

      head.append(titleSpan, statusBadge);
      card.append(head, detail);
      itemNodes.push(card);
    }

    listEl.replaceChildren(...itemNodes);

    if (totalImported > 0) {
      // Ensure a go.penguin.ooo tab exists in the project partition and check if session is active
      await apiFetch(`${apiBase}/builtin-browser/tabs`, "POST", {
        url: "https://go.penguin.ooo/api/auth/oauth/login",
        activate: true,
        projectId,
      }).catch(() => null);

      const probe = await probeBuiltinBrowserPenguinGo();
      if (probe?.loggedIn) {
        $("import-modal").hidden = true;
        await syncAll(true);
        showToast(S.browserConnectedMsg, "success");
      } else {
        // OAuth cookie (qying.site) was imported; open the built-in browser modal to complete the OAuth redirect
        $("import-modal").hidden = true;
        await openBuiltinBrowserAndWatch(
          true,
          "https://go.penguin.ooo/api/auth/oauth/login",
        );
      }
    }
  } catch (err) {
    showToast(err.message || "扫描本机浏览器失败", "danger");
  } finally {
    $("import-retry-btn").disabled = false;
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

if ($("auto-checkin-toggle-btn")) {
  $("auto-checkin-toggle-btn").onclick = async () => {
    const currentEnabled = latestState?.autoCheckin?.enabled !== false;
    const nextEnabled = !currentEnabled;
    $("auto-checkin-toggle-btn").disabled = true;
    try {
      const state = await apiFetch("../api/config", "POST", {
        autoCheckinEnabled: nextEnabled,
      });
      renderAll(state, null);
      if (state?.autoCheckinResult && !state.autoCheckinResult.alreadyClaimed) {
        showToast(formatCheckinRewardToast(state.autoCheckinResult, true), "success");
      } else {
        showToast(
          nextEnabled ? S.autoCheckinEnabledToast : S.autoCheckinDisabledToast,
          nextEnabled ? "success" : "attention",
        );
      }
      if (nextEnabled && !state?.dailyCheckin?.claimedToday) {
        void syncAll(true);
      }
    } catch (err) {
      showToast(err.message || "更新自动签到设置失败", "danger");
    } finally {
      $("auto-checkin-toggle-btn").disabled = false;
    }
  };
}

$("google-sync-btn").onclick = () => {
  if (latestState?.auth?.webSessionConnected) {
    void handleDailyCheckin();
  } else {
    void openBuiltinBrowserAndWatch(false);
  }
};

$("open-builtin-browser-btn").onclick = () => void openBuiltinBrowserAndWatch(false);
$("builtin-login-checkin-btn").onclick = () => void openBuiltinBrowserAndWatch(true);
$("import-cookies-btn").onclick = () => void openLocalBrowserImportModal();

// Built-in Browser Modal Toolbar Controls
$("browser-modal-close-btn").onclick = () => closeBuiltinBrowserModal();
$("browser-modal").onclick = (e) => {
  if (e.target === $("browser-modal")) closeBuiltinBrowserModal();
};

$("browser-sync-now-btn").onclick = async () => {
  $("browser-sync-now-btn").disabled = true;
  try {
    const probe = await probeBuiltinBrowserPenguinGo();
    if (probe?.loggedIn) {
      await syncAll(true);
      closeBuiltinBrowserModal();
      showToast(S.browserConnectedMsg, "success");
      if (autoCheckinAfterBrowserLogin) {
        autoCheckinAfterBrowserLogin = false;
        await handleDailyCheckin();
      }
    } else {
      await navigateBuiltinBrowser("https://go.penguin.ooo/");
      showToast("尚未检测到登录态，请先在下方的网页中完成登录", "attention");
    }
  } finally {
    $("browser-sync-now-btn").disabled = false;
  }
};

$("browser-back-btn").onclick = () => {
  try {
    if (activeWebviewEl && typeof activeWebviewEl.goBack === "function") {
      activeWebviewEl.goBack();
      return;
    }
  } catch {}
  if (activeBrowserTabId) {
    void apiFetch(
      `${apiBase}/builtin-browser/tabs/${encodeURIComponent(activeBrowserTabId)}/back`,
      "POST",
      {},
    ).catch(() => {});
  }
};

$("browser-forward-btn").onclick = () => {
  try {
    if (activeWebviewEl && typeof activeWebviewEl.goForward === "function") {
      activeWebviewEl.goForward();
      return;
    }
  } catch {}
  if (activeBrowserTabId) {
    void apiFetch(
      `${apiBase}/builtin-browser/tabs/${encodeURIComponent(activeBrowserTabId)}/forward`,
      "POST",
      {},
    ).catch(() => {});
  }
};

$("browser-reload-btn").onclick = () => {
  try {
    if (activeWebviewEl && typeof activeWebviewEl.reload === "function") {
      activeWebviewEl.reload();
      return;
    }
  } catch {}
  if (activeBrowserTabId) {
    void apiFetch(
      `${apiBase}/builtin-browser/tabs/${encodeURIComponent(activeBrowserTabId)}/reload`,
      "POST",
      {},
    ).catch(() => {});
  }
};

$("browser-home-btn").onclick = () => {
  void navigateBuiltinBrowser("https://go.penguin.ooo/");
};

$("browser-login-page-btn").onclick = () => {
  void navigateBuiltinBrowser("https://go.penguin.ooo/api/auth/oauth/login");
};

$("browser-url-form").onsubmit = (e) => {
  e.preventDefault();
  let raw = $("browser-modal-url").value.trim();
  if (!raw) return;
  if (!/^https?:\/\//i.test(raw)) raw = "https://" + raw;
  void navigateBuiltinBrowser(raw);
};

// Local Browser Import Modal Controls
$("import-modal-close-btn").onclick = () => {
  $("import-modal").hidden = true;
};
$("import-modal").onclick = (e) => {
  if (e.target === $("import-modal")) $("import-modal").hidden = true;
};
$("import-retry-btn").onclick = () => void runLocalBrowserImportScan();
$("import-switch-builtin-btn").onclick = () => {
  $("import-modal").hidden = true;
  void openBuiltinBrowserAndWatch(true);
};

$("import-curl-form").onsubmit = async (e) => {
  e.preventDefault();
  const rawInput = $("import-curl-input").value.trim();
  if (!rawInput) return;

  $("import-curl-submit-btn").disabled = true;
  try {
    await apiFetch("../api/config", "POST", { sessionCookie: rawInput });
    $("import-curl-input").value = "";
    $("import-modal").hidden = true;
    showToast(S.configSavedMsg, "success");
    await syncAll(true);
  } catch (err) {
    showToast(err.message, "danger");
  } finally {
    $("import-curl-submit-btn").disabled = false;
  }
};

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

window.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    if (isBrowserModalOpen) closeBuiltinBrowserModal();
    if (!$("import-modal").hidden) $("import-modal").hidden = true;
  }
});

window.addEventListener("pagehide", () => parkHostBrowserPageOffscreen());
window.addEventListener("beforeunload", () => parkHostBrowserPageOffscreen());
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
