import type { WorkbenchPackage } from "@prismshadow/penguin-server/plugin";

const DEFAULT_ORIGIN = "https://go.penguin.ooo";
const REQUEST_TIMEOUT_MS = 12_000;
const PICOYUAN = 1_000_000_000_000n;

export type CheckinRecord = {
  id: string;
  date: string;
  claimedAt: string;
  generalAmount: number;
  googleCreditAmount: number;
  alreadyClaimed: boolean;
  source: "web-session" | "browser-tab";
  auto?: boolean;
};

export type UpstreamSnapshot = {
  userId?: number;
  username?: string;
  role?: string;
  avatarUrl?: string | null;
  accountUnits?: string;
  googleCreditUnits?: string;
  todayCostUnits?: string;
  settledCostUnits?: string;
  generalBalanceCny?: string;
  googleCreditCny?: string;
  todayConsumedCny?: string;
  totalConsumedCny?: string;
  pendingRequestCount?: number;
  currency?: {
    displayCurrency: "CNY" | "USD";
    cnyPerUsd: number;
  };
  dailyCheckin?: {
    date: string;
    claimedToday: boolean;
    config?: {
      generalAmount: number;
      googleCreditAmount: number;
    };
  };
  updatedAt: string;
  source: "web-session" | "api-key" | "browser-tab";
};

export type LocalBridgeData = {
  balance?: {
    ok: boolean;
    amount?: string;
    currency?: string;
    fetchedAt?: string;
    message?: string;
  };
  usage?: {
    todayCost?: number;
    todayRequests?: number;
    todayTokens?: number;
    last7dCost?: number;
    totalCost?: number;
    totalRequests?: number;
  };
  updatedAt: string;
};

type StoredState = {
  origin?: string;
  sessionCookie?: string;
  apiKey?: string;
  autoRefreshSeconds?: number;
  autoCheckinEnabled?: boolean;
  autoCheckinLastAttemptDate?: string;
  autoCheckinLastRunAt?: string;
  autoCheckinLastStatus?: "success" | "already_claimed" | "waiting_session" | "error";
  autoCheckinLastMessage?: string;
  upstream?: UpstreamSnapshot | null;
  localBridge?: LocalBridgeData | null;
  checkinHistory?: CheckinRecord[];
};

function isRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === "object" && val !== null && !Array.isArray(val);
}

/** Beijing date YYYY-MM-DD (UTC+8, resets at 00:00 Beijing time). */
function beijingDate(nowMs = Date.now()): string {
  return new Date(nowMs + 480 * 60 * 1000).toISOString().slice(0, 10);
}

/** Convert 1e12 picoyuan integer string to CNY decimal string. */
function unitsToCnyString(unitsRaw: unknown): string | undefined {
  if (typeof unitsRaw === "number" && Number.isFinite(unitsRaw)) {
    return (unitsRaw / 1e12).toFixed(4);
  }
  if (typeof unitsRaw !== "string") return undefined;
  const trimmed = unitsRaw.trim();
  if (!/^-?\d+$/.test(trimmed)) return undefined;
  const units = BigInt(trimmed);
  const abs = units < 0n ? -units : units;
  const whole = abs / PICOYUAN;
  const fracRaw = String(abs % PICOYUAN).padStart(12, "0").replace(/0+$/, "");
  const frac = fracRaw.length < 4 ? fracRaw.padEnd(4, "0") : fracRaw.slice(0, 6);
  return `${units < 0n ? "-" : ""}${whole}.${frac}`;
}

function maskSecret(secret: string | undefined): string | null {
  if (!secret) return null;
  const s = secret.trim();
  if (!s) return null;
  if (s.length <= 10) return `${s.slice(0, 2)}***${s.slice(-2)}`;
  return `${s.slice(0, 5)}…${s.slice(-4)}`;
}

function normalizeCookieHeader(raw: string): string {
  let text = raw.trim();
  if (!text) return "";

  // Unescape Windows cmd.exe caret escapes from "Copy as cURL (cmd)"
  if (text.includes('^"') || text.includes("^&") || text.includes("^^") || text.includes("^%")) {
    text = text.replace(/\^(.)/g, "$1");
  }

  // 1. PowerShell Invoke-WebRequest: New-Object System.Net.Cookie("name", "value", ...)
  const psCookies: string[] = [];
  const psRe = /System\.Net\.Cookie\(\s*["']([^"']+)["']\s*,\s*["']([^"']*)["']/gi;
  let psMatch: RegExpExecArray | null;
  while ((psMatch = psRe.exec(text)) !== null) {
    psCookies.push(`${psMatch[1]}=${psMatch[2]}`);
  }
  if (psCookies.length > 0) {
    return psCookies.join("; ");
  }

  // 2. cURL -b / --cookie or -H "Cookie: ..."
  const curlB = /(?:^|\s)(?:-b|--cookie)\s+(['"])([\s\S]*?)\1/m.exec(text);
  if (curlB && curlB[2].includes("=")) {
    return curlB[2].trim();
  }
  const curlH = /(?:^|\s)(?:-H|--header)\s+(['"])cookie:\s*([\s\S]*?)\1/im.exec(text);
  if (curlH && curlH[2].trim()) {
    return curlH[2].trim();
  }

  // 3. JSON / fetch headers: "cookie": "..."
  const jsonCookie = /["']cookie["']\s*:\s*(['"])([\s\S]*?)\1/i.exec(text);
  if (jsonCookie && jsonCookie[2].trim()) {
    return jsonCookie[2].trim();
  }

  // 4. Multi-line HTTP request headers containing a "Cookie: ..." line
  const headerLine = /^cookie:\s*(.+)$/im.exec(text);
  if (headerLine && headerLine[1].trim()) {
    return headerLine[1].trim();
  }

  // 5. Standard Cookie header or bare token value
  const stripped = text.replace(/^cookie:\s*/i, "").trim();
  if (!stripped.includes("=")) {
    return `relay_session=${stripped}; session=${stripped}`;
  }
  return stripped;
}

async function fetchJsonWithCookie(
  origin: string,
  path: string,
  cookie: string,
  init: RequestInit = {},
): Promise<{ status: number; ok: boolean; data: unknown }> {
  const headers = new Headers(init.headers);
  headers.set("accept", "application/json");
  headers.set("cookie", cookie);
  headers.set("user-agent", "PenguinHarness-PenguinGoPlugin/1.0");
  const res = await fetch(`${origin}${path}`, {
    ...init,
    headers,
    redirect: "manual",
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  let data: unknown = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  return { status: res.status, ok: res.ok, data };
}

async function fetchWebSessionData(
  origin: string,
  cookie: string,
): Promise<{
  ok: boolean;
  snapshot?: UpstreamSnapshot;
  csrfToken?: string;
  error?: string;
  status?: number;
}> {
  try {
    const [sessionRes, balanceRes, shellRes] = await Promise.all([
      fetchJsonWithCookie(origin, "/api/session", cookie),
      fetchJsonWithCookie(origin, "/api/me/balance", cookie),
      fetchJsonWithCookie(origin, "/api/me/shell", cookie),
    ]);

    const sessionData = isRecord(sessionRes.data) ? sessionRes.data : {};
    const user = isRecord(sessionData.user) ? sessionData.user : null;
    if (!user || typeof user.id !== "number") {
      return {
        ok: false,
        status: 401,
        error: "Penguin Go 网页会话未登录或 Cookie 已过期。",
      };
    }

    const balanceData = isRecord(balanceRes.data) ? balanceRes.data : {};
    const shellData = isRecord(shellRes.data) ? shellRes.data : {};

    const accountUnits =
      typeof balanceData.accountUnits === "string"
        ? balanceData.accountUnits
        : typeof user.balance === "number"
          ? String(Math.round(user.balance * 1e12))
          : undefined;
    const googleCreditUnits =
      typeof balanceData.googleCreditUnits === "string"
        ? balanceData.googleCreditUnits
        : "0";
    const todayCostUnits =
      typeof balanceData.todayCostUnits === "string"
        ? balanceData.todayCostUnits
        : undefined;
    const settledCostUnits =
      typeof balanceData.settledCostUnits === "string"
        ? balanceData.settledCostUnits
        : undefined;

    const rawCheckin = isRecord(shellData.dailyCheckin) ? shellData.dailyCheckin : null;
    const rawConfig = rawCheckin && isRecord(rawCheckin.config) ? rawCheckin.config : null;
    const today = beijingDate();

    const dailyCheckin = rawCheckin
      ? {
          date: typeof rawCheckin.date === "string" ? rawCheckin.date : today,
          claimedToday: Boolean(rawCheckin.claimedToday) && rawCheckin.date === today,
          config: rawConfig
            ? {
                generalAmount: Number(rawConfig.generalAmount ?? 0),
                googleCreditAmount: Number(rawConfig.googleCreditAmount ?? 0),
              }
            : undefined,
        }
      : undefined;

    const currencyObj = isRecord(shellData.currency)
      ? shellData.currency
      : isRecord(sessionData.currency)
        ? sessionData.currency
        : null;

    const snapshot: UpstreamSnapshot = {
      userId: user.id,
      username: typeof user.username === "string" ? user.username : undefined,
      role: typeof user.role === "string" ? user.role : undefined,
      avatarUrl: typeof user.avatarUrl === "string" ? user.avatarUrl : null,
      accountUnits,
      googleCreditUnits,
      todayCostUnits,
      settledCostUnits,
      generalBalanceCny: unitsToCnyString(accountUnits),
      googleCreditCny: unitsToCnyString(googleCreditUnits) ?? "0.0000",
      todayConsumedCny: unitsToCnyString(todayCostUnits),
      totalConsumedCny: unitsToCnyString(settledCostUnits),
      pendingRequestCount:
        typeof balanceData.pendingRequestCount === "number"
          ? balanceData.pendingRequestCount
          : 0,
      currency:
        currencyObj &&
        (currencyObj.displayCurrency === "CNY" || currencyObj.displayCurrency === "USD")
          ? {
              displayCurrency: currencyObj.displayCurrency,
              cnyPerUsd: Number(currencyObj.cnyPerUsd ?? 7) || 7,
            }
          : { displayCurrency: "CNY", cnyPerUsd: 7 },
      dailyCheckin,
      updatedAt: new Date().toISOString(),
      source: "web-session",
    };

    return {
      ok: true,
      snapshot,
      csrfToken: typeof sessionData.csrfToken === "string" ? sessionData.csrfToken : undefined,
    };
  } catch (err) {
    return {
      ok: false,
      status: 502,
      error: err instanceof Error ? err.message : "连接 Penguin Go 失败",
    };
  }
}

async function fetchByKeyData(
  origin: string,
  apiKey: string,
): Promise<{
  ok: boolean;
  snapshot?: UpstreamSnapshot;
  error?: string;
  status?: number;
}> {
  try {
    const res = await fetch(`${origin}/api/me/by-key`, {
      method: "GET",
      headers: {
        authorization: `Bearer ${apiKey.trim()}`,
        accept: "application/json",
        "user-agent": "PenguinHarness-PenguinGoPlugin/1.0",
      },
      redirect: "manual",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        error: `Penguin Go API Key 查询返回 HTTP ${res.status}`,
      };
    }
    const body = await res.json();
    if (!isRecord(body)) {
      return { ok: false, status: 502, error: "Penguin Go 返回数据格式无效" };
    }
    const wallet = isRecord(body.balance) ? body.balance : null;
    const accountUnits =
      wallet && typeof wallet.units === "string"
        ? wallet.units
        : typeof body.accountUnits === "string"
          ? body.accountUnits
          : undefined;
    const googleWallet = isRecord(body.googleCredit) ? body.googleCredit : null;
    const googleCreditUnits =
      googleWallet && typeof googleWallet.units === "string"
        ? googleWallet.units
        : typeof body.googleCreditUnits === "string"
          ? body.googleCreditUnits
          : undefined;
    const todayCostUnits =
      typeof body.todayCostUnits === "string" ? body.todayCostUnits : undefined;
    const settledCostUnits =
      typeof body.settledCostUnits === "string" ? body.settledCostUnits : undefined;

    if (!accountUnits) {
      return { ok: false, status: 502, error: "Penguin Go 响应未包含有效余额字段" };
    }

    const snapshot: UpstreamSnapshot = {
      accountUnits,
      googleCreditUnits,
      todayCostUnits,
      settledCostUnits,
      generalBalanceCny: unitsToCnyString(accountUnits),
      googleCreditCny:
        googleCreditUnits !== undefined ? unitsToCnyString(googleCreditUnits) : undefined,
      todayConsumedCny:
        todayCostUnits !== undefined ? unitsToCnyString(todayCostUnits) : undefined,
      totalConsumedCny:
        settledCostUnits !== undefined ? unitsToCnyString(settledCostUnits) : undefined,
      updatedAt: new Date().toISOString(),
      source: "api-key",
    };
    return { ok: true, snapshot };
  } catch (err) {
    return {
      ok: false,
      status: 502,
      error: err instanceof Error ? err.message : "请求 Penguin Go 余额接口失败",
    };
  }
}

export default {
  modules: {
    Workbench: {
      create({ use }) {
        const host = use.host;

        const readState = (): StoredState => {
          const raw = host.getState();
          return isRecord(raw) ? (raw as StoredState) : {};
        };

        let pending: Promise<unknown> = Promise.resolve();
        function serialize<T>(fn: () => Promise<T>): Promise<T> {
          const next = pending.then(fn, fn);
          pending = next.catch(() => undefined);
          return next;
        }

        function isClaimedToday(state: StoredState, today = beijingDate()): boolean {
          const history = Array.isArray(state.checkinHistory) ? state.checkinHistory : [];
          const todayRecord = history.find((r) => r.date === today) ?? null;
          const upstream = state.upstream ?? null;
          return (
            Boolean(
              upstream?.dailyCheckin?.date === today && upstream?.dailyCheckin?.claimedToday,
            ) || Boolean(todayRecord)
          );
        }

        async function tryServerAutoCheckin(
          state: StoredState,
          forceRetry = false,
        ): Promise<{
          ok: boolean;
          date: string;
          alreadyClaimed: boolean;
          generalAmount: number;
          googleCreditAmount: number;
          source: "web-session";
          auto: true;
        } | null> {
          if (state.autoCheckinEnabled === false) return null;
          const today = beijingDate();

          if (isClaimedToday(state, today)) {
            if (state.autoCheckinLastAttemptDate !== today) {
              state.autoCheckinLastAttemptDate = today;
              state.autoCheckinLastRunAt = new Date().toISOString();
              state.autoCheckinLastStatus = "already_claimed";
              state.autoCheckinLastMessage = "今日已完成签到";
            }
            return null;
          }

          if (!state.sessionCookie?.trim()) {
            state.autoCheckinLastStatus = "waiting_session";
            state.autoCheckinLastMessage = "等待连接网页登录态后自动签到";
            return null;
          }

          // Throttle repeated attempts on the same day if a recent attempt failed within 5 minutes
          if (
            !forceRetry &&
            state.autoCheckinLastAttemptDate === today &&
            state.autoCheckinLastRunAt
          ) {
            const elapsedMs = Date.now() - Date.parse(state.autoCheckinLastRunAt);
            if (Number.isFinite(elapsedMs) && elapsedMs < 5 * 60 * 1000) {
              return null;
            }
          }

          const origin = (state.origin || DEFAULT_ORIGIN).replace(/\/+$/, "");
          state.autoCheckinLastAttemptDate = today;
          state.autoCheckinLastRunAt = new Date().toISOString();

          const sessionInfo = await fetchWebSessionData(origin, state.sessionCookie);
          if (!sessionInfo.ok || !sessionInfo.csrfToken || !sessionInfo.snapshot) {
            state.autoCheckinLastStatus = "error";
            state.autoCheckinLastMessage =
              sessionInfo.error || "网页登录态已失效，请重新登录";
            return null;
          }

          if (
            sessionInfo.snapshot.dailyCheckin?.date === today &&
            sessionInfo.snapshot.dailyCheckin?.claimedToday
          ) {
            state.upstream = sessionInfo.snapshot;
            state.autoCheckinLastStatus = "already_claimed";
            state.autoCheckinLastMessage = "今日已完成签到";
            return null;
          }

          const checkinRes = await fetchJsonWithCookie(
            origin,
            "/api/me/daily-checkin",
            state.sessionCookie,
            {
              method: "POST",
              headers: {
                "content-type": "application/json",
                "x-csrf-token": sessionInfo.csrfToken,
              },
              body: JSON.stringify({}),
            },
          );

          if (!checkinRes.ok || !isRecord(checkinRes.data)) {
            const errMsg =
              isRecord(checkinRes.data) && typeof checkinRes.data.message === "string"
                ? checkinRes.data.message
                : isRecord(checkinRes.data) &&
                    isRecord(checkinRes.data.error) &&
                    typeof checkinRes.data.error.message === "string"
                  ? checkinRes.data.error.message
                  : `自动签到返回 HTTP ${checkinRes.status}`;
            state.autoCheckinLastStatus = "error";
            state.autoCheckinLastMessage = errMsg;
            return null;
          }

          const data = checkinRes.data;
          const date = typeof data.date === "string" ? data.date : today;
          const alreadyClaimed = Boolean(data.alreadyClaimed);
          const generalAmount = Number(data.generalAmount ?? 0);
          const googleCreditAmount = Number(data.googleCreditAmount ?? 0);

          const refreshed = await fetchWebSessionData(origin, state.sessionCookie);
          if (refreshed.ok && refreshed.snapshot) {
            state.upstream = refreshed.snapshot;
          } else {
            state.upstream = sessionInfo.snapshot;
          }

          if (state.upstream) {
            state.upstream.dailyCheckin = {
              date,
              claimedToday: true,
              config: state.upstream.dailyCheckin?.config ?? {
                generalAmount,
                googleCreditAmount,
              },
            };
          }

          const record: CheckinRecord = {
            id: `${date}-${Date.now()}`,
            date,
            claimedAt: new Date().toISOString(),
            generalAmount,
            googleCreditAmount,
            alreadyClaimed,
            source: "web-session",
            auto: true,
          };

          const history = Array.isArray(state.checkinHistory) ? [...state.checkinHistory] : [];
          const filtered = history.filter((item) => item.date !== date);
          state.checkinHistory = [record, ...filtered].slice(0, 60);

          state.autoCheckinLastStatus = alreadyClaimed ? "already_claimed" : "success";
          state.autoCheckinLastMessage = alreadyClaimed
            ? "今日已完成签到"
            : `自动签到成功 (+¥${generalAmount} 通用 / +¥${googleCreditAmount} Google)`;

          return {
            ok: true,
            date,
            alreadyClaimed,
            generalAmount,
            googleCreditAmount,
            source: "web-session",
            auto: true,
          };
        }

        // Background daemon check every 10 minutes + initial startup check after 3s
        const runBackgroundAutoCheckin = () => {
          void serialize(async () => {
            const state = readState();
            if (state.autoCheckinEnabled === false) return;
            if (isClaimedToday(state)) return;
            if (!state.sessionCookie?.trim()) return;
            const res = await tryServerAutoCheckin(state, false);
            if (res) {
              await host.setState(state);
            }
          });
        };

        const startupTimer = setTimeout(runBackgroundAutoCheckin, 3_000);
        startupTimer.unref?.();
        const periodicTimer = setInterval(runBackgroundAutoCheckin, 10 * 60 * 1000);
        periodicTimer.unref?.();

        function buildPublicPayload(state: StoredState, extra: Record<string, unknown> = {}) {
          const today = beijingDate();
          const history = Array.isArray(state.checkinHistory) ? state.checkinHistory : [];
          const todayRecord = history.find((r) => r.date === today) ?? null;
          const upstream = state.upstream ?? null;
          const claimedToday = isClaimedToday(state, today);
          const autoEnabled = state.autoCheckinEnabled !== false;

          return {
            today,
            origin: state.origin || DEFAULT_ORIGIN,
            autoRefreshSeconds: state.autoRefreshSeconds ?? 15,
            auth: {
              hasSessionCookie: Boolean(state.sessionCookie?.trim()),
              sessionCookieMasked: maskSecret(state.sessionCookie),
              hasApiKey: Boolean(state.apiKey?.trim()),
              apiKeyMasked: maskSecret(state.apiKey),
              webSessionConnected: Boolean(
                upstream &&
                  (upstream.source === "web-session" || upstream.source === "browser-tab") &&
                  upstream.userId !== undefined,
              ),
              userId: upstream?.userId ?? null,
              username: upstream?.username ?? null,
              avatarUrl: upstream?.avatarUrl ?? null,
            },
            upstream,
            localBridge: state.localBridge ?? null,
            dailyCheckin: {
              date: today,
              claimedToday,
              todayRecord,
              config: upstream?.dailyCheckin?.config ?? null,
              history: history.slice(0, 30),
            },
            autoCheckin: {
              enabled: autoEnabled,
              lastAttemptDate: state.autoCheckinLastAttemptDate ?? null,
              lastRunAt: state.autoCheckinLastRunAt ?? null,
              lastStatus: claimedToday
                ? state.autoCheckinLastStatus === "success"
                  ? "success"
                  : "already_claimed"
                : state.autoCheckinLastStatus ?? (state.sessionCookie?.trim() ? null : "waiting_session"),
              lastMessage: state.autoCheckinLastMessage ?? null,
            },
            ...extra,
          };
        }

        return {
          close() {
            clearTimeout(startupTimer);
            clearInterval(periodicTimer);
          },
          api: {
            main: {
              async handle(req) {
                // GET /state - read current cached state & configuration status
                if (req.method === "GET" && (req.path === "/state" || req.path === "/")) {
                  const state = readState();
                  return { body: buildPublicPayload(state) };
                }

                // POST /sync - synchronize with upstream Penguin Go and/or merge browser/local bridge snapshot
                if (req.method === "POST" && req.path === "/sync") {
                  return serialize(async () => {
                    const body = isRecord(req.body) ? req.body : {};
                    const state = readState();
                    const origin = (state.origin || DEFAULT_ORIGIN).replace(/\/+$/, "");
                    let upstreamError: string | null = null;

                    // 1. Update local bridge telemetry if supplied by the frontend
                    if (isRecord(body.localBridge)) {
                      state.localBridge = {
                        ...(state.localBridge ?? {}),
                        ...(body.localBridge as Partial<LocalBridgeData>),
                        updatedAt: new Date().toISOString(),
                      };
                    }

                    // 2. If frontend extracted a session cookie from the built-in browser via CDP, save it
                    if (typeof body.sessionCookie === "string" && body.sessionCookie.trim()) {
                      state.sessionCookie = normalizeCookieHeader(body.sessionCookie);
                    }

                    // 3. If frontend executed fetch directly inside built-in browser's go.penguin.ooo tab
                    if (isRecord(body.browserSnapshot)) {
                      const snap = body.browserSnapshot;
                      const accountUnits =
                        typeof snap.accountUnits === "string" ? snap.accountUnits : undefined;
                      const googleCreditUnits =
                        typeof snap.googleCreditUnits === "string"
                          ? snap.googleCreditUnits
                          : "0";
                      const todayCostUnits =
                        typeof snap.todayCostUnits === "string" ? snap.todayCostUnits : undefined;
                      const settledCostUnits =
                        typeof snap.settledCostUnits === "string"
                          ? snap.settledCostUnits
                          : undefined;
                      const rawCheckin = isRecord(snap.dailyCheckin) ? snap.dailyCheckin : null;
                      const rawConfig =
                        rawCheckin && isRecord(rawCheckin.config) ? rawCheckin.config : null;
                      const today = beijingDate();

                      state.upstream = {
                        userId: typeof snap.userId === "number" ? snap.userId : undefined,
                        username: typeof snap.username === "string" ? snap.username : undefined,
                        avatarUrl:
                          typeof snap.avatarUrl === "string" ? snap.avatarUrl : undefined,
                        accountUnits,
                        googleCreditUnits,
                        todayCostUnits,
                        settledCostUnits,
                        generalBalanceCny: unitsToCnyString(accountUnits),
                        googleCreditCny: unitsToCnyString(googleCreditUnits) ?? "0.0000",
                        todayConsumedCny: unitsToCnyString(todayCostUnits),
                        totalConsumedCny: unitsToCnyString(settledCostUnits),
                        pendingRequestCount:
                          typeof snap.pendingRequestCount === "number"
                            ? snap.pendingRequestCount
                            : 0,
                        dailyCheckin: rawCheckin
                          ? {
                              date:
                                typeof rawCheckin.date === "string" ? rawCheckin.date : today,
                              claimedToday:
                                Boolean(rawCheckin.claimedToday) && rawCheckin.date === today,
                              config: rawConfig
                                ? {
                                    generalAmount: Number(rawConfig.generalAmount ?? 0),
                                    googleCreditAmount: Number(
                                      rawConfig.googleCreditAmount ?? 0,
                                    ),
                                  }
                                : undefined,
                            }
                          : state.upstream?.dailyCheckin,
                        updatedAt: new Date().toISOString(),
                        source: "browser-tab",
                      };
                    } else if (state.sessionCookie?.trim()) {
                      // 4. Otherwise, if a sessionCookie is stored on the server, query go.penguin.ooo directly
                      const webRes = await fetchWebSessionData(origin, state.sessionCookie);
                      if (webRes.ok && webRes.snapshot) {
                        state.upstream = webRes.snapshot;
                      } else {
                        upstreamError = webRes.error ?? "网页会话同步失败";
                      }
                    } else if (state.apiKey?.trim()) {
                      // 5. Fallback to stored API key if present
                      const keyRes = await fetchByKeyData(origin, state.apiKey);
                      if (keyRes.ok && keyRes.snapshot) {
                        state.upstream = {
                          ...(state.upstream ?? {}),
                          ...keyRes.snapshot,
                          googleCreditCny:
                            keyRes.snapshot.googleCreditCny ??
                            state.upstream?.googleCreditCny,
                          googleCreditUnits:
                            keyRes.snapshot.googleCreditUnits ??
                            state.upstream?.googleCreditUnits,
                        };
                      } else {
                        upstreamError = keyRes.error ?? "API Key 余额同步失败";
                      }
                    }

                    // 6. Attempt automatic daily check-in if enabled and not yet claimed today
                    const autoCheckinResult = await tryServerAutoCheckin(state, false);

                    await host.setState(state);
                    return {
                      body: buildPublicPayload(state, {
                        syncedAt: new Date().toISOString(),
                        upstreamError,
                        ...(autoCheckinResult ? { autoCheckinResult } : {}),
                      }),
                    };
                  });
                }

                // POST /config - save sessionCookie, apiKey, autoRefreshSeconds, or autoCheckinEnabled
                if (req.method === "POST" && req.path === "/config") {
                  return serialize(async () => {
                    const body = isRecord(req.body) ? req.body : {};
                    const state = readState();
                    const origin = (
                      typeof body.origin === "string" && body.origin.trim()
                        ? body.origin.trim()
                        : state.origin || DEFAULT_ORIGIN
                    ).replace(/\/+$/, "");
                    state.origin = origin;

                    if (typeof body.autoRefreshSeconds === "number") {
                      const sec = Math.max(0, Math.min(300, Math.round(body.autoRefreshSeconds)));
                      state.autoRefreshSeconds = sec;
                    }

                    if (typeof body.autoCheckinEnabled === "boolean") {
                      state.autoCheckinEnabled = body.autoCheckinEnabled;
                    }

                    let verifyError: string | null = null;
                    let verifiedSource: string | null = null;

                    if (typeof body.sessionCookie === "string") {
                      const cookie = normalizeCookieHeader(body.sessionCookie);
                      if (cookie) {
                        const check = await fetchWebSessionData(origin, cookie);
                        if (!check.ok || !check.snapshot) {
                          return {
                            status: 400,
                            body: {
                              error: {
                                code: "invalid_cookie",
                                message:
                                  check.error ||
                                  "无法通过该 Cookie 获取 Penguin Go 登录会话，请检查 Cookie 是否完整有效。",
                              },
                            },
                          };
                        }
                        state.sessionCookie = cookie;
                        state.upstream = check.snapshot;
                        verifiedSource = "web-session";
                      } else {
                        delete state.sessionCookie;
                      }
                    }

                    if (typeof body.apiKey === "string") {
                      const key = body.apiKey.trim();
                      if (key) {
                        const check = await fetchByKeyData(origin, key);
                        if (!check.ok || !check.snapshot) {
                          return {
                            status: 400,
                            body: {
                              error: {
                                code: "invalid_api_key",
                                message:
                                  check.error ||
                                  "无法通过该 API Key 查询 Penguin Go 余额，请检查 Key 是否正确。",
                              },
                            },
                          };
                        }
                        state.apiKey = key;
                        if (!state.upstream || state.upstream.source === "api-key") {
                          state.upstream = check.snapshot;
                        }
                        verifiedSource = verifiedSource ?? "api-key";
                      } else {
                        delete state.apiKey;
                      }
                    }

                    const autoCheckinResult =
                      state.autoCheckinEnabled !== false
                        ? await tryServerAutoCheckin(state, true)
                        : null;

                    await host.setState(state);
                    return {
                      body: buildPublicPayload(state, {
                        verifiedSource,
                        verifyError,
                        ...(autoCheckinResult ? { autoCheckinResult } : {}),
                      }),
                    };
                  });
                }

                // DELETE /config - clear saved credentials
                if (req.method === "DELETE" && req.path === "/config") {
                  return serialize(async () => {
                    const state = readState();
                    const target = req.query.target || "all";
                    if (target === "cookie" || target === "all") {
                      delete state.sessionCookie;
                      if (state.upstream?.source === "web-session") {
                        state.upstream = null;
                      }
                    }
                    if (target === "apiKey" || target === "all") {
                      delete state.apiKey;
                      if (state.upstream?.source === "api-key") {
                        state.upstream = null;
                      }
                    }
                    if (target === "browser" || target === "all") {
                      if (state.upstream?.source === "browser-tab") {
                        state.upstream = null;
                      }
                    }
                    if (req.query.resetHistory === "1") {
                      state.checkinHistory = [];
                    }
                    await host.setState(state);
                    return { body: buildPublicPayload(state) };
                  });
                }

                // POST /checkin - perform daily check-in via browser result or server sessionCookie
                if (req.method === "POST" && req.path === "/checkin") {
                  return serialize(async () => {
                    const body = isRecord(req.body) ? req.body : {};
                    const state = readState();
                    const origin = (state.origin || DEFAULT_ORIGIN).replace(/\/+$/, "");
                    const today = beijingDate();
                    const history = Array.isArray(state.checkinHistory)
                      ? [...state.checkinHistory]
                      : [];

                    // Case 1: The frontend already executed POST /api/me/daily-checkin inside the built-in browser tab
                    if (isRecord(body.browserCheckin)) {
                      const bc = body.browserCheckin;
                      const isAuto = Boolean(body.auto);
                      const date = typeof bc.date === "string" ? bc.date : today;
                      const alreadyClaimed = Boolean(bc.alreadyClaimed);
                      const generalAmount = Number(bc.generalAmount ?? 0);
                      const googleCreditAmount = Number(bc.googleCreditAmount ?? 0);

                      const record: CheckinRecord = {
                        id: `${date}-${Date.now()}`,
                        date,
                        claimedAt: new Date().toISOString(),
                        generalAmount,
                        googleCreditAmount,
                        alreadyClaimed,
                        source: "browser-tab",
                        auto: isAuto,
                      };

                      const filtered = history.filter((item) => item.date !== date);
                      state.checkinHistory = [record, ...filtered].slice(0, 60);

                      if (isAuto) {
                        state.autoCheckinLastAttemptDate = date;
                        state.autoCheckinLastRunAt = new Date().toISOString();
                        state.autoCheckinLastStatus = alreadyClaimed
                          ? "already_claimed"
                          : "success";
                        state.autoCheckinLastMessage = alreadyClaimed
                          ? "今日已完成签到"
                          : `自动签到成功 (+¥${generalAmount} 通用 / +¥${googleCreditAmount} Google)`;
                      }

                      if (state.upstream) {
                        state.upstream = {
                          ...state.upstream,
                          dailyCheckin: {
                            date,
                            claimedToday: true,
                            config: state.upstream.dailyCheckin?.config ?? {
                              generalAmount,
                              googleCreditAmount,
                            },
                          },
                          updatedAt: new Date().toISOString(),
                        };
                      }

                      await host.setState(state);
                      return {
                        body: buildPublicPayload(state, {
                          checkinResult: {
                            ok: true,
                            date,
                            alreadyClaimed,
                            generalAmount,
                            googleCreditAmount,
                            source: "browser-tab",
                            auto: isAuto,
                          },
                        }),
                      };
                    }

                    // Case 2: Server has sessionCookie -> perform live POST /api/me/daily-checkin on go.penguin.ooo
                    if (state.sessionCookie?.trim()) {
                      const sessionInfo = await fetchWebSessionData(origin, state.sessionCookie);
                      if (!sessionInfo.ok || !sessionInfo.csrfToken || !sessionInfo.snapshot) {
                        return {
                          status: 401,
                          body: {
                            error: {
                              code: "web_session_expired",
                              message:
                                sessionInfo.error ||
                                "Penguin Go 网页登录态已失效，请重新在内置浏览器登录或更新 Cookie。",
                            },
                          },
                        };
                      }

                      const checkinRes = await fetchJsonWithCookie(
                        origin,
                        "/api/me/daily-checkin",
                        state.sessionCookie,
                        {
                          method: "POST",
                          headers: {
                            "content-type": "application/json",
                            "x-csrf-token": sessionInfo.csrfToken,
                          },
                          body: JSON.stringify({}),
                        },
                      );

                      if (!checkinRes.ok || !isRecord(checkinRes.data)) {
                        const errMsg =
                          isRecord(checkinRes.data) && typeof checkinRes.data.message === "string"
                            ? checkinRes.data.message
                            : isRecord(checkinRes.data) &&
                                isRecord(checkinRes.data.error) &&
                                typeof checkinRes.data.error.message === "string"
                              ? checkinRes.data.error.message
                              : `签到请求返回 HTTP ${checkinRes.status}`;
                        return {
                          status: checkinRes.status >= 400 ? checkinRes.status : 502,
                          body: {
                            error: {
                              code: "checkin_failed",
                              message: errMsg,
                            },
                          },
                        };
                      }

                      const data = checkinRes.data;
                      const date = typeof data.date === "string" ? data.date : today;
                      const alreadyClaimed = Boolean(data.alreadyClaimed);
                      const generalAmount = Number(data.generalAmount ?? 0);
                      const googleCreditAmount = Number(data.googleCreditAmount ?? 0);

                      // Re-fetch balance & shell after check-in so new credits are immediately reflected
                      const refreshed = await fetchWebSessionData(origin, state.sessionCookie);
                      if (refreshed.ok && refreshed.snapshot) {
                        state.upstream = refreshed.snapshot;
                      } else {
                        state.upstream = sessionInfo.snapshot;
                      }

                      if (state.upstream) {
                        state.upstream.dailyCheckin = {
                          date,
                          claimedToday: true,
                          config: state.upstream.dailyCheckin?.config ?? {
                            generalAmount,
                            googleCreditAmount,
                          },
                        };
                      }

                      const record: CheckinRecord = {
                        id: `${date}-${Date.now()}`,
                        date,
                        claimedAt: new Date().toISOString(),
                        generalAmount,
                        googleCreditAmount,
                        alreadyClaimed,
                        source: "web-session",
                      };

                      const filtered = history.filter((item) => item.date !== date);
                      state.checkinHistory = [record, ...filtered].slice(0, 60);
                      await host.setState(state);

                      return {
                        body: buildPublicPayload(state, {
                          checkinResult: {
                            ok: true,
                            date,
                            alreadyClaimed,
                            generalAmount,
                            googleCreditAmount,
                            source: "web-session",
                          },
                        }),
                      };
                    }

                    // Case 3: No web session connected yet
                    return {
                      status: 401,
                      body: {
                        error: {
                          code: "web_session_required",
                          message:
                            "每日签到与 Google 专用余额同步需要连接 Penguin Go 网页登录态。请点击「在内置浏览器登录并签到」或填入 go.penguin.ooo 的 Session Cookie。",
                        },
                      },
                    };
                  });
                }

                return { status: 404, body: { error: { code: "not_found", message: "Not Found" } } };
              },
            },
          },
        };
      },
    },
  },
} satisfies WorkbenchPackage;
