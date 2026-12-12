/**
 * supabase-client.js - Supabase Client Inicializace pro LuminaReader.
 * Poskytuje připojení k Supabase REST API a Storage pro zálohování a synchronizaci.
 */

// Konfigurace Supabase projektu
export const SUPABASE_CONFIG = {
  rawUrl: "https://zqcrdjphnffhrpdmkjiy.supabase.co/rest/v1/",
  url: "https://zqcrdjphnffhrpdmkjiy.supabase.co",
  anonKey: "sb_publishable_uOBN7hcCpGPs0a-jx3bMhg_5CvJ3hmy",
  storageBucket: "book-files"
};

// Normalizace URL pro správné fungování createClient (odstranění /rest/v1/ přípony)
export const SUPABASE_URL = SUPABASE_CONFIG.url || "";
export const SUPABASE_REST_URL = SUPABASE_CONFIG.rawUrl || "";
export const SUPABASE_ANON_KEY = SUPABASE_CONFIG.anonKey || "";
export const STORAGE_BUCKET = SUPABASE_CONFIG.storageBucket || "book-files";

/**
 * Získání createClient funkce výhradně z lokálně načteného UMD balíčku (window.supabase.createClient).
 */
const GLOBAL_CLIENT_KEY = "__luminaSupabaseClient";
const GLOBAL_INIT_ERROR_KEY = "__luminaSupabaseInitError";

function getGlobalScope() {
  if (typeof window !== "undefined") return window;
  if (typeof globalThis !== "undefined") return globalThis;
  return null;
}

function resolveCreateClientFn() {
  const scope = getGlobalScope();
  if (scope && scope.supabase && typeof scope.supabase.createClient === "function") {
    return scope.supabase.createClient;
  }
  return null;
}

/**
 * Inicializace sdílené singleton instance klienta Supabase s kontrolou platnosti přihlašovacích údajů.
 */
function initSupabaseClient() {
  const scope = getGlobalScope();
  if (scope && scope[GLOBAL_CLIENT_KEY]) {
    return scope[GLOBAL_CLIENT_KEY];
  }

  const setInitError = (msg) => {
    if (scope) {
      scope[GLOBAL_INIT_ERROR_KEY] = msg;
    }
  };

  const hasCredentials = Boolean(
    SUPABASE_URL &&
    typeof SUPABASE_URL === "string" &&
    SUPABASE_URL.trim() !== "" &&
    SUPABASE_ANON_KEY &&
    typeof SUPABASE_ANON_KEY === "string" &&
    SUPABASE_ANON_KEY.trim() !== ""
  );

  if (!hasCredentials) {
    const msg = "Supabase credentials (URL / anonKey) nebyly zadány. Aplikace funguje v plně lokálním režimu.";
    setInitError(msg);
    console.warn(`[SupabaseClient] ${msg}`);
    return null;
  }

  const createClientFn = resolveCreateClientFn();
  if (!createClientFn) {
    const msg = "Knihovna Supabase (window.supabase.createClient) není k dispozici. Zkontrolujte načtení lokálního skriptu vendor/supabase.min.js.";
    setInitError(msg);
    console.warn(`[SupabaseClient] ${msg}`);
    return null;
  }

  try {
    const client = createClientFn(SUPABASE_URL, SUPABASE_ANON_KEY, {
      auth: {
        persistSession: true,
        autoRefreshToken: true,
        detectSessionInUrl: true
      }
    });
    if (scope) {
      scope[GLOBAL_CLIENT_KEY] = client;
      scope[GLOBAL_INIT_ERROR_KEY] = null;
    }
    return client;
  } catch (err) {
    const msg = err?.message || String(err);
    setInitError(msg);
    console.warn("[SupabaseClient] Výjimka při vytváření instance Supabase klienta:", err);
    return null;
  }
}

export const supabase = initSupabaseClient();

/**
 * Vrátí true, pokud je sdílený Supabase klient úspěšně inicializován a připraven k použití.
 * @returns {boolean}
 */
export function isSupabaseReady() {
  return Boolean(supabase && supabase.auth);
}

/**
 * Vrátí textový důvod případného selhání inicializace Supabase klienta (nebo null).
 * @returns {string|null}
 */
export function getSupabaseInitError() {
  const scope = getGlobalScope();
  return (scope && scope[GLOBAL_INIT_ERROR_KEY]) || null;
}

/**
 * Rychlá kontrola stavu připojení k Supabase
 * @returns {Promise<boolean>}
 */
export async function checkSupabaseConnection() {
  if (!supabase || (typeof navigator !== "undefined" && !navigator.onLine)) {
    return false;
  }
  try {
    const { error } = await supabase.from('books').select('id', { count: 'exact', head: true });
    return !error;
  } catch (e) {
    return false;
  }
}
