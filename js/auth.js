/**
 * auth.js - Správa autentizace uživatelů a cloudové kvóty pro LuminaReader (Supabase Auth).
 * Podporuje přihlášení e-mailem a heslem, přijetí pozvánky (type=invite),
 * obnovu/změnu hesla (type=recovery / PASSWORD_RECOVERY), odhlášení a čtení kvóty úložiště.
 */

import { supabase, isSupabaseReady, getSupabaseInitError } from "./supabase-client.js?v=2.9.15";
import { storage } from "./storage.js?v=2.9.15";

export const ACTIVE_USER_ID_KEY = "lumina_active_user_id";

// Zachycení počátečních URL parametrů na nejvyšší úrovni modulu dříve, než Supabase odstraní fragment/parametry
const initialAuthUrl = typeof window !== "undefined"
  ? (window.location.hash + window.location.search)
  : "";

/**
 * Rozparsuje typ auth toku (invite / recovery) a případné chyby z počáteční URL.
 * @param {string} urlStr
 * @returns {{ type: ("invite"|"recovery"|null), error: string|null, errorCode: string|null, errorDescription: string|null }}
 */
function parseInitialAuthParams(urlStr) {
  if (!urlStr || typeof urlStr !== "string") {
    return { type: null, error: null, errorCode: null, errorDescription: null };
  }
  const normalized = urlStr.replace(/^#/, "").replace(/\?/g, "&").replace(/^&+/, "");
  const params = new URLSearchParams(normalized);
  const rawType = (params.get("type") || "").toLowerCase();
  const type = (rawType === "invite" || rawType === "recovery") ? rawType : null;
  return {
    type,
    error: params.get("error"),
    errorCode: params.get("error_code"),
    errorDescription: params.get("error_description")
  };
}

const initialParams = parseInitialAuthParams(initialAuthUrl);
const AUTH_STATE_ATTR = "data-auth-state";

let currentSession = null;
let authSubscription = null;
let initPromise = null;
let initResolved = false;
let initialFlowHandled = false;
let pendingPasswordSetupType = initialParams.type;
let passwordSetupPending = false;
let signOutInProgress = false;
let activeUserGuardPromise = null;

const authStateListeners = new Set();
const passwordSetupListeners = new Set();
const accountSwitchListeners = new Set();

/**
 * Nastaví atribut data-auth-state na kořenovém elementu <html>.
 * @param {"checking"|"unauthenticated"|"authenticated"} state
 */
export function setAuthVisibilityState(state) {
  if (typeof document === "undefined" || !document.documentElement) return;
  if (state === "checking" || state === "unauthenticated" || state === "authenticated") {
    document.documentElement.setAttribute(AUTH_STATE_ATTR, state);
  }
}

/**
 * Vrátí aktuální stav viditelnosti autentizace ("checking" | "unauthenticated" | "authenticated").
 * @returns {"checking"|"unauthenticated"|"authenticated"}
 */
export function getAuthVisibilityState() {
  if (typeof document === "undefined" || !document.documentElement) return "checking";
  return document.documentElement.getAttribute(AUTH_STATE_ATTR) || "checking";
}

/**
 * Vrátí, zda probíhá povinné nastavení nového hesla (pozvánka / obnova hesla).
 * @returns {boolean}
 */
export function isPasswordSetupPending() {
  return passwordSetupPending;
}

function syncAuthVisibilityState(session = currentSession) {
  if (passwordSetupPending || pendingPasswordSetupType) {
    setAuthVisibilityState("unauthenticated");
    return "unauthenticated";
  }
  const isOnline = typeof navigator !== "undefined" ? navigator.onLine : true;
  const hasSession = Boolean(session?.user);
  const canOffline = Boolean(!isOnline && hasOfflinePersistedSession());
  const nextState = (hasSession || canOffline) ? "authenticated" : "unauthenticated";
  setAuthVisibilityState(nextState);
  return nextState;
}

function notifyAuthChange(event, session) {
  for (const listener of authStateListeners) {
    try {
      listener(event, session);
    } catch (err) {
      console.warn("[Auth] Chyba v posluchači změny stavu autentizace:", err);
    }
  }
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent("lumina-auth-changed", {
      detail: { event, session }
    }));
  }
}

function notifyPasswordSetupRequired(flowType, session) {
  for (const listener of passwordSetupListeners) {
    try {
      listener(flowType, session);
    } catch (err) {
      console.warn("[Auth] Chyba v posluchači nastavení hesla:", err);
    }
  }
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent("lumina-password-setup-required", {
      detail: { type: flowType, session }
    }));
  }
}

function triggerPendingPasswordSetupIfNeeded(flowType, session) {
  if (initialFlowHandled) return;
  initialFlowHandled = true;
  pendingPasswordSetupType = null;
  passwordSetupPending = true;
  setAuthVisibilityState("unauthenticated");
  notifyPasswordSetupRequired(flowType, session);
}

/**
 * Zjistí, zda v prohlížeči existuje uložená Supabase session (pro offline čtení bez blokování UI).
 * @returns {boolean}
 */
export function hasOfflinePersistedSession() {
  if (currentSession?.user) return true;
  if (typeof window === "undefined" || !window.localStorage) return false;
  try {
    for (let i = 0; i < window.localStorage.length; i++) {
      const key = window.localStorage.key(i);
      if (!key || !/^sb-.*-auth-token$/.test(key)) continue;
      const raw = window.localStorage.getItem(key);
      if (!raw) continue;
      const parsed = JSON.parse(raw);
      if (parsed && (parsed.user || parsed.currentSession?.user || parsed.access_token)) {
        return true;
      }
    }
  } catch (_) {
    return false;
  }
  return false;
}

/**
 * Přihlásí posluchače změny auth stavu.
 * @param {(event: string, session: object|null) => void} callback
 * @returns {() => void}
 */
export function onAuthChange(callback) {
  if (typeof callback !== "function") return () => {};
  authStateListeners.add(callback);
  return () => authStateListeners.delete(callback);
}

/**
 * Přihlásí posluchače požadavku na nastavení nového hesla (pozvánka / obnova hesla).
 * @param {(type: "invite"|"recovery", session: object|null) => void} callback
 * @returns {() => void}
 */
export function onPasswordSetupRequired(callback) {
  if (typeof callback !== "function") return () => {};
  passwordSetupListeners.add(callback);
  return () => passwordSetupListeners.delete(callback);
}

/**
 * Přihlásí posluchače přepnutí uživatelského účtu (po vyčištění lokálních dat předchozího uživatele).
 * @param {(prevUserId: string, nextUserId: string) => void | Promise<void>} callback
 * @returns {() => void}
 */
export function onAccountSwitch(callback) {
  if (typeof callback !== "function") return () => {};
  accountSwitchListeners.add(callback);
  return () => accountSwitchListeners.delete(callback);
}

/**
 * Zajistí striktní izolaci lokálních dat mezi účty pomocí klíče lumina_active_user_id.
 * Pokud se ID přihlášeného uživatele liší od předchozího uloženého ID, vymaže veškerá
 * lokální data předchozího uživatele a resetuje aplikační stav dříve, než začne sync/načítání knihovny.
 * @param {object|string|null} sessionOrUserId
 * @returns {Promise<{ switched: boolean, previousUserId: string|null, currentUserId: string|null }>}
 */
export async function ensureActiveUserIsolation(sessionOrUserId) {
  const nextUserId = typeof sessionOrUserId === "string"
    ? sessionOrUserId
    : (sessionOrUserId?.user?.id || sessionOrUserId?.id || null);
  if (!nextUserId) {
    return { switched: false, previousUserId: null, currentUserId: null };
  }

  const run = async () => {
    let prevUserId = null;
    try {
      if (typeof localStorage !== "undefined") {
        prevUserId = localStorage.getItem(ACTIVE_USER_ID_KEY);
      }
    } catch (_) {}

    const switched = Boolean(prevUserId && prevUserId !== nextUserId);
    if (switched) {
      console.info("[Auth] Zjištěna změna uživatelského účtu – čistím lokální data předchozího uživatele.");
      try {
        const { supabaseSync } = await import("./supabase-sync.js?v=2.9.15");
        if (supabaseSync && typeof supabaseSync.cancelPendingSync === "function") {
          supabaseSync.cancelPendingSync();
        }
      } catch (_) {}
      try {
        await storage.clearUserLocalData();
      } catch (err) {
        console.warn("[Auth] Chyba při čištění lokálních dat při přepnutí účtu:", err);
      }
      for (const listener of accountSwitchListeners) {
        try {
          await listener(prevUserId, nextUserId);
        } catch (err) {
          console.warn("[Auth] Chyba v posluchači přepnutí účtu:", err);
        }
      }
    }

    try {
      if (typeof localStorage !== "undefined") {
        localStorage.setItem(ACTIVE_USER_ID_KEY, nextUserId);
      }
    } catch (_) {}

    return { switched, previousUserId: prevUserId, currentUserId: nextUserId };
  };

  const currentPromise = (activeUserGuardPromise || Promise.resolve()).then(run, run);
  activeUserGuardPromise = currentPromise;
  try {
    return await currentPromise;
  } finally {
    if (activeUserGuardPromise === currentPromise) {
      activeUserGuardPromise = null;
    }
  }
}

/**
 * Inicializuje autentizaci: načte aktuální session a registruje onAuthStateChange.
 * @param {{ onAuthChange?: Function, onPasswordSetupRequired?: Function, onAccountSwitch?: Function }} [options]
 */
export async function initAuth(options = {}) {
  if (typeof options.onAuthChange === "function") {
    authStateListeners.add(options.onAuthChange);
  }
  if (typeof options.onPasswordSetupRequired === "function") {
    passwordSetupListeners.add(options.onPasswordSetupRequired);
  }
  if (typeof options.onAccountSwitch === "function") {
    accountSwitchListeners.add(options.onAccountSwitch);
  }

  if (initPromise) {
    return initPromise;
  }

  initPromise = (async () => {
    if (!isSupabaseReady() || !supabase) {
      currentSession = null;
      passwordSetupPending = false;
      initResolved = true;
      const isOnline = typeof navigator !== "undefined" ? navigator.onLine : true;
      const offlinePersisted = !isOnline && hasOfflinePersistedSession();
      syncAuthVisibilityState(null);
      return {
        session: null,
        user: null,
        error: null,
        offlinePersisted,
        passwordSetupPending: false,
        initialError: initialParams.error ? initialParams : null
      };
    }

    if (!authSubscription) {
      const { data: subData } = supabase.auth.onAuthStateChange(async (event, session) => {
        currentSession = session ?? null;

        if (event === "SIGNED_OUT") {
          passwordSetupPending = false;
          if (signOutInProgress) {
            return;
          }
        } else if (currentSession?.user) {
          await ensureActiveUserIsolation(currentSession);
        }

        if (event === "PASSWORD_RECOVERY") {
          triggerPendingPasswordSetupIfNeeded("recovery", currentSession);
        } else if (
          (event === "SIGNED_IN" || event === "INITIAL_SESSION") &&
          currentSession?.user &&
          pendingPasswordSetupType &&
          !initialFlowHandled
        ) {
          triggerPendingPasswordSetupIfNeeded(pendingPasswordSetupType, currentSession);
        }

        if (initResolved || event === "SIGNED_IN" || event === "SIGNED_OUT" || event === "PASSWORD_RECOVERY") {
          syncAuthVisibilityState(currentSession);
        }

        notifyAuthChange(event, currentSession);
      });
      authSubscription = subData?.subscription ?? null;
    }

    let session = null;
    let error = null;
    try {
      const res = await supabase.auth.getSession();
      session = res?.data?.session ?? null;
      error = res?.error ?? null;
    } catch (err) {
      error = err;
    }

    currentSession = session;

    if (currentSession?.user) {
      await ensureActiveUserIsolation(currentSession);
    }

    if (currentSession?.user && pendingPasswordSetupType && !initialFlowHandled) {
      triggerPendingPasswordSetupIfNeeded(pendingPasswordSetupType, currentSession);
    } else if (!currentSession?.user && pendingPasswordSetupType) {
      pendingPasswordSetupType = null;
    }

    initResolved = true;
    syncAuthVisibilityState(currentSession);

    const isOnline = typeof navigator !== "undefined" ? navigator.onLine : true;
    const offlinePersisted = Boolean(currentSession?.user) || (!isOnline && hasOfflinePersistedSession());

    return {
      session: currentSession,
      user: currentSession?.user ?? null,
      error,
      offlinePersisted,
      passwordSetupPending,
      initialError: initialParams.error ? initialParams : null
    };
  })();

  return initPromise;
}

/**
 * Přihlášení uživatele pomocí e-mailu a hesla.
 * @param {string} email
 * @param {string} password
 */
export async function signInWithEmail(email, password) {
  if (!isSupabaseReady() || !supabase) {
    const initReason = getSupabaseInitError();
    console.error("[Auth] Nelze provést přihlášení – Supabase klient není inicializován.", initReason || "");
    return {
      data: null,
      error: {
        code: "client_unavailable",
        status: 0,
        message: "Přihlašovací službu se nepodařilo načíst (offline režim nebo blokovaný skript)."
      }
    };
  }
  const { data, error } = await supabase.auth.signInWithPassword({
    email: String(email || "").trim(),
    password: String(password || "")
  });
  if (error) {
    console.error("[Auth] Chyba přihlášení (signInWithPassword):", {
      status: error.status ?? null,
      code: error.code ?? null,
      message: error.message ?? String(error)
    }, error);
  }
  if (!error && data?.session) {
    currentSession = data.session;
    passwordSetupPending = false;
    await ensureActiveUserIsolation(currentSession);
    syncAuthVisibilityState(currentSession);
  }
  return { data, error };
}

/**
 * Nastavení nebo změna hesla aktuálně přihlášeného uživatele.
 * @param {string} newPassword
 */
export async function updatePassword(newPassword) {
  if (!isSupabaseReady() || !supabase) {
    const initReason = getSupabaseInitError();
    console.error("[Auth] Nelze změnit heslo – Supabase klient není inicializován.", initReason || "");
    return {
      data: null,
      error: {
        code: "client_unavailable",
        status: 0,
        message: "Službu pro změnu hesla se nepodařilo načíst (offline režim nebo blokovaný skript)."
      }
    };
  }
  const { data, error } = await supabase.auth.updateUser({
    password: String(newPassword || "")
  });
  if (error) {
    console.error("[Auth] Chyba při změně hesla (updateUser):", {
      status: error.status ?? null,
      code: error.code ?? null,
      message: error.message ?? String(error)
    }, error);
  }
  if (!error) {
    passwordSetupPending = false;
    if (data?.user && currentSession) {
      currentSession = {
        ...currentSession,
        user: data.user
      };
    }
    if (currentSession?.user) {
      await ensureActiveUserIsolation(currentSession);
    }
    syncAuthVisibilityState(currentSession);
  }
  return { data, error };
}

/**
 * Bezpečné odhlášení aktuálního uživatele s odesláním čekajícího postupu,
 * zrušením front/časovačů a vyčištěním lokálních uživatelských dat.
 */
export async function signOut() {
  passwordSetupPending = false;

  // 1. Odeslat čekající postup a záložky do cloudu, dokud je token platný (s krátkým timeoutem)
  try {
    const { supabaseSync } = await import("./supabase-sync.js?v=2.9.15");
    if (supabaseSync) {
      if (typeof supabaseSync.flushPendingProgress === "function") {
        await Promise.race([
          supabaseSync.flushPendingProgress().catch(() => {}),
          new Promise((resolve) => setTimeout(resolve, 2500))
        ]);
      }
      // 2. Zrušit debounce časovače a vyprázdnit čekající fronty v paměti
      if (typeof supabaseSync.cancelPendingSync === "function") {
        supabaseSync.cancelPendingSync();
      }
    }
  } catch (_) {}

  if (!isSupabaseReady() || !supabase) {
    currentSession = null;
    try { await storage.clearUserLocalData(); } catch (_) {}
    try {
      if (typeof localStorage !== "undefined") localStorage.removeItem(ACTIVE_USER_ID_KEY);
    } catch (_) {}
    setAuthVisibilityState("unauthenticated");
    notifyAuthChange("SIGNED_OUT", null);
    return { error: null };
  }

  let error = null;
  signOutInProgress = true;
  try {
    try {
      const res = await supabase.auth.signOut();
      error = res?.error ?? null;
    } catch (err) {
      error = err;
    }
    if (error && typeof navigator !== "undefined" && !navigator.onLine) {
      try {
        await supabase.auth.signOut({ scope: "local" });
        error = null;
      } catch (_) {}
    }

    const isOffline = typeof navigator !== "undefined" && !navigator.onLine;
    if (!error || isOffline) {
      currentSession = null;
      try { await storage.clearUserLocalData(); } catch (_) {}
      try {
        if (typeof localStorage !== "undefined") localStorage.removeItem(ACTIVE_USER_ID_KEY);
      } catch (_) {}
      setAuthVisibilityState("unauthenticated");
      notifyAuthChange("SIGNED_OUT", null);
    }
  } finally {
    signOutInProgress = false;
  }

  return { error: error ?? null };
}

/**
 * Vrátí aktuálně přihlášeného uživatele nebo null.
 */
export function getCurrentUser() {
  return currentSession?.user ?? null;
}

/**
 * Vrátí aktuální session nebo null.
 */
export function getCurrentSession() {
  return currentSession;
}

/**
 * Vrátí aktuální přístupový JWT token nebo null.
 */
export function getAccessToken() {
  return currentSession?.access_token ?? null;
}

/**
 * Načte využití cloudového úložiště přihlášeného uživatele z RPC funkce get_my_quota_status.
 * @returns {Promise<{ used_bytes: number, max_bytes: number, is_admin: boolean } | null>}
 */
export async function fetchQuotaStatus() {
  if (!isSupabaseReady() || !supabase || !currentSession?.user) return null;
  if (typeof navigator !== "undefined" && !navigator.onLine) return null;

  try {
    const { data, error } = await supabase.rpc("get_my_quota_status");
    if (error) {
      console.warn("[Auth] Nepodařilo se načíst stav cloudového úložiště:", error);
      return null;
    }
    if (!data || typeof data !== "object") return null;
    return {
      used_bytes: Number(data.used_bytes) || 0,
      max_bytes: Number(data.max_bytes) || 0,
      is_admin: Boolean(data.is_admin)
    };
  } catch (err) {
    console.warn("[Auth] Výjimka při načítání cloudové kvóty:", err);
    return null;
  }
}

/**
 * Přeloží chybovou zprávu ze Supabase Auth do srozumitelné češtiny.
 * @param {any} err
 * @param {"login"|"password"|"link"} [context]
 * @returns {string}
 */
export function translateAuthError(err, context = "login") {
  if (!err) {
    return context === "password"
      ? "Heslo se nepodařilo uložit. Zkuste to prosím znovu."
      : "Přihlášení se nezdařilo. Zkuste to prosím znovu.";
  }

  const rawMsg = String(err.errorDescription || err.message || err.msg || err || "").toLowerCase();
  const code = String(err.errorCode || err.code || "").toLowerCase();
  const name = String(err.name || "").toLowerCase();
  const status = Number(err.status || 0);

  if (
    code === "client_unavailable" ||
    rawMsg.includes("nepodařilo načíst") ||
    rawMsg.includes("klient není inicializován") ||
    rawMsg.includes("createclient")
  ) {
    return context === "password"
      ? "Službu pro změnu hesla se nepodařilo načíst (offline režim nebo blokovaný skript). Zkontrolujte připojení nebo obnovte stránku."
      : "Přihlašovací službu se nepodařilo načíst (offline režim nebo blokovaný skript). Zkontrolujte připojení nebo obnovte stránku.";
  }
  if (typeof navigator !== "undefined" && !navigator.onLine) {
    return "Zařízení je offline. Připojte se prosím k internetu.";
  }
  if (
    name === "authretryablefetcherror" ||
    rawMsg.includes("failed to fetch") ||
    rawMsg.includes("networkerror") ||
    rawMsg.includes("load failed") ||
    rawMsg.includes("fetch")
  ) {
    return "Nepodařilo se připojit k serveru. Zkontrolujte připojení k internetu.";
  }
  if (code === "otp_expired" || rawMsg.includes("expired") || rawMsg.includes("invalid or has expired")) {
    return "Platnost pozvánky nebo odkazu vypršela. Požádejte správce o nové pozvání.";
  }
  if (code === "invalid_credentials" || code === "invalid_grant" || rawMsg.includes("invalid login credentials")) {
    return "Nesprávný e-mail nebo heslo.";
  }
  if (code === "email_not_confirmed" || rawMsg.includes("email not confirmed")) {
    return "E-mailová adresa zatím nebyla potvrzena.";
  }
  if (code === "user_banned" || rawMsg.includes("user is banned")) {
    return "Tento účet byl zablokován.";
  }
  if (status === 429 || code === "over_request_rate_limit" || rawMsg.includes("too many requests") || rawMsg.includes("rate limit")) {
    return "Příliš mnoho pokusů. Počkejte prosím chvíli a zkuste to znovu.";
  }
  if (code === "same_password" || rawMsg.includes("different from the old password")) {
    return "Nové heslo se musí lišit od vašeho současného hesla.";
  }
  if (code === "weak_password" || rawMsg.includes("password should be at least") || rawMsg.includes("weak password")) {
    return "Heslo je příliš slabé nebo krátké (minimálně 6 znaků).";
  }
  if (rawMsg.includes("auth session missing") || rawMsg.includes("session_not_found")) {
    return "Vaše přihlášení vypršelo. Přihlaste se prosím znovu.";
  }
  if (rawMsg.includes("signups not allowed") || code === "signup_disabled") {
    return "Veřejná registrace není povolena. Přístup je pouze na pozvánku.";
  }

  return context === "password"
    ? "Heslo se nepodařilo uložit. Zkuste to prosím znovu."
    : "Přihlášení se nezdařilo. Zkontrolujte zadané údaje a zkuste to znovu.";
}
