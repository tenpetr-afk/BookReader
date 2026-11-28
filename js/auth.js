/**
 * auth.js - Správa autentizace uživatelů a cloudové kvóty pro LuminaReader (Supabase Auth).
 * Podporuje přihlášení e-mailem a heslem, přijetí pozvánky (type=invite),
 * obnovu/změnu hesla (type=recovery / PASSWORD_RECOVERY), odhlášení a čtení kvóty úložiště.
 */

import { supabase } from "./supabase-client.js?v=2.9.11";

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

let currentSession = null;
let authSubscription = null;
let initPromise = null;
let initialFlowHandled = false;
let pendingPasswordSetupType = initialParams.type;

const authStateListeners = new Set();
const passwordSetupListeners = new Set();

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
 * Inicializuje autentizaci: načte aktuální session a registruje onAuthStateChange.
 * @param {{ onAuthChange?: Function, onPasswordSetupRequired?: Function }} [options]
 */
export async function initAuth(options = {}) {
  if (typeof options.onAuthChange === "function") {
    authStateListeners.add(options.onAuthChange);
  }
  if (typeof options.onPasswordSetupRequired === "function") {
    passwordSetupListeners.add(options.onPasswordSetupRequired);
  }

  if (initPromise) {
    return initPromise;
  }

  initPromise = (async () => {
    if (!supabase) {
      currentSession = null;
      return {
        session: null,
        user: null,
        error: null,
        offlinePersisted: hasOfflinePersistedSession(),
        initialError: initialParams.error ? initialParams : null
      };
    }

    if (!authSubscription) {
      const { data: subData } = supabase.auth.onAuthStateChange((event, session) => {
        currentSession = session ?? null;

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

    if (currentSession?.user && pendingPasswordSetupType && !initialFlowHandled) {
      triggerPendingPasswordSetupIfNeeded(pendingPasswordSetupType, currentSession);
    }

    const isOnline = typeof navigator !== "undefined" ? navigator.onLine : true;
    const offlinePersisted = Boolean(currentSession?.user) || (!isOnline && hasOfflinePersistedSession());

    return {
      session: currentSession,
      user: currentSession?.user ?? null,
      error,
      offlinePersisted,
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
  if (!supabase) {
    return {
      data: null,
      error: { message: "Přihlašovací služba není v offline režimu dostupná." }
    };
  }
  const { data, error } = await supabase.auth.signInWithPassword({
    email: String(email || "").trim(),
    password: String(password || "")
  });
  if (!error && data?.session) {
    currentSession = data.session;
  }
  return { data, error };
}

/**
 * Nastavení nebo změna hesla aktuálně přihlášeného uživatele.
 * @param {string} newPassword
 */
export async function updatePassword(newPassword) {
  if (!supabase) {
    return {
      data: null,
      error: { message: "Služba pro změnu hesla není v offline režimu dostupná." }
    };
  }
  const { data, error } = await supabase.auth.updateUser({
    password: String(newPassword || "")
  });
  if (!error && data?.user && currentSession) {
    currentSession = {
      ...currentSession,
      user: data.user
    };
  }
  return { data, error };
}

/**
 * Odhlášení aktuálního uživatele.
 */
export async function signOut() {
  if (!supabase) {
    currentSession = null;
    notifyAuthChange("SIGNED_OUT", null);
    return { error: null };
  }
  const { error } = await supabase.auth.signOut();
  if (error && typeof navigator !== "undefined" && !navigator.onLine) {
    try {
      await supabase.auth.signOut({ scope: "local" });
    } catch (_) {}
  }
  currentSession = null;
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
  if (!supabase || !currentSession?.user) return null;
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
  const status = Number(err.status || 0);

  if (typeof navigator !== "undefined" && !navigator.onLine) {
    return "Zařízení je offline. Připojte se prosím k internetu.";
  }
  if (rawMsg.includes("failed to fetch") || rawMsg.includes("networkerror") || rawMsg.includes("fetch")) {
    return "Nepodařilo se připojit k serveru. Zkontrolujte připojení k internetu.";
  }
  if (code === "otp_expired" || rawMsg.includes("expired") || rawMsg.includes("invalid or has expired")) {
    return "Platnost pozvánky nebo odkazu vypršela. Požádejte správce o nové pozvání.";
  }
  if (code === "invalid_credentials" || rawMsg.includes("invalid login credentials")) {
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
