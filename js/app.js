/**
 * app.js - Hlavní řídicí logika aplikace LuminaReader.
 * Spojuje knihovnu, EPUB parser, čtečku, měřič rychlosti (tracker),
 * pravítko (ruler) a statistické dashboardy do jednoho celku.
 */

import { storage, computeFileHash, isTouchCapableDevice, getBookProgressTimestamp } from "./storage.js?v=2.9.15";
import {
  EpubParser,
  buildChapterTextIndex,
  captureViewportAnchor,
  mapAnchorToPageIndex,
  mapAnchorToVerticalOffset
} from "./epub-parser.js?v=2.9.15";
import { PDFLoader } from "./pdf-loader.js?v=2.9.15";
import { tracker, ReadingTracker } from "./tracker.js?v=2.9.15";
import { ReadingRuler } from "./ruler.js?v=2.9.15";
import { StatsCharts } from "./charts.js?v=2.9.15";
import {
  initAuth,
  signInWithEmail,
  updatePassword,
  signOut,
  getCurrentUser,
  getCurrentSession,
  getAccessToken,
  fetchQuotaStatus,
  hasOfflinePersistedSession,
  isPasswordSetupPending,
  ensureActiveUserIsolation,
  setAuthVisibilityState,
  translateAuthError
} from "./auth.js?v=2.9.15";
import { supabaseSync } from "./supabase-sync.js?v=2.9.15";
import { supabase, isSupabaseReady, getSupabaseInitError } from "./supabase-client.js?v=2.9.15";
import * as TextParser from "./text-parser.js?v=2.9.15";

export const APP_VERSION = "v2.9.15";

const HTML_BIONIC_REGEX = /(<(?:script|style|code|pre|svg)\b[^>]*>[\s\S]*?<\/(?:script|style|code|pre|svg)>|<b\b[^>]*class=["'][^"']*bionic-(?:fixation|bold)[^"']*["'][^>]*>[\s\S]*?<\/b>|<!--[\s\S]*?-->|<[^>]+>|&(?:#\d+|#x[0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]+);)|([\p{L}\p{N}]+)/giu;
const BIONIC_BLOCK_SELECTOR = "p, li, blockquote, h1, h2, h3, h4, h5, h6, dd, dt";

export class LuminaApp {
  constructor() {
    this.currentBook = null;
    this.currentParser = null;
    this.pdfLoader = null;
    this.isPdfMode = false;
    this.isImageOnlyPdf = false;
    this._savedRulerSettings = null;
    this.currentChapterIndex = 0;
    this.currentPageIndex = 0;
    this.totalPagesInChapter = 1;
    this.bookPagination = null;
    this.bookWordCounts = null;
    this._measuredChapterPages = new Map();
    this._calibratedWordsPerPage = null;
    this.pageGap = 50;
    this.settings = storage.getSettings();
    this.ruler = null;
    this.isImporting = false;

    // Ochrana proti přeskakování stránek při gestech (vždy jen 1 strana na jedno gesto)
    this.lastPageTurnTime = 0;
    this.lastSwipeTime = 0;
    this.lastSwipeHandledTime = 0;
    this.PAGE_TURN_COOLDOWN = 60; // ms
    this.saveProgressTimer = null;

    // Ochrana proti syntetickým gestům po přechodu strany na iPadu
    this.isNavigating = false;
    this.isNavigatingPage = false;
    this.isLineLocked = false;
    this.navigatingPageTimer = null;
    this._navSafetyTimer = null;

    // Směr čtení (horizontal paged vs continuous vertical scroll)
    this.readingMode = localStorage.getItem("lumina_reading_mode") || "horizontal";
    this._verticalScrollBound = false;

    // Kontinuální vertikální čtení kapitol & Bionic chapter cache
    this._chapterDataCache = new Map();
    this._bionicChapterCache = new Map();
    this._cachedColumnStep = null;
    this._isSliderDragging = false;
    this._bionicSuspendedForDrag = false;
    this._sliderCssRafId = null;
    this._sliderCommitTimer = null;
    this._saveLocalProgressTimer = null;
    this._saveProgressTimer = null;
    this._supabaseSyncTimer = null;
    this._libraryNeedsRefresh = false;
    this._statsNeedRefresh = false;
    this._rulerPageChangeRafId = null;
    this._rulerPageChangeTimer = null;
    this._rulerTransitionEndHandler = null;
    this._isLoadingNextChapter = false;
    this._isLoadingPrevChapter = false;
    this._isModeTransitioning = false;
    this._isOpeningBook = false;
    this._isRestoringPosition = false;
    this._isLoadingChapter = false;
    this._isScrubbingPreview = false;
    this._currentEpubAnchor = null;
    this._pendingReflowAnchor = null;
    this._chapterTextIndexCache = new Map();
    this._downloadingBookIds = new Set();

    // Stavové proměnné pro navigaci a stránkování grafů statistik
    this._dailyChartWeekOffset = 0;
    this._wpmChartBatchOffset = 0;

    // Stav autentizace a cloudové kvóty
    this._isPasswordOnboarding = false;
    this._lastQuotaStatus = null;
    this._isOfflinePersistedReading = false;
    this._initialSyncTriggeredForUserId = null;
    this._hasCompletedAuthSync = false;
    this._authSyncStarted = false;
    this._syncOwnerUserId = null;

    // DOM elementy
    this.dom = {};
  }

  async init() {
    // 1. Spolehlivé a okamžité nastavení verze aplikace (bez mazání lokální mezipaměti knih v IndexedDB)
    try {
      const prevVersion = localStorage.getItem("lumina_app_version");
      if (prevVersion && prevVersion !== APP_VERSION) {
        console.info(`[LuminaApp] Aktualizace aplikace ${prevVersion} -> ${APP_VERSION} (lokální mezipaměť knih a obálek v IndexedDB zachována).`);
      }
      localStorage.setItem("lumina_app_version", APP_VERSION);

      const versionEl = document.getElementById("app-version-badge");
      if (versionEl) {
        versionEl.textContent = APP_VERSION;
      }
    } catch (e) {
      console.warn("[LuminaApp] Chyba při nastavování version badge:", e);
    }

    try {
      this.cacheDom();
    } catch (e) {
      console.error("[LuminaApp] Chyba při cacheDom:", e);
    }

    if (this.dom.versionBadge) {
      this.dom.versionBadge.textContent = APP_VERSION;
    }

    try {
      const isInReader = this.dom.viewReader && !this.dom.viewReader.classList.contains("is-hidden");
      if (isInReader) {
        document.body.classList.add("in-reader-view");
      } else {
        document.body.classList.remove("in-reader-view");
      }
    } catch (_) {}

    // 2. Nastavení motivu a zobrazení UI ihned
    try {
      this.applySettings();
    } catch (e) {
      console.warn("[LuminaApp] Chyba při aplikování nastavení:", e);
    }

    // 3. Klíčové navázání událostí - MUSÍ proběhnout VŽDY a OKAMŽITĚ, aby tlačítka nezůstala hluchá
    try {
      this.setupEventListeners();
    } catch (e) {
      console.error("[LuminaApp] Kritická chyba při setupEventListeners:", e);
    }

    // 4. Inicializace doplňkových komponent čtečky a zkratek
    try {
      this.initRuler();
    } catch (e) {
      console.warn("[LuminaApp] Chyba při inicializaci pravítka:", e);
    }

    try {
      this.initScrubber();
      this.initPillScrubber();
    } catch (e) {
      console.warn("[LuminaApp] Chyba při inicializaci scrubberu:", e);
    }

    try {
      this.bindKeyboardShortcuts();
    } catch (e) {
      console.warn("[LuminaApp] Chyba při bindování klávesových zkratek:", e);
    }

    try {
      this.initCloudSync();
    } catch (e) {
      console.warn("[LuminaApp] Chyba při inicializaci cloud sync:", e);
      this.updateSyncUI("idle");
    }

    // 4b. Inicializace autentizace (Supabase Auth) před obnovením relace a synchronizací s cloudem
    let authState = null;
    try {
      authState = await initAuth({
        onAuthChange: (event, session) => {
          this.handleAuthStateChange(event, session);
        },
        onPasswordSetupRequired: (flowType) => {
          this.openPasswordModal(flowType || "invite");
        },
        onAccountSwitch: () => {
          this.resetUserAppState();
        }
      });
    } catch (authErr) {
      console.warn("[LuminaApp] Chyba při inicializaci autentizace:", authErr);
      setAuthVisibilityState(
        (!navigator.onLine && hasOfflinePersistedSession()) ? "authenticated" : "unauthenticated"
      );
    }

    const passwordSetupPending = Boolean(authState?.passwordSetupPending || isPasswordSetupPending() || this._isPasswordOnboarding);
    const authUser = authState?.user || getCurrentUser();
    const canReadOffline = Boolean(!navigator.onLine && (authUser || authState?.offlinePersisted || hasOfflinePersistedSession()));
    this._isOfflinePersistedReading = Boolean(!authUser && canReadOffline);
    this._syncOwnerUserId = authUser?.id || null;
    this.updateAccountUI(authUser);

    if (!authUser && !canReadOffline) {
      this.updateSyncUI(navigator.onLine ? "idle" : "offline");
      this.openLoginModal();
      if (authState?.initialError) {
        this.setAuthError(this.dom.authLoginError, translateAuthError(authState.initialError, "link"));
      }
    } else if (passwordSetupPending) {
      this.updateSyncUI(navigator.onLine ? "idle" : "offline");
    } else {
      this.closeLoginModal();
      if (authUser && navigator.onLine) {
        this.refreshAccountQuota();
      }
    }

    // 5. Okamžité načtení lokálních knih z IndexedDB a vykreslení knihovny (pouze pro potvrzenou relaci)
    let books = [];
    if (authUser || canReadOffline) {
      try {
        books = await storage.getAllBooks();
      } catch (dbErr) {
        console.warn("[LuminaApp] Chyba při načítání knih z IndexedDB:", dbErr);
        books = [];
      }

      try {
        await this.renderLibrary();
      } catch (renderErr) {
        console.error("[LuminaApp] Chyba při renderLibrary:", renderErr);
      }
    } else {
      this.renderBookGrid([]);
    }

    // 6. Asynchronní kontrola a migrace statistik v IndexedDB na pozadí (neblokující)
    try {
      storage.sanitizeCorruptedStats().catch(e => {
        console.warn("[LuminaApp] Chyba při startovní kontrole integrity statistik:", e);
      });
    } catch (_) {}

    // 7. Zkontrolovat naposledy čtenou knihu a obnovit stav čtení při znovunačtení (pouze při potvrzeném přihlášení nebo offline session)
    try {
      const lastBookId = storage.getLastActiveBookId();
      const activeView = localStorage.getItem("lumina_active_view");
      if (!passwordSetupPending && (authUser || canReadOffline) && lastBookId && books && books.some(b => b.id === lastBookId)) {
        if (activeView === "reader") {
          const hasLocalFile = await storage.hasBookFile(lastBookId);
          if (hasLocalFile) {
            await this.openBook(lastBookId, { isAutoRestore: true });
          } else {
            localStorage.setItem("lumina_active_view", "library");
          }
        }
      }
    } catch (restoreErr) {
      console.warn("[LuminaApp] Chyba při obnovení rozečtené knihy:", restoreErr);
    }

    // 8. Bezpečná a tichá asynchronní synchronizace metadat s cloudem v pozadí (pouze po potvrzení přihlášeného uživatele)
    try {
      setTimeout(() => {
        try {
          if (!isPasswordSetupPending() && !this._isPasswordOnboarding && this.isAuthenticatedSession() && supabaseSync && typeof supabaseSync.isOnline === "function" && supabaseSync.isOnline()) {
            this.triggerInitialCloudSync(books);
          } else {
            this.updateSyncUI(navigator.onLine ? "idle" : "offline");
          }
        } catch (_) {
          this.updateSyncUI("idle");
        }
      }, 600);
    } catch (_) {}

    this._isAppReady = true;
    requestAnimationFrame(() => {
      this.syncAllSegmentedBubbles(true);
    });
  }

  setupEventListeners() {
    this.bindEvents();
    this.initSegmentedBubbles();
    this.initLiquidGlassSliders();
    this.updateRulerFollowModeUI();
    try {
      const handleTouchCapChange = () => {
        this.updateRulerFollowModeUI();
        this.syncAllSegmentedBubbles(true);
      };
      ["(pointer: coarse)", "(any-pointer: coarse)"].forEach((mqQuery) => {
        const mq = window.matchMedia?.(mqQuery);
        if (!mq) return;
        if (typeof mq.addEventListener === "function") {
          mq.addEventListener("change", handleTouchCapChange);
        } else if (typeof mq.addListener === "function") {
          mq.addListener(handleTouchCapChange);
        }
      });
    } catch (_) {}
    // Automatická synchronizace grafické výplně tekutého skla pro všechny posuvníky (capture zachytí i prvky se stopPropagation)
    document.addEventListener("input", (e) => {
      if (e.target && e.target.type === "range") {
        this.updateRangeFill(e.target);
      }
    }, { capture: true, passive: true });

    // Interakční stavy Liquid Glass posuvníků (aktivní elastické roztažení + skleněná lupa na dotek / kliknutí)
    const activateSlider = (slider) => {
      if (!slider) return;
      slider.classList.add("is-active");
      const wrap = slider.closest(".lq-slider-wrap");
      if (wrap) wrap.classList.add("is-active");
      this.updateRangeFill(slider);
    };

    const clearActiveSliders = () => {
      document.querySelectorAll('input[type="range"].is-active').forEach(sl => {
        sl.classList.remove("is-active");
      });
      document.querySelectorAll('.lq-slider-wrap.is-active').forEach(wrap => {
        wrap.classList.remove("is-active");
      });
    };

    document.addEventListener("pointerdown", (e) => {
      const slider = e.target && e.target.closest && e.target.closest('input[type="range"]');
      if (slider) {
        activateSlider(slider);
      }
    }, { capture: true, passive: true });

    document.addEventListener("pointerup", clearActiveSliders, { capture: true, passive: true });
    document.addEventListener("pointercancel", clearActiveSliders, { capture: true, passive: true });
    window.addEventListener("blur", clearActiveSliders);
    this.syncAllRangeFills();
  }

  cacheDom() {
    this.dom = {
      // Pohledy
      viewLibrary: document.getElementById("view-library"),
      viewReader: document.getElementById("view-reader"),

      // Knihovna
      bookGrid: document.getElementById("book-grid"),
      emptyLibrary: document.getElementById("empty-library"),
      fileInput: document.getElementById("file-input"),
      dropZone: document.getElementById("drop-zone"),
      btnUpload: document.getElementById("btn-upload"),
      btnToggleSettingsLib: document.getElementById("btn-toggle-settings-lib"),
      btnToggleStatsLib: document.getElementById("btn-toggle-stats-lib"),
      btnCloudSync: document.getElementById("btn-cloud-sync"),
      syncStatusText: document.getElementById("sync-status-text"),
      syncStatusMobileText: document.getElementById("sync-status-mobile-text"),
      syncStatusDot: document.getElementById("sync-status-dot"),
      drawerBackdrop: document.getElementById("drawer-backdrop"),
      versionBadge: document.getElementById("app-version-badge"),

      // Stránkovaná čtečka
      readerHeader: document.getElementById("reader-header"),
      readerContent: document.getElementById("reader-content"),
      pagedViewport: document.getElementById("paged-viewport"),
      pagedStage: document.getElementById("paged-stage"),
      pagedFooterBar: document.getElementById("paged-footer-bar"),
      btnPagePrev: document.getElementById("btn-page-prev"),
      btnPageNext: document.getElementById("btn-page-next"),
      pageCounterText: document.getElementById("chapter-page-counter") || document.getElementById("page-counter-text"),
      chapterPageCounter: document.getElementById("chapter-page-counter"),
      bookPageCounter: document.getElementById("book-page-counter"),
      pagedChapterName: document.getElementById("paged-chapter-name") || document.getElementById("header-chapter-title"),
      zoneTouchPrev: document.getElementById("zone-touch-prev"),
      zoneTouchNext: document.getElementById("zone-touch-next"),
      bookTitleEl: document.getElementById("header-book-title"),
      chapterTitleEl: document.getElementById("header-chapter-title"),
      wpmBadge: document.getElementById("wpm-badge"),
      etrBadge: document.getElementById("etr-badge"),
      progressBar: document.getElementById("reading-progress-bar"),
      progressText: document.getElementById("reading-progress-text"),

      // Spodní lišta a posuvník (Scrubber)
      readingScrubber: document.getElementById("reading-scrubber"),
      scrubberTrack: document.getElementById("scrubber-track"),
      scrubberProgressFill: document.getElementById("scrubber-progress-fill"),
      scrubberThumb: document.getElementById("scrubber-thumb"),
      scrubberTooltip: document.getElementById("scrubber-tooltip"),
      scrubberChapterTicks: document.getElementById("scrubber-chapter-ticks"),
      footerTitleText: document.getElementById("footer-title-text"),
      footerEtrText: document.getElementById("footer-etr-text"),
      footerEtrSeparator: document.getElementById("footer-etr-separator"),
      
      // Navigace ve čtečce a spodní lišta (nové rozložení)
      footerRemainingChapter: document.getElementById("footer-remaining-chapter"),
      footerScrubberSlot: document.getElementById("footer-scrubber-slot"),
      footerBookPages: document.getElementById("footer-book-pages"),
      footerActionsGroup: document.getElementById("footer-actions-group"),
      rulerToggleBtn: document.getElementById("ruler-toggle-btn") || document.getElementById("ruler-split-pill"),
      rulerSplitPill: document.getElementById("ruler-toggle-btn") || document.getElementById("ruler-split-pill"),
      btnReaderMenuFab: document.getElementById("btn-reader-menu-fab"),
      readerFloatingDock: document.getElementById("reader-floating-dock"),
      btnMenuSettings: document.getElementById("btn-menu-settings"),
      btnMenuStats: document.getElementById("btn-menu-stats"),
      btnMenuToc: document.getElementById("btn-menu-toc"),
      pillScrubberContainer: document.getElementById("pill-scrubber-container"),
      pillScrubberFill: document.getElementById("pill-scrubber-fill"),
      pillScrubberThumb: document.getElementById("pill-scrubber-thumb"),
      pillScrubberChapterTicks: document.getElementById("pill-scrubber-chapter-ticks"),
      pillScrubberLabel: document.getElementById("pill-scrubber-label"),
      pillScrubberPrefix: document.getElementById("pill-scrubber-prefix"),
      pillScrubberSeparator: document.getElementById("pill-scrubber-separator"),
      pillScrubberPercent: document.getElementById("pill-scrubber-percent"),
      pillScrubberTooltip: document.getElementById("pill-scrubber-tooltip"),
      pillScrubberTooltipText: document.getElementById("pill-scrubber-tooltip-text"),
      pillScrubberTooltipHint: document.getElementById("pill-scrubber-tooltip-hint"),
      pillStepperCurrent: document.getElementById("pill-stepper-current"),
      pillStepperTotal: document.getElementById("pill-stepper-total"),
      btnScrubberPrevPage: document.getElementById("btn-scrubber-prev-page"),
      btnScrubberNextPage: document.getElementById("btn-scrubber-next-page"),
      btnScrubberPageJump: document.getElementById("btn-scrubber-page-jump"),
      inputScrubberPageJump: document.getElementById("input-scrubber-page-jump"),
      btnMenuSearch: document.getElementById("btn-menu-search"),
      btnBackToLibrary: document.getElementById("btn-back-library"),
      btnToggleToc: document.getElementById("btn-toggle-toc"),
      btnToggleBookmark: document.getElementById("btn-toggle-bookmark"),
      btnToggleSettings: document.getElementById("btn-toggle-settings"),
      btnToggleStats: document.getElementById("btn-toggle-stats"),
      btnToggleRuler: document.getElementById("btn-toggle-ruler"),

      // Postranní panely a modály
      tocDrawer: document.getElementById("toc-drawer"),
      tocList: document.getElementById("toc-list"),
      btnCloseToc: document.getElementById("btn-close-toc"),
      btnDrawerTabToc: document.getElementById("btn-drawer-tab-toc"),
      btnDrawerTabBookmarks: document.getElementById("btn-drawer-tab-bookmarks"),
      bookmarksCountBadge: document.getElementById("bookmarks-count-badge"),
      bookmarksPanel: document.getElementById("bookmarks-panel"),
      bookmarksList: document.getElementById("bookmarks-list"),
      btnAddBookmarkDrawer: document.getElementById("btn-add-bookmark-drawer"),
      btnAddBookmarkDrawerText: document.getElementById("btn-add-bookmark-drawer-text"),
      settingsDrawer: document.getElementById("settings-drawer"),
      btnCloseSettings: document.getElementById("btn-close-settings"),
      tabBtnFont: document.getElementById("tab-btn-font"),
      tabPaneFont: document.getElementById("tab-pane-font"),
      tabBtnAppearance: document.getElementById("tab-btn-appearance"),
      tabPaneAppearance: document.getElementById("tab-pane-appearance"),
      tabBtnReading: document.getElementById("tab-btn-reading"),
      tabPaneReading: document.getElementById("tab-pane-reading"),
      statsModal: document.getElementById("stats-modal"),
      statsModalBody: document.querySelector("#stats-modal .modal-body"),
      btnCloseStats: document.getElementById("btn-close-stats"),

      // Statistiky elementy
      statTotalTime: document.getElementById("stat-total-time"),
      statAvgWpm: document.getElementById("stat-avg-wpm"),
      statTotalWords: document.getElementById("stat-total-words"),
      statStreak: document.getElementById("stat-streak"),
      dailyChartContainer: document.getElementById("daily-chart-container"),
      wpmChartContainer: document.getElementById("wpm-chart-container"),
      btnExportData: document.getElementById("btn-export-data"),
      btnRecalcStats: document.getElementById("btn-recalc-stats"),
      btnResetStats: document.getElementById("btn-reset-stats"),

      // Ovládací prvky navigace grafů
      btnDailyPrev: document.getElementById("btn-daily-prev"),
      btnDailyNext: document.getElementById("btn-daily-next"),
      dailyRangeBadge: document.getElementById("daily-range-badge"),
      btnWpmPrev: document.getElementById("btn-wpm-prev"),
      btnWpmNext: document.getElementById("btn-wpm-next"),
      wpmRangeBadge: document.getElementById("wpm-range-badge"),

      // Intra-session analytics elementy
      sessionAnalyticsSection: document.getElementById("session-analytics-section"),
      sessionPickerSelect: document.getElementById("session-picker-select"),
      sessionBadgeDuration: document.getElementById("session-badge-duration"),
      sessionBadgePeakWpm: document.getElementById("session-badge-peak-wpm"),
      sessionBadgeAvgWpm: document.getElementById("session-badge-avg-wpm"),
      sessionBadgeWords: document.getElementById("session-badge-words"),
      sessionTimelineChartContainer: document.getElementById("session-timeline-chart-container"),
      sessionHistoryDetails: document.getElementById("session-history-details"),
      sessionHistoryList: document.getElementById("session-history-list"),
      sessionCountBadge: document.getElementById("session-count-badge"),

      // Nastavení elementy
      themeSelects: document.querySelectorAll("[data-theme]"),
      fontDropdownWrapper: document.getElementById("font-dropdown-wrapper"),
      fontDropdownTrigger: document.getElementById("font-dropdown-trigger"),
      fontDropdownCurrent: document.getElementById("font-dropdown-current"),
      fontDropdownMenu: document.getElementById("font-dropdown-menu"),
      fontSelects: document.querySelectorAll(".font-dropdown-item[data-font]"),
      settingFastReading: document.getElementById("setting-fast-reading"),
      sliderFontSize: document.getElementById("slider-font-size"),
      valFontSize: document.getElementById("val-font-size"),
      sliderPageMargin: document.getElementById("slider-page-margin"),
      valPageMargin: document.getElementById("val-page-margin"),
      columnSelects: document.querySelectorAll("[data-columns]"),
      sliderLineHeight: document.getElementById("slider-line-height"),
      valLineHeight: document.getElementById("val-line-height"),
      sliderLetterSpacing: document.getElementById("slider-letter-spacing"),
      valLetterSpacing: document.getElementById("val-letter-spacing"),
      sliderWordSpacing: document.getElementById("slider-word-spacing"),
      valWordSpacing: document.getElementById("val-word-spacing"),
      sliderContentWidth: document.getElementById("slider-content-width"),
      valContentWidth: document.getElementById("val-content-width"),
      btnAlignLeft: document.getElementById("btn-align-left"),
      btnAlignJustify: document.getElementById("btn-align-justify"),

      // Pravítko nastavení
      rulerToggle: document.getElementById("ruler-toggle-setting"),
      rulerSnapSetting: document.getElementById("setting-ruler-snap") || document.getElementById("ruler-snap-setting"),
      rulerWordTrackingSetting: document.getElementById("ruler-word-tracking-setting"),
      settingPencilFlick: document.getElementById("setting-pencil-flick"),
      rulerAutoHeightSetting: document.getElementById("ruler-auto-height-setting"),
      settingRulerHeightContainer: document.getElementById("setting-ruler-height-container"),
      rulerModeSelects: document.querySelectorAll("#settings-drawer [data-ruler-mode], #settings-drawer [data-ruler-style]"),
      rulerColorSelects: document.querySelectorAll("#settings-drawer [data-ruler-color]"),
      drawerFocusButtons: document.querySelectorAll("#settings-drawer [data-ruler-focus]"),
      sliderRulerHeight: document.getElementById("slider-ruler-height"),
      valRulerHeight: document.getElementById("val-ruler-height"),
      sliderRulerOpacity: document.getElementById("slider-ruler-opacity"),
      valRulerOpacity: document.getElementById("val-ruler-opacity"),
      sliderRulerLineIntensity: document.getElementById("slider-ruler-line-intensity"),
      valRulerLineIntensity: document.getElementById("val-ruler-line-intensity"),
      sliderRulerWordIntensity: document.getElementById("slider-ruler-word-intensity"),
      valRulerWordIntensity: document.getElementById("val-ruler-word-intensity"),
      rulerFollowSelect: document.getElementById("ruler-follow-select"),
      rulerFollowButtons: document.querySelectorAll("[data-ruler-follow]"),

      // Rychlé nastavení pravítka v záhlaví (popover)
      rulerBtnGroup: document.getElementById("ruler-btn-group"),
      btnRulerQuickMenu: document.getElementById("btn-ruler-quick-menu"),
      rulerQuickPopover: document.getElementById("ruler-quick-popover"),
      popoverModeLine: document.getElementById("popover-mode-line"),
      popoverModeWord: document.getElementById("popover-mode-word"),
      popoverStyleButtons: document.querySelectorAll("#ruler-quick-popover [data-ruler-style]"),
      popoverFocusButtons: document.querySelectorAll("#ruler-quick-popover [data-ruler-focus]"),
      popoverColorButtons: document.querySelectorAll("#ruler-quick-popover [data-ruler-color]"),
      popoverRulerSnapToggle: document.getElementById("popover-ruler-snap") || document.getElementById("popover-ruler-snap-toggle"),
      popoverRulerAutoHeightToggle: document.getElementById("popover-ruler-auto-height-toggle"),
      popoverSettingRulerHeightContainer: document.getElementById("popover-setting-ruler-height-container"),
      popoverSliderRulerHeight: document.getElementById("popover-slider-ruler-height"),
      popoverValRulerHeight: document.getElementById("popover-val-ruler-height"),
      popoverSliderRulerOpacity: document.getElementById("popover-slider-ruler-opacity"),
      popoverValRulerOpacity: document.getElementById("popover-val-ruler-opacity"),
      popoverSliderRulerLineIntensity: document.getElementById("popover-slider-ruler-line-intensity"),
      popoverValRulerLineIntensity: document.getElementById("popover-val-ruler-line-intensity"),
      popoverSliderRulerWordIntensity: document.getElementById("popover-slider-ruler-word-intensity"),
      popoverValRulerWordIntensity: document.getElementById("popover-val-ruler-word-intensity"),
      popoverRulerFollowSelect: document.getElementById("popover-ruler-follow-select"),

      // Sekce pravítka pro kontextovou viditelnost
      popoverFollowSection: document.getElementById("popover-follow-section"),
      settingsFollowSection: document.getElementById("settings-follow-section"),
      popoverSnapLinesSection: document.getElementById("popover-snap-lines-section"),
      drawerSnapLinesSection: document.getElementById("drawer-snap-lines-section"),
      popoverRulerModeSection: document.getElementById("popover-ruler-mode-section"),
      drawerWordTrackingSection: document.getElementById("drawer-word-tracking-section"),
      popoverModeSegmented: document.getElementById("popover-mode-segmented"),
      popoverRulerColorSection: document.getElementById("popover-ruler-color-section"),
      popoverRulerOpacitySection: document.getElementById("popover-ruler-opacity-section"),
      popoverRulerLineIntensitySection: document.getElementById("popover-ruler-line-intensity-section"),
      popoverRulerWordIntensitySection: document.getElementById("popover-ruler-word-intensity-section"),
      drawerRulerColorSection: document.getElementById("drawer-ruler-color-section"),
      drawerRulerOpacitySection: document.getElementById("drawer-ruler-opacity-section"),
      drawerRulerLineIntensitySection: document.getElementById("drawer-ruler-line-intensity-section"),
      drawerRulerWordIntensitySection: document.getElementById("drawer-ruler-word-intensity-section"),

      // Kalibrace pravítka pro PDF (popover & drawer)
      popoverPdfRulerSection: document.getElementById("popover-pdf-ruler-section"),
      popoverPdfAutoHeight: document.getElementById("popover-pdf-auto-height"),
      popoverPdfAutoHeightRow: document.getElementById("popover-pdf-auto-height-row"),
      popoverPdfHeightContainer: document.getElementById("popover-pdf-height-container"),
      popoverSliderPdfHeight: document.getElementById("popover-slider-pdf-height"),
      popoverValPdfHeight: document.getElementById("popover-val-pdf-height"),
      drawerPdfRulerSection: document.getElementById("drawer-pdf-ruler-section"),
      settingPdfAutoHeight: document.getElementById("setting-pdf-auto-height"),
      drawerPdfAutoHeightRow: document.getElementById("drawer-pdf-auto-height-row"),
      drawerPdfHeightContainer: document.getElementById("drawer-pdf-height-container"),
      sliderPdfRulerHeight: document.getElementById("slider-pdf-ruler-height"),
      valPdfRulerHeight: document.getElementById("val-pdf-ruler-height"),

      settingShowFooter: document.getElementById("setting-show-footer"),
      settingLiquidGlass: document.getElementById("setting-liquid-glass"),
      settingParchmentTexture: document.getElementById("setting-parchment-texture"),
      readingModeControl: document.getElementById("reading-mode-control"),
      readingModeSelects: document.querySelectorAll("[data-reading-mode]"),

      // Vyhledávání v knize
      btnToggleSearch: document.getElementById("btn-toggle-search"),
      searchDrawer: document.getElementById("search-drawer"),
      btnCloseSearch: document.getElementById("btn-close-search"),
      inputBookSearch: document.getElementById("input-book-search"),
      btnClearSearch: document.getElementById("btn-clear-search"),
      searchResultsInfo: document.getElementById("search-results-info"),
      searchResultsList: document.getElementById("search-results-list"),

      // Účet a autentizace
      accountMenuWrapper: document.getElementById("account-menu-wrapper"),
      btnAccountMenu: document.getElementById("btn-account-menu"),
      accountAvatarBadge: document.getElementById("account-avatar-badge"),
      accountBtnLabel: document.getElementById("account-btn-label"),
      accountPopover: document.getElementById("account-popover"),
      accountUserEmail: document.getElementById("account-user-email"),
      accountQuotaText: document.getElementById("account-quota-text"),
      accountQuotaBar: document.getElementById("account-quota-bar"),
      accountQuotaFill: document.getElementById("account-quota-fill"),
      btnAccountChangePassword: document.getElementById("btn-account-change-password"),
      btnAccountSignOut: document.getElementById("btn-account-sign-out"),
      authScreen: document.getElementById("auth-screen"),
      authLoginForm: document.getElementById("auth-login-form"),
      authLoginEmail: document.getElementById("auth-login-email"),
      authLoginPassword: document.getElementById("auth-login-password"),
      authLoginError: document.getElementById("auth-login-error"),
      authLoginSubmit: document.getElementById("auth-login-submit"),
      authPasswordModal: document.getElementById("auth-password-modal"),
      authPasswordTitle: document.getElementById("auth-password-title"),
      authPasswordSubtitle: document.getElementById("auth-password-subtitle"),
      btnClosePasswordModal: document.getElementById("btn-close-password-modal"),
      btnCancelPasswordModal: document.getElementById("btn-cancel-password-modal"),
      authPasswordForm: document.getElementById("auth-password-form"),
      authNewPassword: document.getElementById("auth-new-password"),
      authConfirmPassword: document.getElementById("auth-confirm-password"),
      authPasswordError: document.getElementById("auth-password-error"),
      authPasswordSubmit: document.getElementById("auth-password-submit"),

      // Notifikace / Toast
      toast: document.getElementById("toast-notification")
    };
  }

  isTouchCapableDevice() {
    return isTouchCapableDevice();
  }

  isInteractiveOrUiElement(target) {
    if (!target || !target.closest) return false;
    return !!target.closest(
      'header, nav, footer, .paged-footer-bar, .reading-scrubber, .modal, .modal-content, .settings-modal, .stats-modal, .dropdown, .font-dropdown-menu, button, input, select, textarea, [role="button"], [role="dialog"], [role="slider"], .drawer-panel, .drawer-backdrop, .modal-overlay, .ruler-quick-popover, .ruler-btn-group, #ruler-toggle-btn, #ruler-split-pill, .split-pill-btn, #btn-toggle-ruler, #btn-ruler-quick-menu, #btn-reader-menu-fab, #reader-floating-dock, .reader-floating-dock, .dock-action-row, .dock-action-btn, #footer-remaining-chapter, #footer-book-pages, .footer-actions-group, .account-menu-wrapper, .account-popover, .auth-modal-overlay, #auth-screen, .auth-screen, .auth-card'
    );
  }

  isAnyModalOrMenuOpen() {
    if (document.documentElement.getAttribute("data-auth-state") !== "authenticated") return true;
    if (this.dom.authPasswordModal?.classList.contains("open")) return true;
    if (this.dom.accountPopover && !this.dom.accountPopover.classList.contains("is-hidden")) return true;
    if (this.dom.settingsDrawer?.classList.contains("open")) return true;
    if (this.dom.tocDrawer?.classList.contains("open")) return true;
    if (this.dom.searchDrawer?.classList.contains("open")) return true;
    if (this.dom.statsModal?.classList.contains("open")) return true;
    if (this.dom.rulerQuickPopover && !this.dom.rulerQuickPopover.classList.contains("is-hidden")) return true;
    if (this.dom.readerFloatingDock && !this.dom.readerFloatingDock.classList.contains("is-hidden")) return true;
    return false;
  }

  isUiOrOverlayEvent(e) {
    if (this.isAnyModalOrMenuOpen()) return true;
    const target = e?.target || (e?.touches && e.touches[0]?.target) || (e?.changedTouches && e.changedTouches[0]?.target);
    return this.isInteractiveOrUiElement(target);
  }

  initRuler() {
    this.ruler = new ReadingRuler(this.dom.pagedStage, this);
    this.ruler.app = this;
    this.ruler.readingMode = this.readingMode;

    if (typeof tracker !== "undefined") {
      tracker.app = this;
    }

    const initialModeType = this.settings?.ruler?.rulerModeType || (this.settings?.ruler?.wordTracking ? "word" : "line");
    this.ruler.setRulerMode(initialModeType);

    this.ruler.onStateChange = (enabled, mode) => {
      if (typeof tracker !== "undefined" && tracker.setRulerState) {
        tracker.setRulerState(enabled, mode);
      }
    };

    if (typeof tracker !== "undefined" && tracker.setRulerState) {
      tracker.setRulerState(this.ruler.enabled, initialModeType);
    }

    // Kontinuální akreditace slov při posunu pravítka po řádcích a slovech s deduplikací a high-water markem
    this.wordsCreditedOnCurrentPage = 0;
    this.ruler.onProgress = (type, count, context = null) => {
      if (count > 0 && typeof tracker !== "undefined") {
        let creditedWords = 0;
        if (type === "line") {
          creditedWords = tracker.recordLineCompleted(count, context);
        } else if (type === "word") {
          creditedWords = tracker.recordWordByWord(count, context);
        } else {
          creditedWords = tracker.attributeWords(count, context);
        }
        if (creditedWords > 0) {
          this.wordsCreditedOnCurrentPage = (this.wordsCreditedOnCurrentPage || 0) + creditedWords;
        }
      }
    };

    // Callback pro ruler.js: vrátí true pokud je otevřen jakýkoliv panel/zásuvka,
    // aby ruler neinterferoval s kliknutím na backdrop (zavření panelu).
    this.ruler.isAnyDrawerOpen = () => this.isAnyModalOrMenuOpen();

    // Automatický přechod na další/předchozí stránku při překročení hranice textu pravítkem
    this.ruler.onBoundary = (dir) => {
      if (this.isVerticalReadingMode()) return;
      if (this.isAnyModalOrMenuOpen()) return;
      if (dir > 0) {
        this.nextPage();
      } else if (dir < 0) {
        this.prevPage();
      }
    };

    // Horizontální přejetí (swipe) zachycené pravítkem
    this.ruler.onSwipe = (dir) => {
      const now = Date.now();
      this.lastSwipeTime = now;
      this.lastSwipeHandledTime = now;
      if (this.ruler) {
        this.ruler.lastSwipeTime = now;
        this.ruler.lastSwipeHandledTime = now;
        this.ruler.lastTouchEndTime = now;
        this.ruler.isTouchActive = false;
        this.ruler.isTouchSwiping = false;
        this.ruler.isSwipePageTransition = true;
        this.ruler._postTransitionAnchorLineIndex = dir > 0 ? 0 : -1;
        this.ruler.cancelHold(false);
        this.ruler.isHoldTriggered = false;
        this.ruler.isDraggingRuler = false;
        this.ruler.flickResyncTopLine = true;
        this.ruler.isLineLocked = true;
        this.ruler.suppressLineAdvancement = true;
        if (this.ruler.pointerRafId) {
          cancelAnimationFrame(this.ruler.pointerRafId);
          this.ruler.pointerRafId = null;
        }
        this.ruler.rafPointerPending = false;
        this.ruler.pendingPointerX = null;
        this.ruler.pendingPointerY = null;
        this.ruler.pendingPointerType = null;
        this.ruler.lockAdvancement(200, dir > 0 ? 1 : -1);
      }
      if (this.isVerticalReadingMode()) return;
      if (this.isAnyModalOrMenuOpen()) return;
      if (dir > 0) {
        this.nextPage();
      } else if (dir < 0) {
        this.prevPage();
      }
    };

    // Rychlé švihnutí stylusu (Apple Pencil Flick Gesture) pro okamžité otočení strany
    this.ruler.onPenFlick = (dir) => {
      const now = Date.now();
      this.lastSwipeTime = now;
      this.lastSwipeHandledTime = now;
      if (this.ruler) {
        this.ruler.lastSwipeTime = now;
        this.ruler.lastSwipeHandledTime = now;
        this.ruler.isTouchSwiping = false;
        this.ruler.isSwipePageTransition = true;
        this.ruler._postTransitionAnchorLineIndex = dir > 0 ? 0 : -1;
        this.ruler.flickResyncTopLine = true;
        this.ruler.isLineLocked = true;
        this.ruler.suppressLineAdvancement = true;
        if (this.ruler.pointerRafId) {
          cancelAnimationFrame(this.ruler.pointerRafId);
          this.ruler.pointerRafId = null;
        }
        this.ruler.rafPointerPending = false;
        this.ruler.pendingPointerX = null;
        this.ruler.pendingPointerY = null;
        this.ruler.pendingPointerType = null;
        this.ruler.lockAdvancement(200, dir > 0 ? 1 : -1);
      }
      if (this.isVerticalReadingMode()) return;
      if (this.isAnyModalOrMenuOpen()) return;
      if (dir > 0) {
        this.nextPage();
      } else if (dir < 0) {
        this.prevPage();
      }
    };
    this.ruler.setPenFlickEnabled(this.settings.pencilFlickNavigation !== false);

    const isInReader = this.dom.viewReader ? !this.dom.viewReader.classList.contains("is-hidden") : true;
    const showRuler = this.settings.showRulerButton !== false;
    const rulerStyle = this.settings.ruler.style || this.settings.ruler.mode || "highlight";
    let rulerFocus = this.settings.ruler.focusMode || "off";
    if (rulerFocus === "above") rulerFocus = "up";
    if (rulerFocus === "below") rulerFocus = "down";
    const isBothOff = (rulerStyle === "off" && rulerFocus === "off");
    if (isBothOff) {
      this.settings.ruler.enabled = false;
    }
    this.ruler.setStyle(rulerStyle);
    this.ruler.setFocusMode(rulerFocus);
    if (rulerStyle !== "off") {
      this.settings.ruler.lastActiveStyle = rulerStyle;
      this.ruler.lastActiveStyle = rulerStyle;
    }
    if (rulerFocus !== "off") {
      this.settings.ruler.lastActiveFocus = rulerFocus;
      this.ruler.lastActiveFocus = rulerFocus;
    }
    if (!isBothOff) {
      this.settings.ruler.lastActiveCombination = { style: rulerStyle, focusMode: rulerFocus };
      this.ruler.lastActiveCombination = { style: rulerStyle, focusMode: rulerFocus };
    }
    this.ruler.setEnabled(isInReader && showRuler && this.settings.ruler.enabled && !isBothOff);
    this.ruler.setColor(this.settings.ruler.color);
    this.ruler.setHeight(this.settings.ruler.height);
    this.ruler.setAutoHeight(true);
    const pdfAutoEnabled = typeof storage.getSetting === "function"
      ? storage.getSetting("rulerPdfAutoHeight", true)
      : (this.settings.ruler.pdfAutoHeight !== false);
    this.settings.ruler.pdfAutoHeight = pdfAutoEnabled;
    this.ruler.setPdfAutoHeight(pdfAutoEnabled);
    const snapEnabled = typeof storage.getSetting === "function" ? storage.getSetting("rulerSnapToLines", true) : (this.settings.ruler.snapToLines !== false);
    this.settings.ruler.snapToLines = snapEnabled;
    this.ruler.setSnapToLines(snapEnabled);
    const rulerModeType = this.settings.ruler.rulerModeType || (this.settings.ruler.wordTracking ? "word" : "line");
    this.ruler.setRulerMode(rulerModeType);
    if (typeof tracker !== "undefined" && tracker.setRulerState) {
      tracker.setRulerState(this.ruler.enabled, rulerModeType);
    }
    this.ruler.setDimOpacity(this.settings.ruler.dimOpacity);
    this.ruler.setLineIntensity(this.settings.ruler.lineIntensity ?? 40);
    this.ruler.setWordIntensity(this.settings.ruler.wordIntensity ?? 55);
    this.ruler.setFollowMode(this.settings.ruler.followMode);

    this.updateRulerToggleButtonUI();
    this.updateTouchZonesUI();
    this.updateRulerSettingsVisibility(rulerStyle, rulerFocus, this.isPdfMode);
  }

  setSwitchState(el, checked) {
    if (!el) return;
    const isChecked = !!checked;
    const wasChecked = el.classList.contains("is-checked") || el.getAttribute("aria-checked") === "true";
    el.checked = isChecked;
    el.setAttribute("aria-checked", String(isChecked));
    el.classList.toggle("is-checked", isChecked);
    el.classList.toggle("active", isChecked);

    if (this._isAppReady && wasChecked !== isChecked) {
      el.classList.remove("is-morphing", "morph-to-on", "morph-to-off");
      void el.offsetWidth;
      el.classList.add("is-morphing", isChecked ? "morph-to-on" : "morph-to-off");
      clearTimeout(el._morphTimer);
      el._morphTimer = setTimeout(() => {
        el.classList.remove("is-morphing", "morph-to-on", "morph-to-off");
      }, 380);
    }
  }

  syncAllSegmentedBubbles(immediate = false) {
    const containers = document.querySelectorAll(".popover-styles-grid, .popover-segmented-control");
    containers.forEach((container) => {
      let bubble = container.querySelector(".segmented-bubble");
      if (!bubble) {
        bubble = document.createElement("span");
        bubble.className = "segmented-bubble";
        bubble.setAttribute("aria-hidden", "true");
        container.prepend(bubble);
      }
      const activeBtn = container.querySelector(
        ".popover-style-btn.active:not(.is-hidden):not([disabled]), .segment-btn.active:not(.is-hidden):not([disabled])"
      );
      if (!activeBtn || container.offsetParent === null || activeBtn.offsetParent === null) {
        return;
      }
      const left = activeBtn.offsetLeft;
      const width = activeBtn.offsetWidth;
      if (width === 0) return;

      if (immediate) {
        const prevTransition = bubble.style.transition;
        bubble.style.transition = "none";
        bubble.style.transform = `translate3d(${left}px, 0, 0)`;
        bubble.style.width = `${width}px`;
        bubble.style.opacity = "1";
        void bubble.offsetWidth;
        bubble.style.transition = prevTransition;
      } else {
        bubble.style.transform = `translate3d(${left}px, 0, 0)`;
        bubble.style.width = `${width}px`;
        bubble.style.opacity = "1";
      }
    });
  }

  initSegmentedBubbles() {
    const containers = document.querySelectorAll(".popover-styles-grid, .popover-segmented-control");
    if (window.MutationObserver) {
      const observer = new MutationObserver((mutations) => {
        let shouldUpdate = false;
        for (const m of mutations) {
          if (m.type === "attributes" && m.attributeName === "class") {
            shouldUpdate = true;
            break;
          }
        }
        if (shouldUpdate) {
          this.syncAllSegmentedBubbles(false);
        }
      });
      containers.forEach((c) => {
        observer.observe(c, { attributes: true, attributeFilter: ["class"], subtree: true });
      });
    }
    const handleViewportChange = () => {
      this.syncRulerPopoverPlacement();
      this.syncAllSegmentedBubbles(true);
      requestAnimationFrame(() => {
        this.syncAllSegmentedBubbles(true);
      });
    };
    window.addEventListener("resize", handleViewportChange, { passive: true });
    window.addEventListener("orientationchange", handleViewportChange, { passive: true });
  }

  /**
   * Na mobilních obrazovkách (<= 680px) odpojí #ruler-quick-popover od úzkého kontejneru
   * pilulky v patičce do document.body, aby position: fixed vždy vycházel přímo z viewportu.
   * Na desktopu a širších tabletech jej vrací zpět do původního rodiče.
   */
  syncRulerPopoverPlacement() {
    const popover = this.dom?.rulerQuickPopover;
    if (!popover) return;
    if (!this._rulerPopoverOriginParent && popover.parentElement && popover.parentElement !== document.body) {
      this._rulerPopoverOriginParent = popover.parentElement;
    }
    const isMobile = window.matchMedia && window.matchMedia("(max-width: 680px)").matches;
    if (isMobile) {
      if (popover.parentElement !== document.body) {
        document.body.appendChild(popover);
      }
    } else if (this._rulerPopoverOriginParent && popover.parentElement !== this._rulerPopoverOriginParent) {
      this._rulerPopoverOriginParent.appendChild(popover);
    }
  }

  initLiquidGlassSliders() {
    const valueIdMap = {
      "slider-font-size": "val-font-size",
      "slider-line-height": "val-line-height",
      "slider-letter-spacing": "val-letter-spacing",
      "slider-word-spacing": "val-word-spacing",
      "slider-page-margin": "val-page-margin",
      "slider-ruler-opacity": "val-ruler-opacity",
      "slider-ruler-line-intensity": "val-ruler-line-intensity",
      "slider-ruler-word-intensity": "val-ruler-word-intensity",
      "slider-pdf-ruler-height": "val-pdf-ruler-height",
      "popover-slider-ruler-opacity": "popover-val-ruler-opacity",
      "popover-slider-ruler-line-intensity": "popover-val-ruler-line-intensity",
      "popover-slider-ruler-word-intensity": "popover-val-ruler-word-intensity",
      "popover-slider-pdf-height": "popover-val-pdf-height"
    };

    document.querySelectorAll('input[type="range"].slider-input').forEach((input) => {
      if (!input.closest(".lq-slider-wrap")) {
        const wrap = document.createElement("div");
        wrap.className = "lq-slider-wrap";

        const track = document.createElement("div");
        track.className = "lq-slider-track";
        track.setAttribute("aria-hidden", "true");

        const fill = document.createElement("div");
        fill.className = "lq-slider-fill";
        track.appendChild(fill);

        const lens = document.createElement("span");
        lens.className = "lq-slider-lens";
        lens.setAttribute("aria-hidden", "true");

        const badge = document.createElement("span");
        badge.className = "lq-slider-value-badge";
        badge.setAttribute("aria-hidden", "true");

        input.parentNode.insertBefore(wrap, input);
        wrap.appendChild(track);
        wrap.appendChild(lens);
        wrap.appendChild(badge);
        wrap.appendChild(input);
      }

      if (!input.dataset.lqValueTarget && valueIdMap[input.id]) {
        input.dataset.lqValueTarget = valueIdMap[input.id];
      }

      if (!input.dataset.lqSliderBound) {
        input.dataset.lqSliderBound = "1";
        let keyTimer = null;
        input.addEventListener("keydown", (e) => {
          if (["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End", "PageUp", "PageDown"].includes(e.key)) {
            const wrap = input.closest(".lq-slider-wrap");
            input.classList.add("is-active");
            if (wrap) wrap.classList.add("is-active");
            clearTimeout(keyTimer);
            keyTimer = setTimeout(() => {
              input.classList.remove("is-active");
              if (wrap) wrap.classList.remove("is-active");
            }, 700);
          }
        });
        input.addEventListener("input", () => {
          this.updateRangeFill(input);
        }, { passive: true });
        input.addEventListener("blur", () => {
          const wrap = input.closest(".lq-slider-wrap");
          input.classList.remove("is-active");
          if (wrap) wrap.classList.remove("is-active");
        });
      }
    });
  }

  getSliderDisplayValue(input) {
    if (!input) return "";
    const num = parseFloat(input.value);
    if (!Number.isNaN(num)) {
      switch (input.id) {
        case "slider-font-size":
        case "slider-letter-spacing":
        case "slider-word-spacing":
          return `${num}px`;
        case "slider-line-height":
          return num.toFixed(1);
        case "slider-page-margin":
        case "slider-ruler-opacity":
        case "popover-slider-ruler-opacity":
        case "slider-ruler-line-intensity":
        case "popover-slider-ruler-line-intensity":
        case "slider-ruler-word-intensity":
        case "popover-slider-ruler-word-intensity":
          return `${Math.round(num)}%`;
        case "slider-pdf-ruler-height":
        case "popover-slider-pdf-height":
          return `${Math.round(num)} px`;
      }
    }
    const targetId = input.dataset?.lqValueTarget;
    if (targetId) {
      const targetEl = document.getElementById(targetId);
      if (targetEl && targetEl.textContent) return targetEl.textContent.trim();
    }
    const container = input.closest(".slider-setting, .popover-section");
    if (container) {
      const valEl = container.querySelector('.popover-val-badge, .slider-label span:last-child');
      if (valEl && valEl.textContent) return valEl.textContent.trim();
    }
    return String(input.value ?? "");
  }

  updateRangeFill(input) {
    if (!input || input.type !== "range") return;
    const min = parseFloat(input.min !== "" ? input.min : "0");
    const max = parseFloat(input.max !== "" ? input.max : "100");
    const val = parseFloat(input.value !== "" ? input.value : "0");
    const range = max - min;
    const ratio = range > 0 ? Math.max(0, Math.min(1, (val - min) / range)) : 0;
    const pct = ratio * 100;
    input.style.setProperty("--slider-fill-pct", `${pct.toFixed(2)}%`);
    input.style.setProperty("--slider-ratio", `${ratio.toFixed(4)}`);

    const wrap = input.closest(".lq-slider-wrap");
    if (wrap) {
      wrap.style.setProperty("--slider-fill-pct", `${pct.toFixed(2)}%`);
      wrap.style.setProperty("--slider-ratio", `${ratio.toFixed(4)}`);
      const badge = wrap.querySelector(".lq-slider-value-badge");
      if (badge) {
        badge.textContent = this.getSliderDisplayValue(input);
      }
    }
  }

  syncAllRangeFills() {
    try {
      document.querySelectorAll('input[type="range"]').forEach(input => {
        this.updateRangeFill(input);
      });
    } catch (_) {}
  }

  resolveEffectiveColumnCount() {
    const mode = this.settings.columnsMode || "auto";
    if (mode === "1") return 1;
    if (mode === "2") return 2;
    return window.innerWidth >= 1100 ? 2 : 1;
  }

  getExactColumnStep() {
    if (this._cachedColumnStep) {
      return this._cachedColumnStep;
    }
    if (!this.dom.pagedStage || !this.dom.readerContent) {
      return { stageWidth: 700, gap: 50, exactStep: 750 };
    }
    const stageRect = this.dom.pagedStage.getBoundingClientRect();
    const stageWidth = stageRect.width;

    const comp = getComputedStyle(this.dom.readerContent);
    const colGap = parseFloat(comp.columnGap);
    const gap = (!isNaN(colGap) && colGap > 0) ? colGap : (this.pageGap || 50);

    const exactStep = stageWidth + gap;
    const result = {
      stageWidth,
      gap,
      exactStep
    };
    if (stageWidth > 0) {
      this._cachedColumnStep = result;
    }
    return result;
  }

  getPageGap() {
    return this.getExactColumnStep().gap;
  }

  applySettings() {
    const preReflowAnchor = (
      !this.isPdfMode &&
      this.currentBook &&
      this.currentParser &&
      !this._isOpeningBook &&
      !this._isRestoringPosition &&
      !this._isLoadingChapter &&
      this.dom.viewReader &&
      !this.dom.viewReader.classList.contains("is-hidden")
    ) ? (this._pendingReflowAnchor || this._currentEpubAnchor || this.captureCurrentEpubAnchor()) : null;

    this._cachedColumnStep = null;
    const s = this.settings;
    document.documentElement.setAttribute("data-theme", s.theme);
    ["theme-light", "theme-warm", "theme-sepia", "theme-espresso", "theme-dark", "theme-oled"].forEach(t => {
      document.documentElement.classList.remove(t);
      document.body.classList.remove(t);
    });
    document.documentElement.classList.add(`theme-${s.theme}`);
    document.body.classList.add(`theme-${s.theme}`);

    if ((s.theme === "dark" || s.theme === "oled" || s.theme === "espresso") && this.isPdfMode && this.pdfLoader) {
      this.pdfLoader.ensureDarkModeImagesExtracted?.();
    }

    document.documentElement.setAttribute("data-font", s.fontFamily);

    document.documentElement.style.setProperty("--reader-font-size", `${s.fontSize}px`);
    document.documentElement.style.setProperty("--reader-line-height", s.lineHeight || 1.6);
    document.documentElement.style.setProperty("--reader-letter-spacing", `${s.letterSpacing ?? 0.75}px`);
    document.documentElement.style.setProperty("--reader-word-spacing", `${s.wordSpacing ?? 2}px`);
    const margin = Number(this.settings.marginPercent ?? 8);
    const stageWidthVw = `${100 - (margin * 2)}vw`;
    document.documentElement.style.setProperty('--reader-stage-width', stageWidthVw);
    const colGapVw = `${(margin * 0.25).toFixed(2)}vw`;
    document.documentElement.style.setProperty("--col-gap", colGapVw);
    document.documentElement.style.setProperty("--reader-max-width", `${s.contentWidth || 720}px`);
    const textAlign = s.textAlign === "left" ? "left" : "justify";
    document.documentElement.style.setProperty("--reader-text-align", textAlign);
    if (this.dom.btnAlignLeft) {
      this.dom.btnAlignLeft.classList.toggle("active", textAlign === "left");
    }
    if (this.dom.btnAlignJustify) {
      this.dom.btnAlignJustify.classList.toggle("active", textAlign === "justify");
    }

    // Rozvržení sloupců
    const effectiveCols = this.resolveEffectiveColumnCount();
    document.documentElement.style.setProperty("--reader-column-count", effectiveCols);
    document.documentElement.classList.toggle("columns-2", effectiveCols === 2);
    if (document.body) {
      document.body.classList.toggle("columns-2", effectiveCols === 2);
    }
    if (this.dom.readerContent) {
      this.dom.readerContent.classList.toggle("columns-2", effectiveCols === 2);
    }
    if (this.dom.columnSelects) {
      const curMode = this.settings.columnsMode || "auto";
      this.dom.columnSelects.forEach(btn => {
        btn.classList.toggle("active", btn.dataset.columns === curMode);
      });
    }

    // Synchronizace formulářů v nastavení
    if (this.dom.sliderFontSize) {
      this.dom.sliderFontSize.value = s.fontSize;
      if (this.dom.valFontSize) this.dom.valFontSize.textContent = `${s.fontSize}px`;
    }
    if (this.dom.sliderLineHeight) {
      const lh = Number(s.lineHeight ?? 1.6);
      this.dom.sliderLineHeight.value = lh;
      if (this.dom.valLineHeight) this.dom.valLineHeight.textContent = lh.toFixed(1);
    }
    if (this.dom.sliderLetterSpacing) {
      const ls = Number(s.letterSpacing ?? 0.75);
      this.dom.sliderLetterSpacing.value = ls;
      if (this.dom.valLetterSpacing) this.dom.valLetterSpacing.textContent = `${ls}px`;
    }
    if (this.dom.sliderWordSpacing) {
      const ws = Number(s.wordSpacing ?? 2);
      this.dom.sliderWordSpacing.value = ws;
      if (this.dom.valWordSpacing) this.dom.valWordSpacing.textContent = `${ws}px`;
    }
    if (this.dom.sliderPageMargin) {
      const marginVal = this.settings.marginPercent ?? 8;
      this.dom.sliderPageMargin.value = marginVal;
      if (this.dom.valPageMargin) this.dom.valPageMargin.textContent = `${marginVal}%`;
    }
    if (this.dom.sliderContentWidth) {
      this.dom.sliderContentWidth.value = s.contentWidth;
      if (this.dom.valContentWidth) this.dom.valContentWidth.textContent = `${s.contentWidth}px`;
    }
    const showRuler = s.showRulerButton !== false;
    this.setSwitchState(this.dom.rulerToggle, showRuler);
    const rulerContainer = this.dom.rulerToggleBtn || this.dom.rulerSplitPill;
    if (rulerContainer && rulerContainer.style) {
      rulerContainer.style.display = showRuler ? "flex" : "none";
      rulerContainer.classList?.toggle?.("is-hidden", !showRuler);
    }
    if (!showRuler && this.ruler?.enabled) {
      this.ruler.setEnabled(false);
      this.settings.ruler.enabled = false;
    }
    const snapEnabled = s.ruler.snapToLines !== false;
    if (this.dom.rulerSnapSetting) this.setSwitchState(this.dom.rulerSnapSetting, snapEnabled);
    if (this.dom.popoverRulerSnapToggle) this.setSwitchState(this.dom.popoverRulerSnapToggle, snapEnabled);
    document.querySelectorAll("#setting-ruler-snap, #ruler-snap-setting, #popover-ruler-snap, #popover-ruler-snap-toggle, [data-ruler-snap='toggle']").forEach(el => this.setSwitchState(el, snapEnabled));
    this.setSwitchState(this.dom.rulerWordTrackingSetting, s.ruler.wordTracking ?? false);
    if (this.dom.settingPencilFlick) this.setSwitchState(this.dom.settingPencilFlick, this.settings.pencilFlickNavigation !== false);
    if (this.dom.rulerAutoHeightSetting) this.setSwitchState(this.dom.rulerAutoHeightSetting, true);
    this.updateRulerHeightUI();
    if (this.dom.sliderRulerOpacity) {
      this.dom.sliderRulerOpacity.value = Math.round(s.ruler.dimOpacity * 100);
      if (this.dom.valRulerOpacity) this.dom.valRulerOpacity.textContent = `${Math.round(s.ruler.dimOpacity * 100)}%`;
    }
    const lineIntensityVal = Number.isFinite(Number(s.ruler?.lineIntensity)) ? Math.max(0, Math.min(100, Math.round(Number(s.ruler.lineIntensity)))) : 40;
    const wordIntensityVal = Number.isFinite(Number(s.ruler?.wordIntensity)) ? Math.max(10, Math.min(100, Math.round(Number(s.ruler.wordIntensity)))) : 55;
    if (this.dom.sliderRulerLineIntensity) {
      this.dom.sliderRulerLineIntensity.value = lineIntensityVal;
      if (this.dom.valRulerLineIntensity) this.dom.valRulerLineIntensity.textContent = `${lineIntensityVal}%`;
    }
    if (this.dom.sliderRulerWordIntensity) {
      this.dom.sliderRulerWordIntensity.value = wordIntensityVal;
      if (this.dom.valRulerWordIntensity) this.dom.valRulerWordIntensity.textContent = `${wordIntensityVal}%`;
    }
    if (!s.ruler) s.ruler = {};
    if (!["mouse", "keyboard", "trackpad"].includes(s.ruler.followMode)) {
      s.ruler.followMode = "mouse";
    }
    if (this.dom.rulerFollowSelect) {
      this.dom.rulerFollowSelect.value = s.ruler.followMode;
    }
    if (this.dom.popoverRulerFollowSelect) {
      this.dom.popoverRulerFollowSelect.value = s.ruler.followMode;
    }
    this.updateRulerFollowModeUI();
    this.setPdfRulerUIVisibility(this.isPdfMode);
    if (this.isPdfMode && this.currentBook?.pdfRulerConfig) {
      this.syncPdfRulerUI(this.currentBook.pdfRulerConfig);
    }
    // Tlačítka témat
    this.dom.themeSelects.forEach(btn => {
      btn.classList.toggle("active", btn.dataset.theme === s.theme);
    });
    // Písma
    const fontLabels = {
      georgia: "Georgia (Serif)",
      merriweather: "Merriweather",
      lora: "Lora",
      inter: "Inter (Sans)",
      atkinson: "Atkinson Hyperlegible",
      verdana: "Verdana",
      arial: "Arial",
      literata: "Literata",
      opendyslexic: "OpenDyslexic",
      "comic-sans": "Comic Sans",
      comicsans: "Comic Sans"
    };
    const activeFont = s.fontFamily || "georgia";
    if (this.dom.fontDropdownCurrent) {
      this.dom.fontDropdownCurrent.textContent = fontLabels[activeFont] || activeFont;
      this.dom.fontDropdownCurrent.style.fontFamily = "var(--font-book)";
    }
    this.dom.fontSelects.forEach(btn => {
      const isSelected = btn.dataset.font === activeFont;
      btn.classList.toggle("active", isSelected);
      btn.setAttribute("aria-selected", isSelected ? "true" : "false");
    });
    if (this.dom.settingFastReading) {
      this.setSwitchState(this.dom.settingFastReading, !!s.fastReading);
    }
    if (this.dom.readerContent && !this.isPdfMode) {
      this.dom.readerContent.classList.toggle("bionic-active", !!s.fastReading);
    }
    // Režimy pravítka
    const activeRulerStyle = s.ruler.style || s.ruler.mode || "highlight";
    let activeRulerFocus = s.ruler.focusMode || "off";
    if (activeRulerFocus === "above") activeRulerFocus = "up";
    if (activeRulerFocus === "below") activeRulerFocus = "down";

    this.dom.rulerModeSelects.forEach(btn => {
      btn.classList.toggle("active", (btn.dataset.rulerMode || btn.dataset.rulerStyle) === activeRulerStyle);
    });
    if (this.dom.popoverStyleButtons) {
      this.dom.popoverStyleButtons.forEach(btn => {
        btn.classList.toggle("active", (btn.dataset.rulerStyle || btn.dataset.rulerMode) === activeRulerStyle);
      });
    }
    document.querySelectorAll("[data-ruler-focus]").forEach(btn => {
      const f = btn.dataset.rulerFocus;
      const normalized = (f === "above" ? "up" : (f === "below" ? "down" : f));
      btn.classList.toggle("active", normalized === activeRulerFocus);
    });
    // Barvy pravítka
    this.dom.rulerColorSelects.forEach(btn => {
      btn.classList.toggle("active", btn.dataset.rulerColor === s.ruler.color);
    });

    // Zobrazení spodní lišty čtečky (postup čtení)
    const showProgressBar = localStorage.getItem('showProgressBar') !== null
      ? localStorage.getItem('showProgressBar') === 'true'
      : true; // MUST default to true for new domains/first visits
    this.settings.showFooterBar = showProgressBar;
    this.settings.showProgressBar = showProgressBar;

    document.body.classList.toggle("show-footer-bar", showProgressBar);
    document.body.classList.toggle("hide-footer-bar", !showProgressBar);
    if (this.dom.settingShowFooter) {
      this.setSwitchState(this.dom.settingShowFooter, showProgressBar);
    }

    // Režim tekutého skla (Liquid Glass UI)
    const isLiquidGlass = !!s.liquidGlassUi;
    document.body.classList.toggle("ui-liquid-glass", isLiquidGlass);
    document.documentElement.classList.toggle("ui-liquid-glass", isLiquidGlass);
    if (!isLiquidGlass) {
      this.closeFontDropdown();
    }
    if (this.dom.settingLiquidGlass) {
      this.setSwitchState(this.dom.settingLiquidGlass, isLiquidGlass);
    }

    // Textura pergamenu
    const hasParchment = !!s.parchmentTexture;
    document.body.classList.toggle("parchment-texture", hasParchment);
    document.documentElement.classList.toggle("parchment-texture", hasParchment);
    if (this.dom.settingParchmentTexture) {
      this.setSwitchState(this.dom.settingParchmentTexture, hasParchment);
    }

    // Synchronizace rychlého popoveru pravítka
    const curRulerMode = s.ruler?.rulerModeType || (s.ruler?.wordTracking ? "word" : "line");
    if (this.dom.popoverModeLine) this.dom.popoverModeLine.classList.toggle("active", curRulerMode === "line");
    if (this.dom.popoverModeWord) this.dom.popoverModeWord.classList.toggle("active", curRulerMode === "word");
    document.querySelectorAll("[data-ruler-mode-type]").forEach(btn => {
      btn.classList.toggle("active", btn.dataset.rulerModeType === curRulerMode);
    });
    if (this.dom.popoverStyleButtons) {
      this.dom.popoverStyleButtons.forEach(btn => {
        btn.classList.toggle("active", btn.dataset.rulerStyle === s.ruler.mode);
      });
    }
    if (this.dom.popoverColorButtons) {
      this.dom.popoverColorButtons.forEach(btn => {
        btn.classList.toggle("active", btn.dataset.rulerColor === s.ruler.color);
      });
    }
    if (this.dom.popoverRulerSnapToggle) this.setSwitchState(this.dom.popoverRulerSnapToggle, s.ruler.snapToLines !== false);
    if (this.dom.popoverRulerAutoHeightToggle) this.setSwitchState(this.dom.popoverRulerAutoHeightToggle, true);
    if (this.dom.popoverSliderRulerOpacity) {
      this.dom.popoverSliderRulerOpacity.value = Math.round(s.ruler.dimOpacity * 100);
      if (this.dom.popoverValRulerOpacity) this.dom.popoverValRulerOpacity.textContent = `${Math.round(s.ruler.dimOpacity * 100)}%`;
    }
    if (this.dom.popoverSliderRulerLineIntensity) {
      this.dom.popoverSliderRulerLineIntensity.value = lineIntensityVal;
      if (this.dom.popoverValRulerLineIntensity) this.dom.popoverValRulerLineIntensity.textContent = `${lineIntensityVal}%`;
    }
    if (this.dom.popoverSliderRulerWordIntensity) {
      this.dom.popoverSliderRulerWordIntensity.value = wordIntensityVal;
      if (this.dom.popoverValRulerWordIntensity) this.dom.popoverValRulerWordIntensity.textContent = `${wordIntensityVal}%`;
    }
    if (this.dom.popoverRulerFollowSelect) {
      this.dom.popoverRulerFollowSelect.value = s.ruler.followMode;
    }

    // Aktualizace výplní všech liquid-glass posuvníků
    this.syncAllRangeFills();

    // Aplikace režimu čtení (vodorovně vs svisle)
    this.applyReadingMode(this.readingMode);

    // Pokud jsme v PDF režimu, vyhneme se reflow a přepočtu EPUB stránek
    if (this.isPdfMode) {
      if (this.pdfLoader) {
        this.totalPagesInChapter = this.pdfLoader.numPages || 1;
        this.currentPageIndex = Math.max(0, Math.min(this.totalPagesInChapter - 1, (this.pdfLoader.currentPage || 1) - 1));
      }
      if (this.ruler && this.ruler.enabled) {
        this.ruler.updateStyles();
        this.ruler.applyPosition();
      }
      this.updatePageUI();
      this.updateTouchZonesUI();
      return;
    }

    // Pokud čteme knihu, přepočítat stránkování, obnovit obsahovou kotvu a zkalibrovat pravítko
    if (!this.isVerticalReadingMode() && this.currentBook && this.dom.viewReader && !this.dom.viewReader.classList.contains("is-hidden")) {
      requestAnimationFrame(() => {
        this.invalidateMeasuredPagination();
        this.recomputeGlobalPagination();
        this.recalcPages();
        const anchorToRestore = preReflowAnchor || this._pendingReflowAnchor || this._currentEpubAnchor;
        let targetPageIdx = this.currentPageIndex;
        if (anchorToRestore) {
          const resolvedPage = this.resolveEpubAnchorToPage(anchorToRestore);
          if (typeof resolvedPage === "number") {
            targetPageIdx = resolvedPage;
          }
          this._currentEpubAnchor = anchorToRestore;
        }
        this.goToPage(targetPageIdx, null, true, { isReflow: true });
        this.renderScrubberTicks();
        if (this.ruler && this.ruler.enabled) {
          this.ruler.forceReleaseNavigationLocks?.();
          this.ruler.updateStyles?.();
          this.ruler.refreshLines();
          if (this.ruler.wordTracking) this.ruler.refreshWords?.();
          this.ruler.applyPosition();
        }
      });
    } else if (this.isVerticalReadingMode() && this.currentBook && this.dom.viewReader && !this.dom.viewReader.classList.contains("is-hidden")) {
      requestAnimationFrame(() => {
        const anchorToRestore = preReflowAnchor || this._pendingReflowAnchor || this._currentEpubAnchor;
        if (anchorToRestore) {
          this.restoreEpubAnchorToViewport(anchorToRestore);
          this._currentEpubAnchor = anchorToRestore;
        }
        this.recalcPages();
        if (this.ruler && this.ruler.enabled) {
          this.ruler.forceReleaseNavigationLocks?.();
          this.ruler.updateStyles?.();
          this.ruler.refreshLines();
          if (this.ruler.wordTracking) this.ruler.refreshWords?.();
          this.ruler.applyPosition();
        }
      });
    }

    this.updateTouchZonesUI();
  }

  applyReadingMode(mode = null) {
    if (!mode) {
      mode = localStorage.getItem("lumina_reading_mode") || "horizontal";
    }
    const prevMode = this.readingMode;
    const isModeChanged = prevMode !== mode;
    const isInReader = this.dom.viewReader ? !this.dom.viewReader.classList.contains("is-hidden") : true;
    const preSwitchAnchor = (
      isModeChanged &&
      !this.isPdfMode &&
      this.currentBook &&
      this.currentParser &&
      !this._isOpeningBook &&
      !this._isRestoringPosition &&
      !this._isLoadingChapter &&
      isInReader
    ) ? (this.captureCurrentEpubAnchor() || this._currentEpubAnchor) : null;

    this.readingMode = mode;
    try {
      localStorage.setItem("lumina_reading_mode", mode);
    } catch (e) {}

    const isVertical = mode === "vertical";
    document.body.classList.toggle("mode-vertical", isVertical);
    if (this.dom.viewReader) {
      this.dom.viewReader.classList.toggle("mode-vertical", isVertical);
    }
    if (this.dom.pagedViewport) {
      this.dom.pagedViewport.classList.toggle("mode-vertical", isVertical);
    }
    if (this.ruler) {
      this.ruler.setReadingMode?.(mode);
    }

    if (this.dom.readingModeSelects) {
      this.dom.readingModeSelects.forEach(btn => {
        btn.classList.toggle("active", btn.dataset.readingMode === mode);
      });
    }

    if (this.dom.readerContent) {
      if (isVertical) {
        this.dom.readerContent.style.transform = "none";
      } else if (isModeChanged) {
        if (this.dom.pagedViewport) {
          this.dom.pagedViewport.scrollTop = 0;
        }
      }
    }

    if (isVertical) {
      this.bindVerticalScrollListener();
    }

    if (this.isPdfMode && this.pdfLoader && isInReader) {
      if (isModeChanged || (mode === "vertical" && this.pdfLoader.pageContainers.size === 0)) {
        requestAnimationFrame(async () => {
          await this.pdfLoader.switchReadingMode(mode);
          this.updatePageUI();
          if (this.ruler && this.ruler.enabled) {
            this.ruler.refreshLines();
            if (this.ruler.wordTracking) {
              this.ruler.refreshWords?.();
            }
            this.ruler.applyPosition();
          }
        });
      }
      return;
    }

    if (this.currentBook && !this.isPdfMode && this.currentParser && isInReader) {
      if (!isModeChanged) return;
      this._isModeTransitioning = true;
      requestAnimationFrame(async () => {
        try {
          if (isVertical) {
            // Přechod do vertikálního kontinuálního režimu s obnovením obsahové kotvy
            const ratio = (this.totalPagesInChapter > 1 && this.currentPageIndex > 0)
              ? this.currentPageIndex / (this.totalPagesInChapter - 1)
              : 0;
            if (preSwitchAnchor && typeof preSwitchAnchor.chapterIndex === "number") {
              this.currentChapterIndex = preSwitchAnchor.chapterIndex;
            }
            await this.loadVerticalCurrentChapter(preSwitchAnchor ? { anchor: preSwitchAnchor, ratio } : { ratio });
          } else {
            // Přechod zpět do horizontálního paged režimu:
            // Čistě odpojit všechny připojené extra kapitoly a vykreslit pouze jedinou aktivní kapitolu
            if (preSwitchAnchor && typeof preSwitchAnchor.chapterIndex === "number") {
              this.currentChapterIndex = preSwitchAnchor.chapterIndex;
            }
            const activeChapter = await this.getOrLoadChapter(this.currentChapterIndex);
            this.currentRawChapterHtml = activeChapter.html;
            this.currentChapterWords = activeChapter.wordCount || 0;
            this.renderChapterHtml();

            if (this.dom.pagedViewport) {
              this.dom.pagedViewport.scrollTop = 0;
            }
            if (this.dom.readerContent) {
              this.dom.readerContent.style.transform = "translateX(0px)";
            }

            await this.waitForContentReady();
            this.invalidateMeasuredPagination();
            this.recomputeGlobalPagination();
            this.recalcPages();

            let targetPageIdx = this.currentPageIndex || 0;
            if (preSwitchAnchor) {
              const resolvedPage = this.resolveEpubAnchorToPage(preSwitchAnchor);
              if (typeof resolvedPage === "number") {
                targetPageIdx = resolvedPage;
              }
              this._currentEpubAnchor = preSwitchAnchor;
            }

            this.goToPage(targetPageIdx, null, true, { isReflow: true });
            this.renderScrubberTicks();

            if (this.ruler && this.ruler.enabled) {
              this.ruler.refreshLines();
              if (this.ruler.wordTracking) this.ruler.refreshWords();
              this.ruler.applyPosition();
            }
          }
        } catch (err) {
          console.error("Chyba při přepnutí režimu čtení:", err);
        } finally {
          this._isModeTransitioning = false;
        }
      });
    }
  }

  isVerticalReadingMode() {
    return this.readingMode === "vertical" || document.body.classList.contains("mode-vertical");
  }

  bindVerticalScrollListener() {
    if (this._verticalScrollBound || !this.dom.pagedViewport) return;
    this._verticalScrollBound = true;

    let rafId = null;
    this.dom.pagedViewport.addEventListener("scroll", () => {
      if (!this.isVerticalReadingMode()) return;
      if (rafId) return;
      rafId = requestAnimationFrame(() => {
        rafId = null;
        this.onVerticalScroll();
      });
    }, { passive: true });
  }

  onVerticalScroll() {
    if (!this.isVerticalReadingMode()) return;
    if (this._isOpeningBook || this._isRestoringPosition || this._isLoadingChapter || this._isModeTransitioning) return;
    if (this.isPdfMode) {
      this.updatePageUI();
      this.saveProgress(false, { debouncedCloud: true });
      return;
    }

    this.checkVerticalInfiniteScroll();
    this.updatePageUI();
    const anchor = this.captureCurrentEpubAnchor();
    if (anchor) {
      this._currentEpubAnchor = anchor;
    }
    this.saveProgress(false, { debouncedCloud: true });
  }

  bindEvents() {
    // 1. Nahrávání souborů
    if (this.dom.btnUpload) {
      this.dom.btnUpload.addEventListener("click", () => {
        if (this.isImporting) return;
        if (this.dom.fileInput) this.dom.fileInput.click();
      });
    }
    if (this.dom.fileInput) {
      this.dom.fileInput.addEventListener("change", (e) => {
        if (this.isImporting) {
          e.target.value = "";
          return;
        }
        if (e.target.files && e.target.files.length > 0) {
          const file = e.target.files[0];
          e.target.value = ""; // Reset hodnoty okamžitě po přečtení
          this.handleFileUpload(file);
        }
      });
    }

    // Drag & drop
    const dropTargets = [document.body];
    if (this.dom.dropZone && this.dom.dropZone !== document.body) {
      dropTargets.push(this.dom.dropZone);
    }

    dropTargets.forEach(dropZone => {
      ["dragenter", "dragover"].forEach(eventName => {
        dropZone.addEventListener(eventName, (e) => {
          e.preventDefault();
          if (!this.isImporting) {
            document.body.classList.add("dragging-file");
          }
        });
      });
      ["dragleave"].forEach(eventName => {
        dropZone.addEventListener(eventName, (e) => {
          e.preventDefault();
          document.body.classList.remove("dragging-file");
        });
      });
      dropZone.addEventListener("drop", (e) => {
        e.preventDefault();
        document.body.classList.remove("dragging-file");
        if (this.isImporting) {
          console.warn("[LuminaApp] Import souboru již probíhá, drop ignorován.");
          return;
        }
        if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length > 0) {
          const file = e.dataTransfer.files[0];
          const lowerName = file.name.toLowerCase();
          if (lowerName.endsWith(".epub") || lowerName.endsWith(".pdf") || file.type === "application/pdf") {
            this.handleFileUpload(file);
          } else {
            this.showToast("Prosím nahrajte soubor ve formátu .epub nebo .pdf", "error");
          }
        }
      });
    });

    // 2. Přepínání pohledů a stránkování
    if (this.dom.btnBackToLibrary) this.dom.btnBackToLibrary.addEventListener("click", () => this.showLibraryView());

    // Záložky a přepínání karet v levém panelu (Obsah / Záložky)
    if (this.dom.btnToggleBookmark) {
      this.dom.btnToggleBookmark.addEventListener("click", (e) => {
        e.stopPropagation();
        e.preventDefault();
        this.toggleCurrentPageBookmark();
      });
    }
    if (this.dom.btnAddBookmarkDrawer) {
      this.dom.btnAddBookmarkDrawer.addEventListener("click", (e) => {
        e.stopPropagation();
        e.preventDefault();
        this.toggleCurrentPageBookmark();
      });
    }
    if (this.dom.btnDrawerTabToc) {
      this.dom.btnDrawerTabToc.addEventListener("click", (e) => {
        e.stopPropagation();
        this.setTocDrawerTab("toc");
      });
    }
    if (this.dom.btnDrawerTabBookmarks) {
      this.dom.btnDrawerTabBookmarks.addEventListener("click", (e) => {
        e.stopPropagation();
        this.setTocDrawerTab("bookmarks");
      });
    }
    
    // Tlačítka stránkování v patičce
    if (this.dom.btnPagePrev) this.dom.btnPagePrev.addEventListener("click", () => {
      if (this.ruler && this.ruler.enabled) {
        this.ruler.lastTouchEndTime = Date.now();
        this.ruler.lastSwipeTime = Date.now();
        this.ruler.flickResyncTopLine = true;
        this.ruler.isLineLocked = true;
        this.ruler.lockAdvancement(200);
      }
      this.prevPage();
    });
    if (this.dom.btnPageNext) this.dom.btnPageNext.addEventListener("click", () => {
      if (this.ruler && this.ruler.enabled) {
        this.ruler.lastTouchEndTime = Date.now();
        this.ruler.lastSwipeTime = Date.now();
        this.ruler.flickResyncTopLine = true;
        this.ruler.isLineLocked = true;
        this.ruler.lockAdvancement(200);
      }
      this.nextPage();
    });

    // Dotykové zóny na okrajích obrazovky (listování nebo krokování pravítka)
    let lastSwipeTime = 0;
    let lastTapTime = 0;

    if (this.dom.zoneTouchPrev) {
      this.dom.zoneTouchPrev.addEventListener("click", (e) => {
        e.stopPropagation();
        if (this.dom.readerFloatingDock && !this.dom.readerFloatingDock.classList.contains("is-hidden")) {
          this.closeFloatingDock();
          e.preventDefault();
          return;
        }
        if (this.dom.rulerQuickPopover && !this.dom.rulerQuickPopover.classList.contains("is-hidden")) {
          this.dom.rulerQuickPopover.classList.add("is-hidden");
          if (this.dom.btnRulerQuickMenu) this.dom.btnRulerQuickMenu.setAttribute("aria-expanded", "false");
          e.preventDefault();
          return;
        }
        if (this.isUiOrOverlayEvent(e)) return;

        // Pokud před chvilkou proběhl swipe prstem nebo tap, potlačíme syntetický click iPadu
        const now = Date.now();
        const isRecentSwipe = (now - lastSwipeTime < 200) ||
          (now - (this.lastSwipeTime || 0) < 200) ||
          (now - (this.ruler?.lastSwipeTime || 0) < 200);
        const isRecentTap = (now - lastTapTime < 350) ||
          (now - (this.ruler?.lastTouchTapTime || 0) < 350);
        const isRulerHoldOrCooldown = !!(this.ruler?.enabled && (
          this.ruler.isHoldActive ||
          this.ruler.isHoldTriggered ||
          this.ruler.wasHoldAborted ||
          (now < (this.ruler.dragCooldownEndTime || 0))
        ));

        if (isRecentSwipe || isRecentTap || isRulerHoldOrCooldown) {
          e.preventDefault();
          return;
        }
        if (this.isNavigating || this.ruler?.isLineLocked || (now < (this.ruler?.navigatingPageLockoutEndTime || 0))) {
          e.preventDefault();
          return;
        }
        // Při zapnutém pravítku slouží Apple Pencil výhradně k pozicování pravítka, nikoliv k přepínání stránek
        if (this.ruler?.enabled && this.ruler?.isPenEvent(e)) {
          return;
        }
        if (this.ruler?.enabled && this.ruler.followMode === "keyboard") {
          this.ruler.stepLine(-1, true);
          return;
        }
        if (this.ruler && this.ruler.enabled) {
          if (this.ruler.followMode === "trackpad" && this.ruler.wasRecentlyTrackpadDragging?.()) {
            e.preventDefault();
            return;
          }
          if (this.ruler.followMode === "mouse" || this.ruler.followMode === "trackpad") {
            lastTapTime = Date.now();
            if (this.ruler) {
              this.ruler.lastTouchEndTime = Date.now();
              this.ruler.lastSwipeTime = Date.now();
              this.ruler.isTouchActive = false;
              this.ruler.flickResyncTopLine = true;
              this.ruler.isLineLocked = true;
              this.ruler.suppressLineAdvancement = true;
              if (this.ruler.pointerRafId) {
                cancelAnimationFrame(this.ruler.pointerRafId);
                this.ruler.pointerRafId = null;
              }
              this.ruler.rafPointerPending = false;
              this.ruler.pendingPointerX = null;
              this.ruler.pendingPointerY = null;
              this.ruler.pendingPointerType = null;
              this.ruler.lockAdvancement(200);
            }
            this.prevPage();
            return;
          }
          const dir = this.getRulerTapDirection(e.clientX, e.clientY);
          this.ruler.stepLine(dir, true);
        } else {
          this.prevPage();
        }
      });
    }

    if (this.dom.zoneTouchNext) {
      this.dom.zoneTouchNext.addEventListener("click", (e) => {
      e.stopPropagation();
      if (this.dom.readerFloatingDock && !this.dom.readerFloatingDock.classList.contains("is-hidden")) {
        this.closeFloatingDock();
        e.preventDefault();
        return;
      }
      if (this.dom.rulerQuickPopover && !this.dom.rulerQuickPopover.classList.contains("is-hidden")) {
        this.dom.rulerQuickPopover.classList.add("is-hidden");
        if (this.dom.btnRulerQuickMenu) this.dom.btnRulerQuickMenu.setAttribute("aria-expanded", "false");
        e.preventDefault();
        return;
      }
      if (this.isUiOrOverlayEvent(e)) return;

      // Pokud před chvilkou proběhl swipe prstem nebo tap, potlačíme syntetický click iPadu
      const now = Date.now();
      const isRecentSwipe = (now - lastSwipeTime < 200) ||
        (now - (this.lastSwipeTime || 0) < 200) ||
        (now - (this.ruler?.lastSwipeTime || 0) < 200);
      const isRecentTap = (now - lastTapTime < 350) ||
        (now - (this.ruler?.lastTouchTapTime || 0) < 350);
      const isRulerHoldOrCooldown = !!(this.ruler?.enabled && (
        this.ruler.isHoldActive ||
        this.ruler.isHoldTriggered ||
        this.ruler.wasHoldAborted ||
        (now < (this.ruler.dragCooldownEndTime || 0))
      ));

      if (isRecentSwipe || isRecentTap || isRulerHoldOrCooldown) {
        e.preventDefault();
        return;
      }
      if (this.isNavigating || this.ruler?.isLineLocked || (now < (this.ruler?.navigatingPageLockoutEndTime || 0))) {
        e.preventDefault();
        return;
      }
      // Při zapnutém pravítku slouží Apple Pencil výhradně k pozicování pravítka
      if (this.ruler?.enabled && this.ruler?.isPenEvent(e)) {
        return;
      }
      if (this.ruler?.enabled && this.ruler.followMode === "keyboard") {
        this.ruler.stepLine(1, true);
        return;
      }
      if (this.ruler && this.ruler.enabled) {
        if (this.ruler.followMode === "trackpad" && this.ruler.wasRecentlyTrackpadDragging?.()) {
          e.preventDefault();
          return;
        }
        if (this.ruler.followMode === "mouse" || this.ruler.followMode === "trackpad") {
          lastTapTime = Date.now();
          if (this.ruler) {
            this.ruler.lastTouchEndTime = Date.now();
            this.ruler.lastSwipeTime = Date.now();
            this.ruler.isTouchActive = false;
            this.ruler.flickResyncTopLine = true;
            this.ruler.isLineLocked = true;
            this.ruler.suppressLineAdvancement = true;
            if (this.ruler.pointerRafId) {
              cancelAnimationFrame(this.ruler.pointerRafId);
              this.ruler.pointerRafId = null;
            }
            this.ruler.rafPointerPending = false;
            this.ruler.pendingPointerX = null;
            this.ruler.pendingPointerY = null;
            this.ruler.pendingPointerType = null;
            this.ruler.lockAdvancement(200);
          }
          this.nextPage();
          return;
        }
        const dir = this.getRulerTapDirection(e.clientX, e.clientY);
        this.ruler.stepLine(dir, true);
      } else {
        this.nextPage();
      }
    });
    }

    // Přejetí prstem po obrazovce na iPadu (Touch Swipe) & Klepnutí (Tap) pro posun pravítka
    let touchStartX = 0;
    let touchStartY = 0;
    let touchStartTime = 0;
    let isSwiping = false;

    if (this.dom.pagedViewport) {
      this.dom.pagedViewport.addEventListener("touchstart", (e) => {
        this._activeTouchCount = e.touches ? e.touches.length : 1;
        if (this.isVerticalReadingMode()) return;
        if (this.isUiOrOverlayEvent(e)) {
          isSwiping = false;
          return;
        }
        if (this.isNavigating) {
          isSwiping = false;
          return;
        }
        if (e.touches.length !== 1) {
          isSwiping = false;
          touchStartTime = 0;
          return;
        }
        // Apple Pencil v režimu sledování myši či trackpadu nesmí zahajovat swipe
        if (this.ruler?.enabled && (this.ruler.followMode === "mouse" || this.ruler.followMode === "trackpad") && this.ruler.isPenEvent(e)) {
          isSwiping = false;
          touchStartTime = 0;
          return;
        }
        // V režimu virtuálního trackpadu jedno-prstový tah ovládá pravítko – potlačit swipe
        if (this.ruler?.enabled && this.ruler.followMode === "trackpad") {
          isSwiping = false;
          touchStartX = e.touches[0].clientX;
          touchStartY = e.touches[0].clientY;
          touchStartTime = Date.now();
          return;
        }
        if (this.ruler) {
          this.ruler.isTouchSwiping = true;
          this.ruler.pendingPointerX = null;
          this.ruler.pendingPointerY = null;
          this.ruler.pendingPointerType = null;
          if (this.ruler.pointerRafId) {
            cancelAnimationFrame(this.ruler.pointerRafId);
            this.ruler.pointerRafId = null;
          }
          this.ruler.rafPointerPending = false;
        }
        touchStartX = e.touches[0].clientX;
        touchStartY = e.touches[0].clientY;
        touchStartTime = Date.now();
        isSwiping = true;
      }, { passive: true });

      this.dom.pagedViewport.addEventListener("touchmove", (e) => {
        this._activeTouchCount = e.touches ? e.touches.length : 0;
      }, { passive: true });

      this.dom.pagedViewport.addEventListener("touchcancel", () => {
        this._activeTouchCount = 0;
        isSwiping = false;
        if (this.ruler) {
          this.ruler.isTouchSwiping = false;
        }
      }, { passive: true });

      this.dom.pagedViewport.addEventListener("touchend", (e) => {
        this._activeTouchCount = e.touches ? e.touches.length : 0;
        if (this.isVerticalReadingMode()) return;
        if (this.isUiOrOverlayEvent(e)) {
          isSwiping = false;
          if (this.ruler) this.ruler.isTouchSwiping = false;
          return;
        }
        if (this.ruler) {
          this.ruler.lastTouchEndTime = Date.now();
        }
        const now = Date.now();
        const handledRecently = (now - (this.lastSwipeHandledTime || 0) < 220) ||
          (now - (this.ruler?.lastSwipeHandledTime || 0) < 220) ||
          (now - (this.ruler?.lastFlickNavigationTime || 0) < 220);
        const isRecentSwipe = (now - lastSwipeTime < 200) ||
          (now - (this.lastSwipeTime || 0) < 200) ||
          (now - (this.ruler?.lastSwipeTime || 0) < 200);
        if (handledRecently || isRecentSwipe || this.isNavigating || this.ruler?.isLineLocked || (now < (this.ruler?.navigatingPageLockoutEndTime || 0))) {
          isSwiping = false;
          if (this.ruler) this.ruler.isTouchSwiping = false;
          if (e.cancelable) e.preventDefault();
          e.stopPropagation();
          return;
        }
        // Stylus v režimu sledování myši či trackpadu nesmí otáčet stránky ani krokovat
        if (this.ruler?.enabled && (this.ruler.followMode === "mouse" || this.ruler.followMode === "trackpad") && this.ruler.isPenEvent(e)) {
          isSwiping = false;
          if (this.ruler) this.ruler.isTouchSwiping = false;
          return;
        }

        // V režimu virtuálního trackpadu potlačit horizontální swipe – povolit pouze čistý stacionární tap
        if (this.ruler?.enabled && this.ruler.followMode === "trackpad") {
          isSwiping = false;
          this.ruler.isTouchSwiping = false;
          if (this.ruler.wasRecentlyTrackpadDragging?.() || this.ruler.isHoldTriggered || this.ruler.wasHoldAborted || Date.now() < (this.ruler.dragCooldownEndTime || 0)) {
            if (e.cancelable) e.preventDefault();
            return;
          }
          if (e.changedTouches.length === 1 && touchStartTime > 0) {
            const touchEndX = e.changedTouches[0].clientX;
            const touchEndY = e.changedTouches[0].clientY;
            const absDeltaX = Math.abs(touchEndX - touchStartX);
            const absDeltaY = Math.abs(touchEndY - touchStartY);
            const dist = Math.hypot(touchEndX - touchStartX, touchEndY - touchStartY);
            const duration = Date.now() - touchStartTime;
            touchStartTime = 0;
            if (absDeltaX < 10 && absDeltaY < 10 && dist < 10 && duration < 350) {
              if (this.dom.readerFloatingDock && !this.dom.readerFloatingDock.classList.contains("is-hidden")) {
                this.closeFloatingDock();
                if (e.cancelable) e.preventDefault();
                return;
              }
              if (e.target && (e.target.closest("a, button") || e.target.closest(".ruler-floating-controls") || e.target.closest(".paged-footer-bar") || e.target.closest(".ruler-btn-group") || e.target.closest("#ruler-quick-popover"))) {
                return;
              }
              if (this.isCenterTap(touchEndX, touchEndY)) {
                lastTapTime = Date.now();
                this.toggleReaderChrome();
                if (e.cancelable) e.preventDefault();
                return;
              }
              const width = window.innerWidth || document.documentElement.clientWidth;
              if (touchEndX < width * 0.2) {
                lastTapTime = Date.now();
                this.ruler.lastSwipeTime = lastTapTime;
                this.ruler.lastTouchEndTime = lastTapTime;
                this.ruler.isTouchActive = false;
                this.ruler.isTouchSwiping = false;
                this.ruler.isSwipePageTransition = true;
                this.ruler._postTransitionAnchorLineIndex = -1;
                this.ruler.flickResyncTopLine = true;
                this.ruler.isLineLocked = true;
                this.ruler.suppressLineAdvancement = true;
                this.ruler.lockAdvancement(200, -1);
                if (e.cancelable) e.preventDefault();
                this.prevPage();
                return;
              } else if (touchEndX > width * 0.8) {
                lastTapTime = Date.now();
                this.ruler.lastSwipeTime = lastTapTime;
                this.ruler.lastTouchEndTime = lastTapTime;
                this.ruler.isTouchActive = false;
                this.ruler.isTouchSwiping = false;
                this.ruler.isSwipePageTransition = true;
                this.ruler._postTransitionAnchorLineIndex = 0;
                this.ruler.flickResyncTopLine = true;
                this.ruler.isLineLocked = true;
                this.ruler.suppressLineAdvancement = true;
                this.ruler.lockAdvancement(200, 1);
                if (e.cancelable) e.preventDefault();
                this.nextPage();
                return;
              }
            }
          }
          touchStartTime = 0;
          return;
        }

        if (!isSwiping || e.changedTouches.length !== 1) {
          isSwiping = false;
          if (this.ruler) this.ruler.isTouchSwiping = false;
          return;
        }
        isSwiping = false;
        if (this.ruler) this.ruler.isTouchSwiping = false;

        const touchEndX = e.changedTouches[0].clientX;
        const touchEndY = e.changedTouches[0].clientY;
        const deltaX = touchEndX - touchStartX;
        const deltaY = touchEndY - touchStartY;
        const absDeltaX = Math.abs(deltaX);
        const absDeltaY = Math.abs(deltaY);
        const dist = Math.hypot(deltaX, deltaY);
        const duration = Date.now() - touchStartTime;
        const velocity = duration > 0 ? absDeltaX / duration : 0;

        // 1. Horizontální přejetí (relaxed finger swipe) pro okamžité, plynulé otáčení stránek:
        // Ergonomické prahy: |ΔX| >= 28 px, |ΔY| <= 80 px, trvání <= 600 ms, rychlost >= 0.18 px/ms
        if (absDeltaX >= 28 && absDeltaY <= 80 && duration <= 600 && velocity >= 0.18) {
          if (e.cancelable) {
            e.preventDefault();
          }
          e.stopPropagation();
          const nowMs = Date.now();
          lastSwipeTime = nowMs;
          this.lastSwipeTime = nowMs;
          this.lastSwipeHandledTime = nowMs;
          if (this.ruler) {
            this.ruler.lastSwipeTime = nowMs;
            this.ruler.lastSwipeHandledTime = nowMs;
            this.ruler.lastFlickNavigationTime = nowMs;
            this.ruler.lastTouchEndTime = nowMs;
            this.ruler.isTouchActive = false;
            this.ruler.isTouchSwiping = false;
            this.ruler.isSwipePageTransition = true;
            this.ruler._postTransitionAnchorLineIndex = deltaX < 0 ? 0 : -1;
            this.ruler.cancelHold(false);
            this.ruler.isHoldTriggered = false;
            this.ruler.isDraggingRuler = false;
            this.ruler.flickResyncTopLine = true;
            this.ruler.isLineLocked = true;
            this.ruler.suppressLineAdvancement = true;
            if (this.ruler.pointerRafId) {
              cancelAnimationFrame(this.ruler.pointerRafId);
              this.ruler.pointerRafId = null;
            }
            this.ruler.rafPointerPending = false;
            this.ruler.pendingPointerX = null;
            this.ruler.pendingPointerY = null;
            this.ruler.pendingPointerType = null;
            this.ruler.touchHistory = [];
            this.ruler.touchStrokeStartTime = 0;
            this.ruler.flickHandledInStroke = true;
            this.ruler.lockAdvancement(200, deltaX < 0 ? 1 : -1);
          }
          if (deltaX < 0) {
            this.nextPage();
          } else {
            this.prevPage();
          }
          return;
        }

        // 2. V režimu sledování myši ("mouse") prst nehýbe ani neukotvuje pravítko
        if (this.ruler && this.ruler.enabled && this.ruler.followMode === "mouse") {
          if (absDeltaX < 15 && absDeltaY < 15) {
            if (this.isCenterTap(touchEndX, touchEndY)) {
              lastTapTime = Date.now();
              this.toggleReaderChrome();
              if (e.cancelable) e.preventDefault();
              return;
            }
            const width = window.innerWidth || document.documentElement.clientWidth;
            if (touchEndX < width * 0.2) {
              lastTapTime = Date.now();
              if (this.ruler) {
                this.ruler.lastSwipeTime = Date.now();
                this.ruler.lastTouchEndTime = Date.now();
                this.ruler.isTouchActive = false;
                this.ruler.isTouchSwiping = false;
                this.ruler.isSwipePageTransition = true;
                this.ruler._postTransitionAnchorLineIndex = -1;
                this.ruler.flickResyncTopLine = true;
                this.ruler.isLineLocked = true;
                this.ruler.suppressLineAdvancement = true;
                if (this.ruler.pointerRafId) {
                  cancelAnimationFrame(this.ruler.pointerRafId);
                  this.ruler.pointerRafId = null;
                }
                this.ruler.rafPointerPending = false;
                this.ruler.pendingPointerX = null;
                this.ruler.pendingPointerY = null;
                this.ruler.pendingPointerType = null;
                this.ruler.lockAdvancement(200, -1);
              }
              if (e.cancelable) e.preventDefault();
              this.prevPage();
              return;
            } else if (touchEndX > width * 0.8) {
              lastTapTime = Date.now();
              if (this.ruler) {
                this.ruler.lastSwipeTime = Date.now();
                this.ruler.lastTouchEndTime = Date.now();
                this.ruler.isTouchActive = false;
                this.ruler.isTouchSwiping = false;
                this.ruler.isSwipePageTransition = true;
                this.ruler._postTransitionAnchorLineIndex = 0;
                this.ruler.flickResyncTopLine = true;
                this.ruler.isLineLocked = true;
                this.ruler.suppressLineAdvancement = true;
                if (this.ruler.pointerRafId) {
                  cancelAnimationFrame(this.ruler.pointerRafId);
                  this.ruler.pointerRafId = null;
                }
                this.ruler.rafPointerPending = false;
                this.ruler.pendingPointerX = null;
                this.ruler.pendingPointerY = null;
                this.ruler.pendingPointerType = null;
                this.ruler.lockAdvancement(200, 1);
              }
              if (e.cancelable) e.preventDefault();
              this.nextPage();
              return;
            }
          }
          return;
        }

        // 3. Dotykové zóny pro krokování pravítka v klávesovém režimu (layout zóny)
        // Krokování se spustí pouze při čistém, stacionárním klepnutí (|deltaX| < 10px a |deltaY| < 10px)
        if (this.ruler && this.ruler.enabled && this.ruler.followMode === "keyboard") {
          if (e.target && (e.target.closest("button") || e.target.closest(".ruler-floating-controls") || e.target.closest(".paged-footer-bar") || e.target.closest(".ruler-btn-group") || e.target.closest("#ruler-quick-popover"))) {
            return;
          }
          if (absDeltaX >= 10 || absDeltaY >= 10 || dist >= 10) return;
          if (this.ruler.isHoldTriggered || this.ruler.wasHoldAborted || Date.now() < (this.ruler.dragCooldownEndTime || 0)) {
            if (e.cancelable) e.preventDefault();
            return;
          }
          if (typeof this.ruler.handleTap === "function") {
            const handled = this.ruler.handleTap(touchEndX, touchEndY, "touch", dist);
            if (handled) {
              lastTapTime = Date.now();
              e.preventDefault();
            }
            return;
          }
          lastTapTime = Date.now();
          const dir = this.getRulerTapDirection(touchEndX, touchEndY);
          this.ruler.stepLine(dir, true);
          e.preventDefault();
          return;
        }

        // 4. Běžné klepnutí (Tap) když je pravítko vypnuté
        if (absDeltaX < 15 && absDeltaY < 15) {
          if (this.dom.readerFloatingDock && !this.dom.readerFloatingDock.classList.contains("is-hidden")) {
            this.closeFloatingDock();
            e.preventDefault();
            return;
          }
          if (e.target && (e.target.closest("button") || e.target.closest(".ruler-floating-controls") || e.target.closest(".paged-footer-bar") || e.target.closest(".ruler-btn-group") || e.target.closest("#ruler-quick-popover"))) {
            return;
          }
          if (this.isCenterTap(touchEndX, touchEndY)) {
            lastTapTime = Date.now();
            this.toggleReaderChrome();
            e.preventDefault();
            return;
          }
        }
      }, { passive: false });

      // Ochranný zachytávací štít (capture-phase event shield) proti syntetickým mouse/pointer eventům na iPadOS po swipu
      const syntheticShieldEvents = ["pointermove", "pointerdown", "pointerup", "mousemove", "mousedown", "mouseup", "click"];
      syntheticShieldEvents.forEach((eventType) => {
        this.dom.pagedViewport.addEventListener(eventType, (e) => {
          // Nikdy neblokujeme nativní události Apple Pencil
          if (e.pointerType === "pen" || (this.ruler && typeof this.ruler.isPenEvent === "function" && this.ruler.isPenEvent(e))) {
            return;
          }

          const isMove = (eventType === "pointermove" || eventType === "mousemove");
          const isMouse = (e.pointerType === "mouse" || (!e.pointerType && eventType === "mousemove"));
          const isMouseFollow = !!(this.ruler?.enabled && this.ruler.followMode === "mouse");
          const hasMultiTouch = (this._activeTouchCount || 0) > 1 || (e.touches && e.touches.length > 1);

          // Crucially: never completely suppress pointermove or mousemove for mouse pointer types
          // when the ruler is enabled in mouse follow mode, unless an actual multi-touch swipe
          // gesture is actively in progress with multiple touches on screen.
          // Once the page transition DOM transform is applied, trackpad and mouse movement
          // events are immediately permitted to bubble to window so the ruler resumes tracking.
          if (isMove && isMouse && isMouseFollow && !hasMultiTouch) {
            return;
          }

          const isTrackpadDragBlock = !!(this.ruler?.enabled && this.ruler.followMode === "trackpad" && this.ruler.wasRecentlyTrackpadDragging?.());
          if (isTrackpadDragBlock && (e.type === "click" || this.ruler.isSyntheticMouseEvent?.(e))) {
            e.stopPropagation();
            e.stopImmediatePropagation();
            if (e.cancelable && (e.type === "click" || e.type === "pointerdown" || e.type === "mousedown")) {
              e.preventDefault();
            }
            return;
          }

          const now = Date.now();
          const isSwipeTransition = (
            (this.ruler && (this.ruler.isTouchSwiping || this.ruler.isSwipePageTransition)) ||
            (now - (this.lastSwipeTime || 0) < 200) ||
            (now - (this.ruler?.lastSwipeTime || 0) < 200) ||
            (now - (lastSwipeTime || 0) < 200) ||
            (this.ruler && now < (this.ruler.navigatingPageLockoutEndTime || 0))
          );
          if (isSwipeTransition) {
            // Zachytíme a zrušíme syntetické události emulované WebKitem dříve, než zasáhnou reader-content nebo window
            if (e.pointerType === "mouse" || !e.pointerType) {
              if (isMove && isMouse && isMouseFollow && !hasMultiTouch) {
                return;
              }
              e.stopPropagation();
              e.stopImmediatePropagation();
              if (e.cancelable && (e.type === "click" || e.type === "pointerdown" || e.type === "mousedown")) {
                e.preventDefault();
              }
            }
          }
        }, { capture: true, passive: false });
      });

      // Kliknutí myší na plochu čtečky pro ovládání pravítka nebo přepnutí systémových lišt
      this.dom.pagedViewport.addEventListener("click", (e) => {
        if (this.dom.readerFloatingDock && !this.dom.readerFloatingDock.classList.contains("is-hidden")) {
          this.closeFloatingDock();
          return;
        }
        if (this.isUiOrOverlayEvent(e)) return;

        const now = Date.now();
        const isRecentSwipe = (now - lastSwipeTime < 200) ||
          (now - (this.lastSwipeTime || 0) < 200) ||
          (now - (this.ruler?.lastSwipeTime || 0) < 200) ||
          (this.ruler?.isTouchSwiping) ||
          (this.ruler?.isSwipePageTransition);
        const isRecentTouch = (now - lastTapTime < 350) ||
          (now - (this.ruler?.lastTouchTapTime || 0) < 350) ||
          (now - (this.ruler?.lastTouchEndTime || 0) < 200);
        const isRecentTrackpadDrag = !!(this.ruler?.enabled && this.ruler.followMode === "trackpad" && this.ruler.wasRecentlyTrackpadDragging?.());
        const isRulerHoldOrCooldown = !!(this.ruler?.enabled && (
          this.ruler.isHoldActive ||
          this.ruler.isHoldTriggered ||
          this.ruler.wasHoldAborted ||
          (now < (this.ruler.dragCooldownEndTime || 0))
        ));

        if (isRecentSwipe || isRecentTouch || isRecentTrackpadDrag || isRulerHoldOrCooldown || this.isNavigating || this.ruler?.isLineLocked || (now < (this.ruler?.navigatingPageLockoutEndTime || 0))) {
          return;
        }
        if (e.target && (e.target.closest("button") || e.target.closest(".ruler-floating-controls") || e.target.closest(".paged-footer-bar") || e.target.closest(".ruler-btn-group") || e.target.closest("#ruler-quick-popover"))) {
          return;
        }

        // Klepnutí doprostřed obrazovky přepne zobrazení hlavičky a spodní lišty
        if (this.isCenterTap(e.clientX, e.clientY)) {
          if (!this.ruler || !this.ruler.enabled || this.ruler.followMode === "mouse" || this.ruler.followMode === "trackpad") {
            lastTapTime = Date.now();
            this.toggleReaderChrome();
            return;
          }
        }

        if (!this.ruler || !this.ruler.enabled) return;
        if (this.ruler.followMode === "mouse" || this.ruler.followMode === "trackpad") {
          return;
        }
        if (this.ruler.isHoldTriggered) {
          this.ruler.isHoldTriggered = false;
          return;
        }
        if (this.ruler.followMode === "keyboard") {
          if (typeof this.ruler.handleTap === "function") {
            const handled = this.ruler.handleTap(e.clientX, e.clientY, "mouse", 0);
            if (handled) {
              lastTapTime = Date.now();
              e.preventDefault();
            }
          }
          return;
        }
        lastTapTime = Date.now();
        const dir = this.getRulerTapDirection(e.clientX, e.clientY);
        this.ruler.stepLine(dir, true);
      });

      // Přejetí dvěma prsty po touchpadu nebo kolečko myši (Mac Trackpad - vždy přesně 1 strana)
      let isWheelTurnLocked = false;
      let wheelMomentumTimer = null;

      this.dom.pagedViewport.addEventListener("wheel", (e) => {
        if (this.isVerticalReadingMode()) return;
        if (this.isAnyModalOrMenuOpen()) return;
        if (this.isNavigating || this.ruler?.isLineLocked) return;
        this.ruler?.cancelHold();
        const absX = Math.abs(e.deltaX);
        const absY = Math.abs(e.deltaY);
        const isHorizontal = absX >= absY;
        const delta = isHorizontal ? e.deltaX : (absY > 35 ? e.deltaY : 0);

        // Pokud ještě trvá setrvačnost předchozího gesta, další stranu neotáčíme
        if (!isWheelTurnLocked && Math.abs(delta) > 22) {
          isWheelTurnLocked = true;
          if (delta > 0) {
            this.nextPage();
          } else {
            this.prevPage();
          }
        }

        // Resetujeme zámek teprve, až intenzita pohybu klesne (konec fyzického gesta prsty)
        clearTimeout(wheelMomentumTimer);
        wheelMomentumTimer = setTimeout(() => {
          isWheelTurnLocked = false;
        }, 160);

        // Pokud setrvačnost klesla na naprosté minimum, uvolníme dříve pro svižnost
        if (Math.abs(delta) < 3) {
          isWheelTurnLocked = false;
        }
      }, { passive: true });
    }

    // Přizpůsobení stran při změně orientace iPadu/iPhonu (Portrait/Landscape), velikosti okna a iOS Safari toolbaru
    let lastEffectiveCols = this.resolveEffectiveColumnCount();
    const reflowEpubFromAnchor = () => {
      if (this.isPdfMode || !this.currentBook || !this.currentParser || this.dom.viewReader?.classList.contains("is-hidden")) return;
      if (this._isOpeningBook || this._isRestoringPosition || this._isLoadingChapter) return;
      const anchor = this._pendingReflowAnchor || this._currentEpubAnchor;
      this.invalidateMeasuredPagination();
      if (this.isVerticalReadingMode()) {
        this.recomputeGlobalPagination();
        if (anchor) {
          this.restoreEpubAnchorToViewport(anchor);
          this._currentEpubAnchor = anchor;
        }
        this.recalcPages();
      } else {
        this.recomputeGlobalPagination();
        this.recalcPages();
        let targetPageIdx = this.currentPageIndex;
        if (anchor) {
          const resolvedPage = this.resolveEpubAnchorToPage(anchor);
          if (typeof resolvedPage === "number") {
            targetPageIdx = resolvedPage;
          }
          this._currentEpubAnchor = anchor;
        }
        this.goToPage(targetPageIdx, null, true, { isReflow: true });
      }
      this.renderScrubberTicks();
      this.ruler?.refreshLines();
      if (this.ruler?.wordTracking) {
        this.ruler.refreshWords?.();
      }
      this.ruler?.applyPosition();
    };

    const onPdfViewportResize = () => {
      if (window.visualViewport && window.visualViewport.scale > 1.02) return;
      if (this.isPdfMode && this.pdfLoader && !this.dom.viewReader.classList.contains("is-hidden")) {
        this.schedulePdfViewportRelayout();
      } else if (!this.isPdfMode && this.currentBook && !this.dom.viewReader.classList.contains("is-hidden")) {
        this._cachedColumnStep = null;
        requestAnimationFrame(() => reflowEpubFromAnchor());
      }
    };

    window.addEventListener("resize", () => {
      this._cachedColumnStep = null;
      if (this.settings.columnsMode === "auto") {
        const newCols = this.resolveEffectiveColumnCount();
        if (newCols !== lastEffectiveCols) {
          lastEffectiveCols = newCols;
          this.applySettings();
          return;
        }
      }
      if (this.isPdfMode && this.pdfLoader && !this.dom.viewReader.classList.contains("is-hidden")) {
        this.schedulePdfViewportRelayout();
        return;
      }
      if (this.currentBook && !this.dom.viewReader.classList.contains("is-hidden")) {
        reflowEpubFromAnchor();
      }
    });

    window.addEventListener("orientationchange", () => {
      onPdfViewportResize();
      if (!this.isPdfMode && this.currentBook && !this.dom.viewReader.classList.contains("is-hidden")) {
        setTimeout(() => {
          this._cachedColumnStep = null;
          reflowEpubFromAnchor();
        }, 120);
      }
    }, { passive: true });
    if (window.visualViewport) {
      window.visualViewport.addEventListener("resize", onPdfViewportResize, { passive: true });
    }

    try {
      const mobileMedia = window.matchMedia("(max-width: 600px)");
      const handleMobileChange = () => {
        if (this.currentBook && this.dom.viewReader && !this.dom.viewReader.classList.contains("is-hidden")) {
          this.updatePageUI();
        }
      };
      if (typeof mobileMedia.addEventListener === "function") {
        mobileMedia.addEventListener("change", handleMobileChange);
      } else if (typeof mobileMedia.addListener === "function") {
        mobileMedia.addListener(handleMobileChange);
      }
    } catch (_) {}

    // Tracker události
    tracker.subscribe((event) => {
      if (event.type === "tick" || event.type === "progress") {
        if (this.dom.wpmBadge) this.dom.wpmBadge.textContent = `${event.wpm} WPM`;
        this.updateEtrBadge();
      } else if (event.type === "idleChange") {
        if (this.dom.wpmBadge) this.dom.wpmBadge.classList.toggle("is-idle", event.isIdle);
      }
    });

    // 3. Postranní panely a modály
    // Izolace událostí pro lišty, panely nastavení a modální okna proti nechtěnému otáčení stránek
    const uiContainers = [
      document.getElementById("reader-header"),
      document.getElementById("paged-footer-bar"),
      document.querySelector(".library-header"),
      document.querySelector(".top-navbar"),
      document.getElementById("settings-drawer"),
      document.getElementById("toc-drawer"),
      document.getElementById("search-drawer"),
      document.getElementById("drawer-backdrop"),
      document.getElementById("stats-modal"),
      document.querySelector(".modal-content"),
      document.getElementById("ruler-btn-group"),
      document.getElementById("ruler-toggle-btn"),
      document.getElementById("ruler-split-pill"),
      document.getElementById("btn-reader-menu-fab"),
      document.getElementById("reader-floating-dock"),
      document.getElementById("footer-actions-group"),
      document.getElementById("footer-scrubber-slot"),
      document.getElementById("pill-scrubber-container"),
      document.getElementById("ruler-quick-popover"),
      document.getElementById("font-dropdown-menu"),
      document.getElementById("account-menu-wrapper"),
      document.getElementById("account-popover"),
      document.getElementById("auth-screen"),
      document.getElementById("auth-password-modal")
    ].filter(Boolean);

    uiContainers.forEach((container) => {
      ["pointerdown", "pointermove", "pointerup", "touchstart", "touchmove", "touchend", "click"].forEach((eventType) => {
        container.addEventListener(eventType, (e) => {
          if (eventType === "click" && container.id === "reader-header") {
            if (this.dom.rulerQuickPopover && !this.dom.rulerQuickPopover.classList.contains("is-hidden")) {
              if (!this.dom.rulerBtnGroup || !this.dom.rulerBtnGroup.contains(e.target)) {
                this.dom.rulerQuickPopover.classList.add("is-hidden");
                if (this.dom.btnRulerQuickMenu) this.dom.btnRulerQuickMenu.setAttribute("aria-expanded", "false");
              }
            }
          }
          e.stopPropagation();
        }, { passive: eventType !== "touchmove" });
      });
    });

    if (this.dom.drawerBackdrop) {
      const _closeAllDrawers = (e) => {
        e.preventDefault();
        e.stopPropagation();
        // Suppress any leaked page-turn gesture that follows the closing tap/click
        this.isNavigating = true;
        setTimeout(() => { this.isNavigating = false; }, 300);
        this.closeDrawer("toc");
        this.closeDrawer("settings");
        this.closeDrawer("search");
      };
      // "click" covers mouse and synthesised iPad click events
      this.dom.drawerBackdrop.addEventListener("click", _closeAllDrawers);
      // "touchend" as fallback: iOS can suppress the synthesised click when
      // a prior touchstart on a different element called stopPropagation
      this.dom.drawerBackdrop.addEventListener("touchend", _closeAllDrawers, { passive: false });
    }

    if (this.dom.btnToggleSettingsLib) {
      this.dom.btnToggleSettingsLib.addEventListener("click", () => this.toggleDrawer("settings"));
    }

    if (this.dom.btnToggleStatsLib) {
      this.dom.btnToggleStatsLib.addEventListener("click", () => this.openStatsModal());
    }

    if (this.dom.btnCloudSync) {
      this.dom.btnCloudSync.addEventListener("click", () => this.handleManualCloudSync());
    }

    this.bindAuthEvents();

    if (this.dom.btnToggleToc) {
      this.dom.btnToggleToc.addEventListener("click", (e) => {
        e.stopPropagation();
        e.preventDefault();
        this.toggleDrawer("toc");
      });
    }
    if (this.dom.btnCloseToc) {
      this.dom.btnCloseToc.addEventListener("click", (e) => {
        e.stopPropagation();
        e.preventDefault();
        this.closeDrawer("toc");
      });
    }

    if (this.dom.btnToggleSettings) {
      this.dom.btnToggleSettings.addEventListener("click", (e) => {
        e.stopPropagation();
        e.preventDefault();
        this.toggleDrawer("settings");
      });
    }
    if (this.dom.btnCloseSettings) {
      this.dom.btnCloseSettings.addEventListener("click", (e) => {
        e.stopPropagation();
        e.preventDefault();
        this.closeDrawer("settings");
      });
    }

    // Přepínání záložek v panelu nastavení (Bottom Sheet Tabs)
    const settingsTabs = this.dom.settingsDrawer?.querySelectorAll(".settings-tab-btn");
    if (settingsTabs) {
      settingsTabs.forEach(tabBtn => {
        tabBtn.addEventListener("click", (e) => {
          e.stopPropagation();
          const targetPaneId = tabBtn.dataset.tab;
          this.switchToSettingsTab(targetPaneId);
        });
      });
    }

    // Drag handle pro zavření spodního panelu
    const dragHandle = this.dom.settingsDrawer?.querySelector(".bottom-sheet-drag-handle");
    if (dragHandle) {
      dragHandle.addEventListener("click", (e) => {
        e.stopPropagation();
        this.closeDrawer("settings");
      });
      let touchStartY = 0;
      dragHandle.addEventListener("touchstart", (e) => {
        touchStartY = e.touches[0].clientY;
      }, { passive: true });
      dragHandle.addEventListener("touchend", (e) => {
        const touchEndY = e.changedTouches[0].clientY;
        if (touchEndY - touchStartY > 35) {
          this.closeDrawer("settings");
        }
      }, { passive: true });
    }

    if (this.dom.btnToggleSearch) {
      this.dom.btnToggleSearch.addEventListener("click", (e) => {
        e.stopPropagation();
        e.preventDefault();
        this.toggleDrawer("search");
      });
    }
    if (this.dom.btnCloseSearch) {
      this.dom.btnCloseSearch.addEventListener("click", (e) => {
        e.stopPropagation();
        e.preventDefault();
        this.closeDrawer("search");
      });
    }
    if (this.dom.btnClearSearch) {
      this.dom.btnClearSearch.addEventListener("click", () => this.clearSearch());
    }
    if (this.dom.inputBookSearch) {
      this.dom.inputBookSearch.addEventListener("input", () => this.handleSearchInput());
      this.dom.inputBookSearch.addEventListener("keydown", (e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          this.executeSearch();
        }
      });
    }
    if (this.dom.searchResultsList) {
      this.dom.searchResultsList.addEventListener("click", (e) => {
        const item = e.target.closest(".search-result-item");
        if (item) {
          const chIdx = parseInt(item.dataset.chapter, 10);
          const q = item.dataset.query || "";
          const occIdx = parseInt(item.dataset.occurrence || "0", 10) || 0;
          this.navigateToSearchResult(chIdx, q, occIdx);
        }
      });
    }

    if (this.dom.btnToggleStats) {
      this.dom.btnToggleStats.addEventListener("click", (e) => {
        e.stopPropagation();
        e.preventDefault();
        this.openStatsModal();
      });
    }
    if (this.dom.btnCloseStats) {
      this.dom.btnCloseStats.addEventListener("click", (e) => {
        e.stopPropagation();
        e.preventDefault();
        this.closeStatsModal();
      });
    }
    if (this.dom.statsModal) {
      this.dom.statsModal.addEventListener("click", (e) => {
        if (e.target === this.dom.statsModal) this.closeStatsModal();
      });
    }

    // Pravítko toggle tlačítko v hlavičce
    if (this.dom.btnToggleRuler) {
      ["pointerdown", "touchstart"].forEach((evt) => {
        this.dom.btnToggleRuler.addEventListener(evt, (e) => {
          e.stopPropagation();
        }, { passive: true });
      });
      this.dom.btnToggleRuler.addEventListener("click", (e) => {
        e.stopPropagation();
        e.preventDefault();
        this.toggleRuler();
      });
    }

    // Rychlé nastavení pravítka (Popover)
    if (this.dom.btnRulerQuickMenu && this.dom.rulerQuickPopover) {
      ["pointerdown", "touchstart"].forEach((evt) => {
        this.dom.btnRulerQuickMenu.addEventListener(evt, (e) => {
          e.stopPropagation();
        }, { passive: true });
        this.dom.rulerQuickPopover.addEventListener(evt, (e) => {
          e.stopPropagation();
        }, { passive: true });
      });

      this.dom.btnRulerQuickMenu.addEventListener("click", (e) => {
        e.stopPropagation();
        e.preventDefault();
        const isHidden = this.dom.rulerQuickPopover.classList.contains("is-hidden");
        if (isHidden) {
          // Zavřít menu dock pokud je otevřený
          if (this.dom.readerFloatingDock && !this.dom.readerFloatingDock.classList.contains("is-hidden")) {
            this.dom.readerFloatingDock.classList.add("is-hidden");
            if (this.dom.btnReaderMenuFab) {
              this.dom.btnReaderMenuFab.classList.remove("active");
              this.dom.btnReaderMenuFab.setAttribute("aria-expanded", "false");
            }
          }
          this.syncRulerPopoverPlacement();
          this.dom.rulerQuickPopover.classList.remove("is-hidden");
          this.dom.btnRulerQuickMenu.setAttribute("aria-expanded", "true");
          if (this.dom.rulerSplitPill) this.dom.rulerSplitPill.classList.add("is-popover-open");
          this.updateRulerToggleButtonUI();
          this.updateRulerSettingsVisibility(this.settings?.ruler?.style || this.settings?.ruler?.mode, this.settings?.ruler?.focusMode, this.isPdfMode);
          this.setPdfRulerUIVisibility(this.isPdfMode);
          if (this.isPdfMode && this.currentBook?.pdfRulerConfig) {
            this.syncPdfRulerUI(this.currentBook.pdfRulerConfig);
          }
          this.syncAllRangeFills();
          this.syncAllSegmentedBubbles(true);
          requestAnimationFrame(() => {
            this.syncAllSegmentedBubbles(true);
            requestAnimationFrame(() => {
              this.syncAllSegmentedBubbles(true);
            });
          });
        } else {
          this.dom.rulerQuickPopover.classList.add("is-hidden");
          this.dom.btnRulerQuickMenu.setAttribute("aria-expanded", "false");
          if (this.dom.rulerSplitPill) this.dom.rulerSplitPill.classList.remove("is-popover-open");
        }
      });

      ["pointerdown", "pointermove", "pointerup", "touchstart", "touchmove", "touchend", "click"].forEach((evt) => {
        this.dom.rulerQuickPopover.addEventListener(evt, (e) => {
          e.stopPropagation();
        }, { passive: evt !== "touchmove" });
      });

      // Zavření popoveru kliknutím mimo (outside-click dismiss) — capture fáze, nejvyšší priorita.
      // Používáme pointerdown místo click, aby se zavření stalo před jakýmkoliv bubble handlerem.
      document.addEventListener("pointerdown", (e) => {
        if (!this.dom.rulerQuickPopover || this.dom.rulerQuickPopover.classList.contains("is-hidden")) return;
        // Pokud klik zasáhl samotný popover nebo tlačítko (►chevron), nic neděláme
        const insidePopover = this.dom.rulerQuickPopover.contains(e.target);
        const insideBtn = this.dom.btnRulerQuickMenu && this.dom.btnRulerQuickMenu.contains(e.target);
        if (insidePopover || insideBtn) return;
        // Klik je venku → okamžitě zavřít a potlačit veškerou navigaci
        e.preventDefault();
        e.stopPropagation();
        this.dom.rulerQuickPopover.classList.add("is-hidden");
        if (this.dom.btnRulerQuickMenu) this.dom.btnRulerQuickMenu.setAttribute("aria-expanded", "false");
        if (this.dom.rulerSplitPill) this.dom.rulerSplitPill.classList.remove("is-popover-open");
        // Krátký navigační zámek aby zavírací klik nespustil otočení stránky ani krokování pravítka
        this.isNavigating = true;
        setTimeout(() => { this.isNavigating = false; }, 300);
      }, { capture: true });

      // Stejný handler pro touchstart (iPad – pointerdown může být passive v některých kontextech)
      document.addEventListener("touchstart", (e) => {
        if (!this.dom.rulerQuickPopover || this.dom.rulerQuickPopover.classList.contains("is-hidden")) return;
        const insidePopover = this.dom.rulerQuickPopover.contains(e.target);
        const insideBtn = this.dom.btnRulerQuickMenu && this.dom.btnRulerQuickMenu.contains(e.target);
        if (insidePopover || insideBtn) return;
        e.preventDefault();
        e.stopPropagation();
        this.dom.rulerQuickPopover.classList.add("is-hidden");
        if (this.dom.btnRulerQuickMenu) this.dom.btnRulerQuickMenu.setAttribute("aria-expanded", "false");
        if (this.dom.rulerSplitPill) this.dom.rulerSplitPill.classList.remove("is-popover-open");
        this.isNavigating = true;
        setTimeout(() => { this.isNavigating = false; }, 300);
      }, { capture: true, passive: false });
    }

    // Plovoucí dock rychlých akcí (Menu FAB & Dock)
    if (this.dom.btnReaderMenuFab && this.dom.readerFloatingDock) {
      ["pointerdown", "touchstart"].forEach((evt) => {
        this.dom.btnReaderMenuFab.addEventListener(evt, (e) => {
          e.stopPropagation();
        }, { passive: true });
        this.dom.readerFloatingDock.addEventListener(evt, (e) => {
          e.stopPropagation();
        }, { passive: true });
      });

      this.dom.btnReaderMenuFab.addEventListener("click", (e) => {
        e.stopPropagation();
        e.preventDefault();
        const isHidden = this.dom.readerFloatingDock.classList.contains("is-hidden");
        if (isHidden) {
          // Zavřít popover pravítka pokud je otevřený
          if (this.dom.rulerQuickPopover && !this.dom.rulerQuickPopover.classList.contains("is-hidden")) {
            this.dom.rulerQuickPopover.classList.add("is-hidden");
            if (this.dom.btnRulerQuickMenu) this.dom.btnRulerQuickMenu.setAttribute("aria-expanded", "false");
          }
          this.dom.readerFloatingDock.classList.remove("is-hidden");
          this.dom.btnReaderMenuFab.classList.add("active");
          this.dom.btnReaderMenuFab.setAttribute("aria-expanded", "true");
          this.updatePillScrubberUI();
        } else {
          this.closeFloatingDock();
        }
      });

      this.dom.readerFloatingDock.addEventListener("click", (e) => {
        e.stopPropagation();
      });
    }

    if (this.dom.btnMenuSettings) {
      this.dom.btnMenuSettings.addEventListener("click", (e) => {
        e.stopPropagation();
        e.preventDefault();
        this.closeFloatingDock();
        this.toggleDrawer("settings");
      });
    }

    if (this.dom.btnMenuStats) {
      this.dom.btnMenuStats.addEventListener("click", (e) => {
        e.stopPropagation();
        e.preventDefault();
        this.closeFloatingDock();
        this.openStatsModal();
      });
    }

    if (this.dom.btnMenuToc) {
      this.dom.btnMenuToc.addEventListener("click", (e) => {
        e.stopPropagation();
        e.preventDefault();
        if (this.wasPillScrubbing) {
          return;
        }
        this.closeFloatingDock();
        this.toggleDrawer("toc");
      });
    }

    if (this.dom.btnMenuSearch) {
      this.dom.btnMenuSearch.addEventListener("click", (e) => {
        e.stopPropagation();
        e.preventDefault();
        this.closeFloatingDock();
        this.toggleDrawer("search");
      });
    }

    const _handleOutsideTap = (e) => {
      if (this.isPillScrubbing || this.wasPillScrubbing) return;
      const target = (e.touches && e.touches[0]?.target) || (e.changedTouches && e.changedTouches[0]?.target) || e.target;
      if (this.dom.rulerQuickPopover && !this.dom.rulerQuickPopover.classList.contains("is-hidden")) {
        const insideRuler = (this.dom.rulerSplitPill && this.dom.rulerSplitPill.contains(target)) ||
                            (this.dom.rulerBtnGroup && this.dom.rulerBtnGroup.contains(target));
        if (!insideRuler) {
          this.dom.rulerQuickPopover.classList.add("is-hidden");
          if (this.dom.btnRulerQuickMenu) this.dom.btnRulerQuickMenu.setAttribute("aria-expanded", "false");
        }
      }
      if (this.dom.readerFloatingDock && !this.dom.readerFloatingDock.classList.contains("is-hidden")) {
        const insideDock = (this.dom.readerFloatingDock && this.dom.readerFloatingDock.contains(target)) ||
                           (this.dom.btnReaderMenuFab && this.dom.btnReaderMenuFab.contains(target));
        if (!insideDock) {
          this.closeFloatingDock();
        }
      }
    };
    document.addEventListener("click", _handleOutsideTap);
    document.addEventListener("touchend", _handleOutsideTap, { passive: true });

    const bindRulerSettingAction = (el, action) => {
      if (!el) return;
      let lastTrigger = 0;
      const trigger = (e) => {
        const now = Date.now();
        if (now - lastTrigger < 250) {
          if (e && e.cancelable) e.preventDefault();
          if (e) e.stopPropagation();
          return;
        }
        lastTrigger = now;
        action(e);
      };

      el.addEventListener("pointerup", (e) => {
        if (e.pointerType === "pen" || e.pointerType === "touch") {
          const rect = el.getBoundingClientRect();
          if (
            e.clientX >= rect.left - 10 &&
            e.clientX <= rect.right + 10 &&
            e.clientY >= rect.top - 10 &&
            e.clientY <= rect.bottom + 10
          ) {
            trigger(e);
          }
        }
      });

      el.addEventListener("click", (e) => {
        trigger(e);
      });
    };

    const popoverSnapToggle = this.dom.popoverRulerSnapToggle || document.getElementById("popover-ruler-snap") || document.getElementById("popover-ruler-snap-toggle");
    if (popoverSnapToggle) {
      const handlePopoverSnap = (e) => {
        if (this.isPdfMode && this.isImageOnlyPdf) return;
        if (e) {
          e.stopPropagation();
          if (e.target && e.target.tagName !== "INPUT" && e.cancelable) {
            e.preventDefault();
          }
        }
        const nextVal = !(this.settings.ruler.snapToLines !== false);
        this.settings.ruler.snapToLines = nextVal;
        if (typeof storage.saveSetting === "function") {
          storage.saveSetting("rulerSnapToLines", nextVal);
        }
        if (this.ruler) {
          this.ruler.setSnapToLines(nextVal);
        }
        this.updateRulerToggleButtonUI();
        storage.saveSettings(this.settings);
      };
      bindRulerSettingAction(popoverSnapToggle, handlePopoverSnap);
      if (popoverSnapToggle.tagName === "INPUT") {
        popoverSnapToggle.addEventListener("change", handlePopoverSnap);
      }
    }

    if (this.dom.popoverModeLine) {
      bindRulerSettingAction(this.dom.popoverModeLine, (e) => {
        if (e && e.cancelable) e.preventDefault();
        if (e) e.stopPropagation();
        this.setRulerModeType("line");
      });
    }

    if (this.dom.popoverModeWord) {
      bindRulerSettingAction(this.dom.popoverModeWord, (e) => {
        if (e && e.cancelable) e.preventDefault();
        if (e) e.stopPropagation();
        if (this.isPdfMode && this.isImageOnlyPdf) return;
        this.setRulerModeType("word");
      });
    }

    document.querySelectorAll("[data-ruler-mode-type]").forEach(btn => {
      if (btn !== this.dom.popoverModeLine && btn !== this.dom.popoverModeWord) {
        bindRulerSettingAction(btn, (e) => {
          if (e && e.cancelable) e.preventDefault();
          if (e) e.stopPropagation();
          if (this.isPdfMode && this.isImageOnlyPdf && btn.dataset.rulerModeType === "word") return;
          this.setRulerModeType(btn.dataset.rulerModeType || "line");
        });
      }
    });

    if (this.dom.popoverStyleButtons) {
      this.dom.popoverStyleButtons.forEach(btn => {
        bindRulerSettingAction(btn, (e) => {
          if (e && e.cancelable) e.preventDefault();
          if (e) e.stopPropagation();
          const targetBtn = (e && e.target && e.target.closest) ? (e.target.closest('[data-ruler-style]') || btn) : btn;
          const newStyle = targetBtn ? targetBtn.dataset.rulerStyle : null;
          this.setRulerStyle(newStyle);
        });
      });
    }

    if (this.dom.popoverFocusButtons) {
      this.dom.popoverFocusButtons.forEach(btn => {
        bindRulerSettingAction(btn, (e) => {
          if (e && e.cancelable) e.preventDefault();
          if (e) e.stopPropagation();
          const targetBtn = (e && e.target && e.target.closest) ? (e.target.closest('[data-ruler-focus]') || btn) : btn;
          const newFocus = targetBtn ? targetBtn.dataset.rulerFocus : null;
          this.setRulerFocusMode(newFocus);
        });
      });
    }

    if (this.dom.popoverColorButtons) {
      this.dom.popoverColorButtons.forEach(btn => {
        bindRulerSettingAction(btn, (e) => {
          if (e && e.cancelable) e.preventDefault();
          if (e) e.stopPropagation();
          const targetBtn = (e && e.target && e.target.closest) ? (e.target.closest('[data-ruler-color]') || btn) : btn;
          const newColor = targetBtn ? targetBtn.dataset.rulerColor : null;
          if (!newColor) return;
          if (!this.settings.ruler) this.settings.ruler = {};
          this.settings.ruler.color = newColor;
          if (this.ruler) {
            this.ruler.setColor(newColor);
          }
          this.updateRulerToggleButtonUI();
          storage.saveSettings(this.settings);
        });
      });
    }

    // Popover rozšířené nastavení: Výška / tloušťka pravítka
    if (this.dom.popoverSliderRulerHeight) {
      this.dom.popoverSliderRulerHeight.addEventListener("input", (e) => {
        e.stopPropagation();
        const val = parseInt(e.target.value, 10);
        this.settings.ruler.height = val;
        this.ruler.setHeight(val);
        this.updateRulerHeightUI();
        storage.saveSettings(this.settings);
      });
    }

    // Popover rozšířené nastavení: Intenzita ztmavení okolí
    if (this.dom.popoverSliderRulerOpacity) {
      this.dom.popoverSliderRulerOpacity.addEventListener("input", (e) => {
        e.stopPropagation();
        const val = parseInt(e.target.value, 10);
        this.settings.ruler.dimOpacity = val / 100;
        this.ruler.setDimOpacity(this.settings.ruler.dimOpacity);
        if (this.dom.sliderRulerOpacity) {
          this.dom.sliderRulerOpacity.value = val;
          this.updateRangeFill?.(this.dom.sliderRulerOpacity);
        }
        if (this.dom.valRulerOpacity) this.dom.valRulerOpacity.textContent = `${val}%`;
        if (this.dom.popoverValRulerOpacity) this.dom.popoverValRulerOpacity.textContent = `${val}%`;
        storage.saveSettings(this.settings);
      });
    }

    const bindIntensitySliders = (popoverSlider, popoverValEl, drawerSlider, drawerValEl, key, setter) => {
      const applyVal = (raw) => {
        const val = parseInt(raw, 10);
        if (!Number.isFinite(val)) return;
        if (!this.settings.ruler) this.settings.ruler = {};
        this.settings.ruler[key] = val;
        if (this.ruler && typeof this.ruler[setter] === "function") {
          this.ruler[setter](val);
        }
        if (popoverSlider) {
          popoverSlider.value = val;
          this.updateRangeFill?.(popoverSlider);
        }
        if (drawerSlider) {
          drawerSlider.value = val;
          this.updateRangeFill?.(drawerSlider);
        }
        if (popoverValEl) popoverValEl.textContent = `${val}%`;
        if (drawerValEl) drawerValEl.textContent = `${val}%`;
        storage.saveSettings(this.settings);
      };
      if (popoverSlider) {
        popoverSlider.addEventListener("input", (e) => {
          e.stopPropagation();
          applyVal(e.target.value);
        });
      }
      if (drawerSlider) {
        drawerSlider.addEventListener("input", (e) => {
          applyVal(e.target.value);
        });
      }
    };

    bindIntensitySliders(
      this.dom.popoverSliderRulerLineIntensity,
      this.dom.popoverValRulerLineIntensity,
      this.dom.sliderRulerLineIntensity,
      this.dom.valRulerLineIntensity,
      "lineIntensity",
      "setLineIntensity"
    );

    bindIntensitySliders(
      this.dom.popoverSliderRulerWordIntensity,
      this.dom.popoverValRulerWordIntensity,
      this.dom.sliderRulerWordIntensity,
      this.dom.valRulerWordIntensity,
      "wordIntensity",
      "setWordIntensity"
    );

    // Popover rozšířené nastavení: Způsob pohybu
    if (this.dom.popoverRulerFollowSelect) {
      this.dom.popoverRulerFollowSelect.addEventListener("change", (e) => {
        e.stopPropagation();
        let val = e.target.value;
        if (this.isPdfMode && this.isImageOnlyPdf && val === "keyboard") val = "mouse";
        this.settings.ruler.followMode = val;
        this.ruler.setFollowMode(val);
        if (this.dom.rulerFollowSelect) this.dom.rulerFollowSelect.value = val;
        this.updateRulerFollowModeUI();
        this.updateTouchZonesUI();
        storage.saveSettings(this.settings);
      });
    }

    // Popover rozšířené nastavení: Kalibrace pravítka pro PDF (výška a krok)
    if (this.dom.popoverPdfAutoHeight) {
      this.dom.popoverPdfAutoHeight.addEventListener("click", (e) => {
        if (e) {
          e.stopPropagation();
          if (e.target && e.target.tagName !== "INPUT") {
            e.preventDefault();
          }
        }
        this.togglePdfAutoHeight();
      });
    }

    if (this.dom.popoverSliderPdfHeight) {
      this.dom.popoverSliderPdfHeight.addEventListener("input", (e) => {
        e.stopPropagation();
        this.updatePdfRulerHeight(parseInt(e.target.value, 10));
      });
    }

    // 4. Události nastavení (Settings Events)
    this.dom.themeSelects.forEach(btn => {
      btn.addEventListener("click", () => {
        this.settings.theme = btn.dataset.theme;
        this.applySettings();
        storage.saveSettings(this.settings);
      });
    });

    // Dropdown písma (Google Docs style)
    if (this.dom.fontDropdownTrigger && this.dom.fontDropdownWrapper) {
      this.dom.fontDropdownTrigger.addEventListener("click", (e) => {
        e.stopPropagation();
        this.toggleFontDropdown();
      });

      document.addEventListener("click", (e) => {
        if (!this.dom.fontDropdownWrapper.contains(e.target) && !this.dom.fontDropdownMenu?.contains(e.target)) {
          this.closeFontDropdown();
        }
      });

      if (this.dom.settingsDrawer) {
        this.dom.settingsDrawer.addEventListener("click", (e) => {
          if (
            this.dom.fontDropdownWrapper.classList.contains("open") &&
            !this.dom.fontDropdownWrapper.contains(e.target) &&
            !this.dom.fontDropdownMenu?.contains(e.target)
          ) {
            this.closeFontDropdown();
          }
        });
      }

      document.addEventListener("keydown", (e) => {
        if (e.key === "Escape" && this.dom.fontDropdownWrapper.classList.contains("open")) {
          e.stopPropagation();
          this.closeFontDropdown();
          this.dom.fontDropdownTrigger.focus();
        }
      });
    }

    this.dom.fontSelects.forEach(btn => {
      btn.addEventListener("click", async (e) => {
        e.stopPropagation();
        const preFontAnchor = (!this.isPdfMode && this.currentBook && !this._isOpeningBook)
          ? (this.captureCurrentEpubAnchor() || this._currentEpubAnchor)
          : null;
        this._pendingReflowAnchor = preFontAnchor;

        const fontKey = btn.dataset.font;
        this.settings.fontFamily = fontKey;
        this.applySettings();
        storage.saveSettings(this.settings);
        this.closeFontDropdown();
        if (this.dom.fontDropdownTrigger) {
          this.dom.fontDropdownTrigger.focus();
        }

        this.handleTypographyOrLayoutChange(preFontAnchor);

        // Kalibrace po finálním načtení webfontů (Literata, OpenDyslexic atd.)
        if (document.fonts && document.fonts.ready) {
          try {
            await document.fonts.ready;
          } catch (_) {}
          this.handleTypographyOrLayoutChange(preFontAnchor);
        }
        this._pendingReflowAnchor = null;
      });
    });

    const beginSliderDrag = () => this.beginSliderDrag();
    const finishSliderDrag = () => this.finishSliderDrag();

    if (this.dom.sliderFontSize) {
      this.dom.sliderFontSize.addEventListener("input", (e) => {
        if (!this._isSliderDragging) beginSliderDrag();
        const val = parseInt(e.target.value, 10);
        this.settings.fontSize = val;
        if (this.dom.valFontSize) this.dom.valFontSize.textContent = `${val}px`;
        if (this._sliderCssRafId) cancelAnimationFrame(this._sliderCssRafId);
        this._sliderCssRafId = requestAnimationFrame(() => {
          this._sliderCssRafId = null;
          document.documentElement.style.setProperty("--reader-font-size", `${this.settings.fontSize}px`);
        });
        clearTimeout(this._sliderCommitTimer);
        this._sliderCommitTimer = setTimeout(() => finishSliderDrag(), 180);
      });
      this.dom.sliderFontSize.addEventListener("change", () => finishSliderDrag());
    }

    if (this.dom.sliderLineHeight) {
      this.dom.sliderLineHeight.addEventListener("input", (e) => {
        if (!this._isSliderDragging) beginSliderDrag();
        const val = parseFloat(e.target.value);
        this.settings.lineHeight = val;
        if (this.dom.valLineHeight) this.dom.valLineHeight.textContent = val.toFixed(1);
        if (this._sliderCssRafId) cancelAnimationFrame(this._sliderCssRafId);
        this._sliderCssRafId = requestAnimationFrame(() => {
          this._sliderCssRafId = null;
          document.documentElement.style.setProperty("--reader-line-height", this.settings.lineHeight);
        });
        clearTimeout(this._sliderCommitTimer);
        this._sliderCommitTimer = setTimeout(() => finishSliderDrag(), 180);
      });
      this.dom.sliderLineHeight.addEventListener("change", () => finishSliderDrag());
    }

    if (this.dom.sliderLetterSpacing) {
      this.dom.sliderLetterSpacing.addEventListener("input", (e) => {
        if (!this._isSliderDragging) beginSliderDrag();
        const val = parseFloat(e.target.value);
        this.settings.letterSpacing = val;
        if (this.dom.valLetterSpacing) this.dom.valLetterSpacing.textContent = `${val}px`;
        if (this._sliderCssRafId) cancelAnimationFrame(this._sliderCssRafId);
        this._sliderCssRafId = requestAnimationFrame(() => {
          this._sliderCssRafId = null;
          document.documentElement.style.setProperty("--reader-letter-spacing", `${this.settings.letterSpacing}px`);
        });
        clearTimeout(this._sliderCommitTimer);
        this._sliderCommitTimer = setTimeout(() => finishSliderDrag(), 180);
      });
      this.dom.sliderLetterSpacing.addEventListener("change", () => finishSliderDrag());
    }

    if (this.dom.sliderWordSpacing) {
      this.dom.sliderWordSpacing.addEventListener("input", (e) => {
        if (!this._isSliderDragging) beginSliderDrag();
        const val = parseFloat(e.target.value);
        this.settings.wordSpacing = val;
        if (this.dom.valWordSpacing) this.dom.valWordSpacing.textContent = `${val}px`;
        if (this._sliderCssRafId) cancelAnimationFrame(this._sliderCssRafId);
        this._sliderCssRafId = requestAnimationFrame(() => {
          this._sliderCssRafId = null;
          document.documentElement.style.setProperty("--reader-word-spacing", `${this.settings.wordSpacing}px`);
        });
        clearTimeout(this._sliderCommitTimer);
        this._sliderCommitTimer = setTimeout(() => finishSliderDrag(), 180);
      });
      this.dom.sliderWordSpacing.addEventListener("change", () => finishSliderDrag());
    }

    if (this.dom.sliderPageMargin) {
      this.dom.sliderPageMargin.addEventListener("input", (e) => {
        if (!this._isSliderDragging) beginSliderDrag();
        const val = parseInt(e.target.value, 10);
        this.settings.marginPercent = val;
        if (this.dom.valPageMargin) {
          this.dom.valPageMargin.textContent = `${val}%`;
        }
        if (this._sliderCssRafId) cancelAnimationFrame(this._sliderCssRafId);
        this._sliderCssRafId = requestAnimationFrame(() => {
          this._sliderCssRafId = null;
          const m = this.settings.marginPercent;
          const stageWidthVw = `${100 - (m * 2)}vw`;
          document.documentElement.style.setProperty("--reader-stage-width", stageWidthVw);
          const colGapVw = `${(m * 0.25).toFixed(2)}vw`;
          document.documentElement.style.setProperty("--col-gap", colGapVw);
        });
        clearTimeout(this._sliderCommitTimer);
        this._sliderCommitTimer = setTimeout(() => finishSliderDrag(), 180);
      });
      this.dom.sliderPageMargin.addEventListener("change", () => finishSliderDrag());
    }

    if (this.dom.columnSelects) {
      this.dom.columnSelects.forEach(btn => {
        btn.addEventListener("click", async () => {
          const preColAnchor = (!this.isPdfMode && this.currentBook && !this._isOpeningBook)
            ? (this.captureCurrentEpubAnchor() || this._currentEpubAnchor)
            : null;
          this._pendingReflowAnchor = preColAnchor;

          const mode = btn.dataset.columns || "auto";
          this.settings.columnsMode = mode;
          this._cachedColumnStep = null;
          storage.saveSettings(this.settings);
          this.applySettings();

          if (this.isPdfMode && this.pdfLoader) {
            this._pendingReflowAnchor = null;
            this.pdfLoader.setColumnsMode(mode);
            await this.pdfLoader.renderPage(this.pdfLoader.currentPage);
            this.updatePageUI();
            this.ruler?.refreshLines();
            if (this.ruler?.wordTracking) {
              this.ruler.refreshWords?.();
            }
            this.ruler?.applyPosition();
            return;
          }

          tracker.cancelCurrentPageDwell();
          requestAnimationFrame(() => {
            requestAnimationFrame(() => {
              this.invalidateMeasuredPagination();
              this.recomputeGlobalPagination();
              this.recalcPages();
              let targetPageIdx = this.currentPageIndex;
              if (preColAnchor && !this.isVerticalReadingMode()) {
                const resolvedPage = this.resolveEpubAnchorToPage(preColAnchor);
                if (typeof resolvedPage === "number") {
                  targetPageIdx = resolvedPage;
                }
                this._currentEpubAnchor = preColAnchor;
              }
              this._pendingReflowAnchor = null;
              this.goToPage(targetPageIdx, null, true, { isReflow: true });
              this.renderScrubberTicks();
              this.ruler?.refreshLines();
              if (this.ruler?.wordTracking) {
                this.ruler.refreshWords?.();
              }
              this.ruler?.applyPosition();
            });
          });
        });
      });
    }

    if (this.dom.readingModeSelects) {
      this.dom.readingModeSelects.forEach(btn => {
        btn.addEventListener("click", () => {
          const mode = btn.dataset.readingMode || "horizontal";
          this.applyReadingMode(mode);
        });
      });
    }


    if (this.dom.sliderContentWidth) {
      this.dom.sliderContentWidth.addEventListener("input", (e) => {
        const preAnchor = (!this.isPdfMode && this.currentBook && !this._isOpeningBook)
          ? (this._currentEpubAnchor || this.captureCurrentEpubAnchor())
          : null;
        this._pendingReflowAnchor = preAnchor;
        this.settings.contentWidth = parseInt(e.target.value, 10);
        this.applySettings();
        storage.saveSettings(this.settings);
        this.handleTypographyOrLayoutChange(preAnchor);
        this._pendingReflowAnchor = null;
      });
    }

    if (this.dom.btnAlignLeft) {
      this.dom.btnAlignLeft.addEventListener("click", () => {
        const preAnchor = (!this.isPdfMode && this.currentBook && !this._isOpeningBook)
          ? (this.captureCurrentEpubAnchor() || this._currentEpubAnchor)
          : null;
        this._pendingReflowAnchor = preAnchor;
        this.settings.textAlign = "left";
        this.applySettings();
        storage.saveSettings(this.settings);
        this.handleTypographyOrLayoutChange(preAnchor);
        this._pendingReflowAnchor = null;
      });
    }

    if (this.dom.btnAlignJustify) {
      this.dom.btnAlignJustify.addEventListener("click", () => {
        const preAnchor = (!this.isPdfMode && this.currentBook && !this._isOpeningBook)
          ? (this.captureCurrentEpubAnchor() || this._currentEpubAnchor)
          : null;
        this._pendingReflowAnchor = preAnchor;
        this.settings.textAlign = "justify";
        this.applySettings();
        storage.saveSettings(this.settings);
        this.handleTypographyOrLayoutChange(preAnchor);
        this._pendingReflowAnchor = null;
      });
    }

    // Pravítko nastavení události - tlačítkové přepínače (Switch buttons)
    if (this.dom.rulerToggle) {
      this.dom.rulerToggle.addEventListener("click", () => {
        const nextVal = !(this.settings.showRulerButton !== false);
        this.settings.showRulerButton = nextVal;
        this.setSwitchState(this.dom.rulerToggle, nextVal);
        const rulerContainer = this.dom.rulerToggleBtn || this.dom.rulerSplitPill;
        if (rulerContainer && rulerContainer.style) {
          rulerContainer.style.display = nextVal ? "flex" : "none";
          rulerContainer.classList?.toggle?.("is-hidden", !nextVal);
        }
        if (!nextVal && this.ruler?.enabled) {
          this.ruler.setEnabled(false);
          this.settings.ruler.enabled = false;
        }
        this.updateRulerToggleButtonUI();
        storage.saveSettings(this.settings);
      });
    }

    const drawerSnapToggle = this.dom.rulerSnapSetting || document.getElementById("setting-ruler-snap") || document.getElementById("ruler-snap-setting");
    if (drawerSnapToggle) {
      const handleDrawerSnap = (e) => {
        if (this.isPdfMode && this.isImageOnlyPdf) return;
        if (e) {
          e.stopPropagation();
          if (e.type === "click" && e.target && e.target.tagName !== "INPUT") {
            e.preventDefault();
          }
        }
        const nextVal = !(this.settings.ruler.snapToLines !== false);
        this.settings.ruler.snapToLines = nextVal;
        if (typeof storage.saveSetting === "function") {
          storage.saveSetting("rulerSnapToLines", nextVal);
        }
        if (this.ruler) {
          this.ruler.setSnapToLines(nextVal);
        }
        this.updateRulerToggleButtonUI();
        storage.saveSettings(this.settings);
      };
      bindRulerSettingAction(drawerSnapToggle, handleDrawerSnap);
      if (drawerSnapToggle.tagName === "INPUT") {
        drawerSnapToggle.addEventListener("change", handleDrawerSnap);
      }
    }

    if (this.dom.rulerWordTrackingSetting) {
      bindRulerSettingAction(this.dom.rulerWordTrackingSetting, (e) => {
        if (e && e.cancelable) e.preventDefault();
        if (e) e.stopPropagation();
        const nextVal = !(this.settings.ruler.wordTracking ?? false);
        this.setWordTracking(nextVal);
      });
    }

    if (this.dom.settingPencilFlick) {
      this.dom.settingPencilFlick.addEventListener("click", () => {
        const nextVal = !(this.settings.pencilFlickNavigation !== false);
        this.settings.pencilFlickNavigation = nextVal;
        this.setSwitchState(this.dom.settingPencilFlick, nextVal);
        if (this.ruler) {
          this.ruler.setPenFlickEnabled(nextVal);
        }
        storage.saveSettings(this.settings);
      });
    }

    if (this.dom.rulerModeSelects) {
      this.dom.rulerModeSelects.forEach(btn => {
        bindRulerSettingAction(btn, (e) => {
          if (e && e.cancelable) e.preventDefault();
          if (e) e.stopPropagation();
          const targetBtn = (e && e.target && e.target.closest) ? (e.target.closest('[data-ruler-mode], [data-ruler-style]') || btn) : btn;
          const newStyle = targetBtn ? (targetBtn.dataset.rulerStyle || targetBtn.dataset.rulerMode) : null;
          this.setRulerStyle(newStyle);
        });
      });
    }

    if (this.dom.drawerFocusButtons) {
      this.dom.drawerFocusButtons.forEach(btn => {
        bindRulerSettingAction(btn, (e) => {
          if (e && e.cancelable) e.preventDefault();
          if (e) e.stopPropagation();
          const targetBtn = (e && e.target && e.target.closest) ? (e.target.closest('[data-ruler-focus]') || btn) : btn;
          let newFocus = targetBtn ? targetBtn.dataset.rulerFocus : null;
          this.setRulerFocusMode(newFocus);
        });
      });
    }

    if (this.dom.rulerColorSelects) {
      this.dom.rulerColorSelects.forEach(btn => {
        bindRulerSettingAction(btn, (e) => {
          if (e && e.cancelable) e.preventDefault();
          if (e) e.stopPropagation();
          const targetBtn = (e && e.target && e.target.closest) ? (e.target.closest('[data-ruler-color]') || btn) : btn;
          const newColor = targetBtn ? targetBtn.dataset.rulerColor : null;
          if (!newColor) return;
          if (!this.settings.ruler) this.settings.ruler = {};
          this.settings.ruler.color = newColor;
          if (this.ruler) {
            this.ruler.setColor(newColor);
          }
          this.updateRulerToggleButtonUI();
          storage.saveSettings(this.settings);
        });
      });
    }

    if (this.dom.sliderRulerHeight) {
      this.dom.sliderRulerHeight.addEventListener("input", (e) => {
        const val = parseInt(e.target.value, 10);
        this.settings.ruler.height = val;
        this.ruler.setHeight(val);
        this.updateRulerHeightUI();
        storage.saveSettings(this.settings);
      });
    }

    if (this.dom.sliderRulerOpacity) {
      this.dom.sliderRulerOpacity.addEventListener("input", (e) => {
        const val = parseInt(e.target.value, 10);
        this.settings.ruler.dimOpacity = val / 100;
        this.ruler.setDimOpacity(this.settings.ruler.dimOpacity);
        if (this.dom.popoverSliderRulerOpacity) this.dom.popoverSliderRulerOpacity.value = val;
        if (this.dom.valRulerOpacity) this.dom.valRulerOpacity.textContent = `${val}%`;
        if (this.dom.popoverValRulerOpacity) this.dom.popoverValRulerOpacity.textContent = `${val}%`;
        storage.saveSettings(this.settings);
      });
    }

    if (this.dom.rulerFollowSelect) {
      this.dom.rulerFollowSelect.addEventListener("change", (e) => {
        let val = e.target.value;
        if (this.isPdfMode && this.isImageOnlyPdf && val === "keyboard") val = "mouse";
        this.settings.ruler.followMode = val;
        this.ruler.setFollowMode(val);
        if (this.dom.popoverRulerFollowSelect) this.dom.popoverRulerFollowSelect.value = val;
        this.updateRulerFollowModeUI();
        this.updateRulerToggleButtonUI();
        this.updateTouchZonesUI();
        storage.saveSettings(this.settings);
      });
    }

    if (this.dom.rulerFollowButtons) {
      this.dom.rulerFollowButtons.forEach(btn => {
        bindRulerSettingAction(btn, (e) => {
          if (e) {
            e.stopPropagation();
            if (e.cancelable) e.preventDefault();
          }
          const val = btn.dataset.rulerFollow;
          if (!val) return;
          if (this.isPdfMode && this.isImageOnlyPdf && val === "keyboard") return;
          this.settings.ruler.followMode = val;
          this.ruler.setFollowMode(val);
          this.updateRulerFollowModeUI();
          this.updateRulerToggleButtonUI();
          this.updateTouchZonesUI();
          this.syncAllSegmentedBubbles(false);
          storage.saveSettings(this.settings);
        });
      });
    }

    if (this.dom.settingPdfAutoHeight) {
      this.dom.settingPdfAutoHeight.addEventListener("click", (e) => {
        if (e) {
          e.stopPropagation();
          if (e.target && e.target.tagName !== "INPUT") {
            e.preventDefault();
          }
        }
        this.togglePdfAutoHeight();
      });
    }

    if (this.dom.sliderPdfRulerHeight) {
      this.dom.sliderPdfRulerHeight.addEventListener("input", (e) => {
        this.updatePdfRulerHeight(parseInt(e.target.value, 10));
      });
    }

    // Přepínač zobrazení spodní lišty s postupem čtení
    if (this.dom.settingShowFooter) {
      this.dom.settingShowFooter.addEventListener("click", () => {
        const preAnchor = (!this.isPdfMode && this.currentBook && !this._isOpeningBook && !this.dom.viewReader?.classList.contains("is-hidden"))
          ? (this.captureCurrentEpubAnchor() || this._currentEpubAnchor)
          : null;
        const currentVal = localStorage.getItem('showProgressBar') !== null
          ? localStorage.getItem('showProgressBar') === 'true'
          : ((this.settings.showProgressBar !== undefined ? this.settings.showProgressBar : this.settings.showFooterBar) !== false);
        const val = !currentVal;
        this.settings.showFooterBar = val;
        this.settings.showProgressBar = val;
        localStorage.setItem('showProgressBar', String(val));
        this.setSwitchState(this.dom.settingShowFooter, val);
        document.body.classList.toggle("show-footer-bar", val);
        document.body.classList.toggle("hide-footer-bar", !val);
        this._cachedColumnStep = null;
        storage.saveSettings(this.settings);
        if (this.currentBook && !this.dom.viewReader.classList.contains("is-hidden")) {
          if (this.isPdfMode) {
            requestAnimationFrame(() => {
              this.updateScrubberUI();
              this.schedulePdfViewportRelayout({ immediate: true });
            });
            return;
          }
          requestAnimationFrame(() => {
            this.invalidateMeasuredPagination();
            this.recomputeGlobalPagination();
            this.recalcPages();
            let targetPageIdx = this.currentPageIndex;
            if (preAnchor && !this.isVerticalReadingMode()) {
              const resolvedPage = this.resolveEpubAnchorToPage(preAnchor);
              if (typeof resolvedPage === "number") {
                targetPageIdx = resolvedPage;
              }
              this._currentEpubAnchor = preAnchor;
            }
            this.goToPage(targetPageIdx, null, true, { isReflow: true });
            this.updateScrubberUI();
          });
        }
      });
    }

    // Přepínač Vzhled tekutého skla (Liquid Glass)
    if (this.dom.settingLiquidGlass) {
      this.dom.settingLiquidGlass.addEventListener("click", () => {
        const val = !this.settings.liquidGlassUi;
        this.settings.liquidGlassUi = val;
        this.setSwitchState(this.dom.settingLiquidGlass, val);
        document.body.classList.toggle("ui-liquid-glass", val);
        document.documentElement.classList.toggle("ui-liquid-glass", val);
        storage.saveSettings(this.settings);
        this.syncAllRangeFills();
      });
    }

    // Přepínač Textura pergamenu
    if (this.dom.settingParchmentTexture) {
      this.dom.settingParchmentTexture.addEventListener("click", () => {
        const val = !this.settings.parchmentTexture;
        this.settings.parchmentTexture = val;
        this.setSwitchState(this.dom.settingParchmentTexture, val);
        document.body.classList.toggle("parchment-texture", val);
        document.documentElement.classList.toggle("parchment-texture", val);
        storage.saveSettings(this.settings);
      });
    }

    // Přepínač rychlého čtení (Bionic reading)
    if (this.dom.settingFastReading) {
      this.dom.settingFastReading.addEventListener("click", () => {
        const val = !this.settings.fastReading;
        this.settings.fastReading = val;
        this.setSwitchState(this.dom.settingFastReading, val);
        storage.saveSettings(this.settings);
        this.applyFastReadingMode();
      });
    }

    // Export statistik
    if (this.dom.btnExportData) {
      this.dom.btnExportData.addEventListener("click", async () => {
        const stats = await ReadingTracker.computeGlobalStats();
        const sessions = await storage.getAllReadingSessions();
        const exportObj = {
          exportedAt: new Date().toISOString(),
          stats,
          readingSessions: sessions,
          sessions
        };
        const blob = new Blob([JSON.stringify(exportObj, null, 2)], { type: "application/json" });
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = `luminareader-stats-${new Date().toISOString().split("T")[0]}.json`;
        a.click();
        URL.revokeObjectURL(url);
      });
    }

    // Přepočítání a normalizace statistik
    if (this.dom.btnRecalcStats) {
      this.dom.btnRecalcStats.addEventListener("click", async () => {
        const labelEl = this.dom.btnRecalcStats.querySelector(".btn-recalc-label");
        try {
          this.dom.btnRecalcStats.disabled = true;
          if (labelEl) {
            labelEl.textContent = "Přepočítávám…";
          } else {
            this.dom.btnRecalcStats.textContent = "Přepočítávám…";
          }
          this._dailyChartWeekOffset = 0;
          this._wpmChartBatchOffset = 0;
          const res = await storage.recalculateAndNormalizeStats();
          if (supabaseSync && supabaseSync.isOnline()) {
            try {
              const allSessions = await storage.getAllReadingSessions();
              await supabaseSync.pushMultipleSessions(allSessions);
              await supabaseSync.syncStatsSummary();
            } catch (syncErr) {
              console.warn("Varování při cloudové synchronizaci přepočtených statistik:", syncErr);
            }
          }
          this.showToast(`Statistiky byly přepočítány a normalizovány (${res.normalizedCount} relací upraveno).`, "success");
          await this.openStatsModal();
        } catch (err) {
          console.error("Chyba při normalizaci statistik:", err);
          this.showToast("Chyba při normalizaci statistik.", "error");
        } finally {
          this.dom.btnRecalcStats.disabled = false;
          if (labelEl) {
            labelEl.textContent = "Přepočítat / Normalizovat data";
          } else {
            this.dom.btnRecalcStats.textContent = "Přepočítat / Normalizovat data";
          }
        }
      });
    }

    // Reset historie statistik čtení (bez smazání knih a nastavení)
    if (this.dom.btnResetStats) {
      this.dom.btnResetStats.addEventListener("click", async () => {
        const confirmed = window.confirm("Opravdu si přejete resetovat data čtení? Vaše uložené knihy a nastavení čtečky zůstanou plně zachovány.");
        if (!confirmed) return;
        try {
          this.dom.btnResetStats.disabled = true;
          this._dailyChartWeekOffset = 0;
          this._wpmChartBatchOffset = 0;

          // 1. Získat ID všech stávajících relací pro tombstones
          let existingIds = [];
          try {
            const sessions = await storage.getAllReadingSessions();
            existingIds = (sessions || []).map(s => String(s.sessionId || s.id || "").trim()).filter(Boolean);
          } catch (_) {}

          // 2. Lokální reset dat a záznam tombstones
          await storage.resetReadingStats();
          existingIds.forEach(id => storage.addDeletedSessionId(id));

          tracker.stopSession();
          if (this.currentBook) {
            tracker.resetBookProgress(this.currentBook.id);
            if (this.ruler) this.ruler.resetBookTracking(this.currentBook.id);
          }

          // 3. Cloudový soft-delete všech relací a nulování reading_stats_summary
          if (supabaseSync && supabaseSync.isOnline()) {
            try {
              await supabaseSync.clearCloudReadingStats(existingIds);
            } catch (cloudErr) {
              console.warn("Varování při resetování cloudových statistik:", cloudErr);
            }
          }
          this.showToast("Data čtení byla úspěšně resetována.", "success");
          await this.openStatsModal();
        } catch (err) {
          console.error("Chyba při resetování statistik:", err);
          this.showToast("Chyba při resetování statistik.", "error");
        } finally {
          this.dom.btnResetStats.disabled = false;
        }
      });
    }

    // Výběr čtecí relace v modálu statistik
    if (this.dom.sessionPickerSelect) {
      this.dom.sessionPickerSelect.addEventListener("change", (e) => {
        if (e.target.value) {
          this.selectSession(e.target.value);
        }
      });
    }

    // Interaktivní výběr relace kliknutím na bod v grafu historie WPM
    if (this.dom.wpmChartContainer) {
      this.dom.wpmChartContainer.addEventListener("session-select", (e) => {
        if (e.detail && e.detail.sessionId) {
          this.selectSession(e.detail.sessionId);
        }
      });
    }

    // Navigace historie denní aktivity (předchozí / následující týden)
    if (this.dom.btnDailyPrev) {
      this.dom.btnDailyPrev.addEventListener("click", () => {
        this.navigateDailyChart(-1);
      });
    }
    if (this.dom.btnDailyNext) {
      this.dom.btnDailyNext.addEventListener("click", () => {
        this.navigateDailyChart(1);
      });
    }

    // Navigace historie rychlosti WPM (starší / novější relace)
    if (this.dom.btnWpmPrev) {
      this.dom.btnWpmPrev.addEventListener("click", () => {
        this.navigateWpmChart(1);
      });
    }
    if (this.dom.btnWpmNext) {
      this.dom.btnWpmNext.addEventListener("click", () => {
        this.navigateWpmChart(-1);
      });
    }

    // Přeškálování SVG grafů při změně velikosti okna
    let resizeTimer = null;
    window.addEventListener("resize", () => {
      if (this.dom.statsModal && this.dom.statsModal.classList.contains("open")) {
        if (resizeTimer) clearTimeout(resizeTimer);
        resizeTimer = setTimeout(() => {
          if (this._lastStats) {
            this.updateDailyChartUI(this._lastStats);
            this.updateWpmChartUI(this._lastStats);
          }
          if (this._selectedSessionId && this._availableSessions) {
            const session = this._availableSessions.find(s => (s.sessionId === this._selectedSessionId || s.id === this._selectedSessionId));
            if (session && this.dom.sessionTimelineChartContainer) {
              try {
                StatsCharts.renderSessionTimelineChart(this.dom.sessionTimelineChartContainer, session);
              } catch (err) {
                console.error("[app] Chyba při resize grafu relace:", err);
              }
            }
          }
        }, 80);
      }
    });

    // Okamžité uložení a odeslání čtecí pozice při uspání, přepnutí na pozadí nebo zavření okna/PWA
    const flushOnLeave = () => {
      if (this.currentBook && this.dom.viewReader && !this.dom.viewReader.classList.contains("is-hidden")) {
        this.saveProgress(true, { keepalive: true });
      }
      supabaseSync.flushPendingProgress({ keepalive: true });
    };
    window.addEventListener("beforeunload", flushOnLeave);
    window.addEventListener("pagehide", flushOnLeave);
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "hidden") {
        flushOnLeave();
      }
    });
  }

  bindKeyboardShortcuts() {
    window.addEventListener("keydown", (e) => {
      const isAuthenticatedUi = document.documentElement.getAttribute("data-auth-state") === "authenticated";
      const isReader = isAuthenticatedUi && this.currentBook && !this.dom.viewReader.classList.contains("is-hidden");

      if (e.key === "Escape") {
        if (this.dom.authPasswordModal && this.dom.authPasswordModal.classList.contains("open")) {
          if (!this._isPasswordOnboarding) {
            e.preventDefault();
            this.closePasswordModal();
          }
          return;
        }
        if (!isAuthenticatedUi) {
          return;
        }
        if (this.dom.accountPopover && !this.dom.accountPopover.classList.contains("is-hidden")) {
          e.preventDefault();
          this.closeAccountPopover();
          return;
        }
        if (this.dom.searchDrawer && this.dom.searchDrawer.classList.contains("open")) {
          e.preventDefault();
          this.closeDrawer("search");
          return;
        }
      }

      if (!isAuthenticatedUi) {
        return;
      }

      if (isReader && (e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "f") {
        e.preventDefault();
        this.toggleDrawer("search");
        return;
      }

      // 1. Guard proti psaní do formulářových polí, textarey, vyhledávání apod.
      const activeEl = document.activeElement;
      const activeTag = activeEl?.tagName;
      if (
        activeTag === "INPUT" ||
        activeTag === "TEXTAREA" ||
        activeTag === "SELECT" ||
        activeEl?.isContentEditable ||
        (activeEl?.closest && activeEl.closest("input, textarea, select, [contenteditable='true'], .search-box"))
      ) {
        return;
      }
      if (
        e.target.tagName === "INPUT" ||
        e.target.tagName === "TEXTAREA" ||
        e.target.tagName === "SELECT" ||
        e.target.isContentEditable ||
        (e.target.closest && e.target.closest("input, textarea, select, [contenteditable='true'], .search-box"))
      ) {
        return;
      }

      if (e.key === "Escape") {
        let closedPopover = false;
        if (this.dom.readerFloatingDock && !this.dom.readerFloatingDock.classList.contains("is-hidden")) {
          this.dom.readerFloatingDock.classList.add("is-hidden");
          if (this.dom.btnReaderMenuFab) {
            this.dom.btnReaderMenuFab.classList.remove("active");
            this.dom.btnReaderMenuFab.setAttribute("aria-expanded", "false");
          }
          closedPopover = true;
        }
        if (this.dom.rulerQuickPopover && !this.dom.rulerQuickPopover.classList.contains("is-hidden")) {
          this.dom.rulerQuickPopover.classList.add("is-hidden");
          if (this.dom.btnRulerQuickMenu) this.dom.btnRulerQuickMenu.setAttribute("aria-expanded", "false");
          closedPopover = true;
        }
        if (closedPopover) return;
        if (this.dom.tocDrawer.classList.contains("open")) {
          this.closeDrawer("toc");
        } else if (this.dom.settingsDrawer.classList.contains("open")) {
          this.closeDrawer("settings");
        } else if (this.dom.searchDrawer && this.dom.searchDrawer.classList.contains("open")) {
          this.closeDrawer("search");
        } else if (this.dom.statsModal.classList.contains("open")) {
          this.closeStatsModal();
        } else if (isReader) {
          // Klávesa Esc bez otevřeného modálu vrátí uživatele do knihovny
          this.showLibraryView();
        }
        return;
      }

      if (this.isAnyModalOrMenuOpen()) return;

      if (isReader) {
        if (this.isNavigating || this.ruler?.isLineLocked) {
          const navKeys = ["ArrowRight", "ArrowLeft", "ArrowDown", "ArrowUp", "PageDown", "PageUp", " ", "Spacebar"];
          if (navKeys.includes(e.key) || e.code === "Space") {
            e.preventDefault();
            e.stopPropagation();
            e.stopImmediatePropagation();
            return;
          }
        }

        this.ruler?.cancelHold();
        // Pokud má prohlížečový focus jakékoliv tlačítko, uvolníme focus (blur),
        // aby stisk Mezerníku neaktivoval toto tlačítko namísto posunu pravítka.
        if (e.code === "Space" || e.key === " " || e.key === "Spacebar") {
          if (activeEl && activeTag === "BUTTON") {
            activeEl.blur();
          }
        }

        const isLastLine = this.ruler?.isLastLine();

        // 1. OBRACENÍ STRAN (Page Turns): Šipka vpravo / Šipka vlevo / PageUp / PageDown
        if (e.key === "ArrowRight" || e.key === "PageDown") {
          e.preventDefault();
          e.stopImmediatePropagation();
          if (activeEl && activeEl !== document.body && activeEl.blur) activeEl.blur();
          if (this.ruler) {
            this.ruler.lockAdvancement(350);
          }
          this.nextPage();
          return;
        }
        if (e.key === "ArrowLeft" || e.key === "PageUp") {
          e.preventDefault();
          e.stopImmediatePropagation();
          if (activeEl && activeEl !== document.body && activeEl.blur) activeEl.blur();
          this.prevPage();
          return;
        }

        // 2. KROKOVÁNÍ PRAVÍTKA: Mezerník a Šipka dolů (vpřed +1), Šipka nahoru (vzad -1)
        // Pokud je aktivní image-only PDF, krokování řádků nefunguje (nejsou textové linky); použije se běžný posun/stránkování
        if (this.isPdfMode && this.isImageOnlyPdf) {
          if (e.code === "Space" || e.key === " " || e.key === "Spacebar" || e.key === "ArrowDown") {
            e.preventDefault();
            if (this.isVerticalReadingMode()) {
              const vp = this.dom.pagedViewport || document.getElementById("paged-viewport");
              if (vp) {
                const stride = (e.key === "ArrowDown") ? 80 : Math.round(vp.clientHeight * 0.85);
                vp.scrollBy({ top: stride, behavior: "smooth" });
              }
            } else {
              this.nextPage();
            }
            return;
          }
          if (e.key === "ArrowUp") {
            e.preventDefault();
            if (this.isVerticalReadingMode()) {
              const vp = this.dom.pagedViewport || document.getElementById("paged-viewport");
              if (vp) {
                vp.scrollBy({ top: -80, behavior: "smooth" });
              }
            } else {
              this.prevPage();
            }
            return;
          }
        }

        // Pokud pravítko není zapnuto, automaticky jej aktivujeme a ihned posuneme
        if (e.code === "Space" || e.key === " " || e.key === "Spacebar" || e.key === "ArrowDown") {
          if (this.isVerticalReadingMode()) {
            e.preventDefault();
            if (this.ruler && this.ruler.enabled) {
              this.ruler.stepLine(1, true);
            } else {
              const vp = this.dom.pagedViewport || document.getElementById("paged-viewport");
              if (vp) {
                const stride = (e.key === "ArrowDown") ? 80 : Math.round(vp.clientHeight * 0.85);
                vp.scrollBy({ top: stride, behavior: "smooth" });
              }
            }
            return;
          }

          if (isLastLine) {
            e.preventDefault();
            e.stopImmediatePropagation();
            if (activeEl && activeEl !== document.body && activeEl.blur) activeEl.blur();
            if (this.ruler) {
              this.ruler.lockAdvancement(350);
            }
            this.nextPage();
            return;
          }

          e.preventDefault();
          if (this.ruler) {
            if (!this.ruler.enabled) {
              this.ensureActiveRulerVisualMode();
              this.releaseNavigationLocks();
              this.settings.ruler.enabled = true;
              this.ruler.setEnabled(true);
              this.updateRulerToggleButtonUI();
              this.applySettings();
              storage.saveSettings(this.settings);
            }
            this.ruler.stepLine(1, true);
          }
          return;
        }

        if (e.key === "ArrowUp") {
          if (this.isVerticalReadingMode()) {
            e.preventDefault();
            if (this.ruler && this.ruler.enabled) {
              this.ruler.stepLine(-1, true);
            } else {
              const vp = this.dom.pagedViewport || document.getElementById("paged-viewport");
              if (vp) {
                vp.scrollBy({ top: -80, behavior: "smooth" });
              }
            }
            return;
          }

          e.preventDefault();
          if (this.ruler) {
            if (!this.ruler.enabled) {
              this.ensureActiveRulerVisualMode();
              this.releaseNavigationLocks();
              this.settings.ruler.enabled = true;
              this.ruler.setEnabled(true);
              this.updateRulerToggleButtonUI();
              this.applySettings();
              storage.saveSettings(this.settings);
            }
            this.ruler.stepLine(-1, true);
          }
          return;
        }

        // 3. Ostatní klávesové zkratky čtečky
        if (e.key === "t" || e.key === "T") {
          this.toggleDrawer("toc");
        } else if (e.key === "b" || e.key === "B") {
          this.toggleCurrentPageBookmark();
        } else if (e.key === "s" || e.key === "S") {
          this.openStatsModal();
        } else if (e.key === "r" || e.key === "R") {
          this.toggleRuler();
        } else if (e.key === "f" || e.key === "F") {
          this.toggleDrawer("search");
        }
      }
    });
  }

  ensureActiveRulerVisualMode() {
    if (!this.settings.ruler) this.settings.ruler = {};
    const currentStyle = this.settings.ruler.style || this.settings.ruler.mode || "off";
    let currentFocus = this.settings.ruler.focusMode || "off";
    if (currentFocus === "above") currentFocus = "up";
    if (currentFocus === "below") currentFocus = "down";

    if (currentStyle === "off" && currentFocus === "off") {
      let targetStyle = "highlight";
      let targetFocus = "off";

      const lastCombo = this.settings.ruler.lastActiveCombination || this.ruler?.lastActiveCombination;
      if (lastCombo && ((lastCombo.style && lastCombo.style !== "off") || (lastCombo.focusMode && lastCombo.focusMode !== "off"))) {
        targetStyle = lastCombo.style || "off";
        targetFocus = lastCombo.focusMode || "off";
      } else if (this.settings.ruler.lastActiveStyle && this.settings.ruler.lastActiveStyle !== "off") {
        targetStyle = this.settings.ruler.lastActiveStyle;
        targetFocus = "off";
      } else if (this.ruler?.lastActiveStyle && this.ruler.lastActiveStyle !== "off") {
        targetStyle = this.ruler.lastActiveStyle;
        targetFocus = "off";
      }

      if (targetStyle === "off" && targetFocus === "off") {
        targetStyle = "highlight";
        targetFocus = "off";
      }

      this.settings.ruler.style = targetStyle;
      this.settings.ruler.mode = targetStyle;
      this.settings.ruler.focusMode = targetFocus;

      if (this.ruler) {
        this.ruler.style = targetStyle;
        this.ruler.mode = targetStyle;
        this.ruler.focusMode = targetFocus;
        this.ruler.setStyle(targetStyle);
        this.ruler.setFocusMode(targetFocus);
      }
    }
  }

  setRulerStyle(newStyle) {
    if (!newStyle || !["off", "highlight", "bottom-cover"].includes(newStyle)) return;
    if (!this.settings.ruler) this.settings.ruler = {};

    let currentFocus = this.settings.ruler.focusMode || "off";
    if (currentFocus === "above") currentFocus = "up";
    if (currentFocus === "below") currentFocus = "down";

    this.settings.ruler.style = newStyle;
    this.settings.ruler.mode = newStyle;

    if (newStyle !== "off") {
      this.settings.ruler.lastActiveStyle = newStyle;
      this.settings.ruler.lastActiveCombination = { style: newStyle, focusMode: currentFocus };
      if (this.ruler) {
        this.ruler.lastActiveStyle = newStyle;
        this.ruler.lastActiveCombination = { style: newStyle, focusMode: currentFocus };
      }
    } else if (currentFocus !== "off") {
      this.settings.ruler.lastActiveCombination = { style: "off", focusMode: currentFocus };
      if (this.ruler) {
        this.ruler.lastActiveCombination = { style: "off", focusMode: currentFocus };
      }
    }

    if (newStyle === "off" && currentFocus === "off") {
      // Obě volby jsou vypnuty: automaticky přejít do deaktivovaného stavu
      this.settings.ruler.enabled = false;
      if (this.ruler) {
        this.ruler.setStyle("off");
        this.ruler.setEnabled(false);
      }
    } else {
      // Alespoň jedna vizuální složka je aktivní
      if (!this.settings.ruler.enabled) {
        this.settings.ruler.enabled = true;
      }
      if (this.ruler) {
        this.ruler.setStyle(newStyle);
        this.ruler.setEnabled(true);
      }
    }

    this.updateRulerToggleButtonUI();
    this.updateRulerSettingsVisibility(newStyle, currentFocus, this.isPdfMode);
    storage.saveSettings(this.settings);
  }

  setRulerFocusMode(newFocus) {
    if (!newFocus) return;
    if (newFocus === "above") newFocus = "up";
    if (newFocus === "below") newFocus = "down";
    if (!["off", "up", "down", "both"].includes(newFocus)) return;
    if (!this.settings.ruler) this.settings.ruler = {};

    const currentStyle = this.settings.ruler.style || this.settings.ruler.mode || "off";
    this.settings.ruler.focusMode = newFocus;

    if (newFocus !== "off") {
      this.settings.ruler.lastActiveFocus = newFocus;
      this.settings.ruler.lastActiveCombination = { style: currentStyle, focusMode: newFocus };
      if (this.ruler) {
        this.ruler.lastActiveFocus = newFocus;
        this.ruler.lastActiveCombination = { style: currentStyle, focusMode: newFocus };
      }
    } else if (currentStyle !== "off") {
      this.settings.ruler.lastActiveCombination = { style: currentStyle, focusMode: "off" };
      if (this.ruler) {
        this.ruler.lastActiveCombination = { style: currentStyle, focusMode: "off" };
      }
    }

    if (newFocus === "off" && currentStyle === "off") {
      // Obě volby jsou vypnuty: automaticky přejít do deaktivovaného stavu
      this.settings.ruler.enabled = false;
      if (this.ruler) {
        this.ruler.setFocusMode("off");
        this.ruler.setEnabled(false);
      }
    } else {
      // Alespoň jedna vizuální složka je aktivní
      if (!this.settings.ruler.enabled) {
        this.settings.ruler.enabled = true;
      }
      if (this.ruler) {
        this.ruler.setFocusMode(newFocus);
        this.ruler.setEnabled(true);
      }
    }

    this.updateRulerToggleButtonUI();
    this.updateRulerSettingsVisibility(currentStyle, newFocus, this.isPdfMode);
    storage.saveSettings(this.settings);
  }

  toggleRuler() {
    const isInReader = !this.dom.viewReader.classList.contains("is-hidden");
    if (!isInReader) return;
    if (this.settings.showRulerButton === false) return;

    document.body.classList.add("in-reader-view");
    const willEnable = !this.ruler.enabled;
    if (willEnable) {
      this.ensureActiveRulerVisualMode();
      this.releaseNavigationLocks();
      this.ruler.setEnabled(true);
      if (this.isPdfMode) {
        this.ruler.refreshLines();
        this.ruler.updateStyles();
        this.ruler.applyPosition();
      }
    } else {
      this.ruler.setEnabled(false);
    }
    this.settings.ruler.enabled = this.ruler.enabled;
    if (typeof tracker !== "undefined" && tracker.setRulerState) {
      tracker.setRulerState(this.ruler.enabled, this.ruler.rulerMode);
    }
    storage.saveSettings(this.settings);
    this.updateRulerToggleButtonUI();
    this.showToast(this.ruler.enabled ? "Pravítko zapnuto" : "Pravítko vypnuto", "info");
  }

  /**
   * Určí směr posunu pravítka podle schématu dotykových zón (Zelená / Červená).
   * - Zelené zóny (vpřed +1): pravý okraj (x > 80 %) a dolní polovina čtecí plochy (y >= 46 %)
   * - Červené zóny (vzad -1): levý okraj (x < 20 %) a horní polovina čtecí plochy (y < 46 %)
   */
  getRulerTapDirection(clientX, clientY) {
    if (this.ruler?.enabled && typeof this.ruler.getTapDirection === "function") {
      return this.ruler.getTapDirection(clientX, clientY);
    }

    let relX = clientX;
    let relY = clientY;
    if (clientX > 1 || clientY > 1) {
      const width = window.innerWidth || document.documentElement.clientWidth || 1;
      const height = window.innerHeight || document.documentElement.clientHeight || 1;
      relX = clientX / width;
      relY = clientY / height;
    }

    if (relX <= 0.12) return -1;
    if (relX >= 0.80) return 1;
    return relY <= 0.50 ? -1 : 1;
  }

  updateTouchZonesUI() {
    const isKeyboardRuler = !!this.settings.ruler.enabled && this.settings.ruler.followMode === "keyboard";
    if (this.dom.zoneTouchPrev) {
      this.dom.zoneTouchPrev.style.display = isKeyboardRuler ? "none" : "";
      this.dom.zoneTouchPrev.style.pointerEvents = isKeyboardRuler ? "none" : "";
      this.dom.zoneTouchPrev.classList.toggle("is-hidden", isKeyboardRuler);
    }
    if (this.dom.zoneTouchNext) {
      this.dom.zoneTouchNext.style.display = isKeyboardRuler ? "none" : "";
      this.dom.zoneTouchNext.style.pointerEvents = isKeyboardRuler ? "none" : "";
      this.dom.zoneTouchNext.classList.toggle("is-hidden", isKeyboardRuler);
    }
  }

  setRulerModeType(mode) {
    if (this.isPdfMode && this.isImageOnlyPdf) {
      mode = "line";
    }
    const validMode = ["line", "word"].includes(mode) ? mode : "line";
    if (!this.settings.ruler) this.settings.ruler = {};
    this.settings.ruler.rulerModeType = validMode;
    this.settings.ruler.wordTracking = (validMode === "word");

    // 1. Okamžitá synchronní aktualizace UI stavu tlačítek a přepínačů
    if (this.dom.popoverModeLine) this.dom.popoverModeLine.classList.toggle("active", validMode === "line");
    if (this.dom.popoverModeWord) this.dom.popoverModeWord.classList.toggle("active", validMode === "word");
    document.querySelectorAll("[data-ruler-mode-type]").forEach(btn => {
      btn.classList.toggle("active", btn.dataset.rulerModeType === validMode);
    });
    if (this.dom.rulerWordTrackingSetting) {
      this.setSwitchState(this.dom.rulerWordTrackingSetting, validMode === "word");
    }

    this.updateRulerToggleButtonUI();
    this.updateRulerSettingsVisibility(
      this.settings.ruler?.style || this.settings.ruler?.mode,
      this.settings.ruler?.focusMode,
      this.isPdfMode
    );
    storage.saveSettings(this.settings);

    // 2. Aktivace režimu v pravítku a trackeru
    if (this.ruler) {
      this.ruler.setRulerMode(validMode);
      if (typeof tracker !== "undefined" && tracker.setRulerState) {
        tracker.setRulerState(this.ruler.enabled, validMode);
      }
      this.ruler.applyPosition();
    }
  }

  setWordTracking(isWordMode) {
    this.setRulerModeType(isWordMode ? "word" : "line");
  }

  updateRulerToggleButtonUI() {
    const isEnabled = !!(this.ruler ? this.ruler.enabled : this.settings.ruler.enabled);
    if (this.dom.btnToggleRuler) this.dom.btnToggleRuler.classList.toggle("active", isEnabled);
    if (this.dom.rulerBtnGroup) this.dom.rulerBtnGroup.classList.toggle("is-active", isEnabled);
    if (this.dom.rulerSplitPill) this.dom.rulerSplitPill.classList.toggle("is-active", isEnabled);
    if (this.dom.rulerToggleBtn) this.dom.rulerToggleBtn.classList.toggle("is-active", isEnabled);
    if (this.dom.rulerToggle) this.setSwitchState(this.dom.rulerToggle, this.settings.showRulerButton !== false);
    const isSnap = this.settings.ruler.snapToLines !== false;
    if (this.dom.rulerSnapSetting) this.setSwitchState(this.dom.rulerSnapSetting, isSnap);
    if (this.dom.popoverRulerSnapToggle) this.setSwitchState(this.dom.popoverRulerSnapToggle, isSnap);
    document.querySelectorAll("#setting-ruler-snap, #ruler-snap-setting, #popover-ruler-snap, #popover-ruler-snap-toggle, [data-ruler-snap='toggle']").forEach(el => this.setSwitchState(el, isSnap));
    if (this.dom.rulerWordTrackingSetting) this.setSwitchState(this.dom.rulerWordTrackingSetting, !!this.settings.ruler.wordTracking);
    if (this.dom.settingPencilFlick) this.setSwitchState(this.dom.settingPencilFlick, this.settings.pencilFlickNavigation !== false);
    const isPdfAuto = this.ruler?.pdfAutoHeight !== undefined
      ? this.ruler.pdfAutoHeight
      : (this.settings.ruler.pdfAutoHeight !== false);
    if (this.dom.popoverPdfAutoHeight) this.setSwitchState(this.dom.popoverPdfAutoHeight, isPdfAuto);
    if (this.dom.settingPdfAutoHeight) this.setSwitchState(this.dom.settingPdfAutoHeight, isPdfAuto);

    const showRuler = this.settings.showRulerButton !== false;
    const rulerContainer = this.dom.rulerToggleBtn || this.dom.rulerSplitPill;
    if (rulerContainer && rulerContainer.style) {
      rulerContainer.style.display = showRuler ? "flex" : "none";
      rulerContainer.classList?.toggle?.("is-hidden", !showRuler);
    }

    const curRulerMode = this.settings.ruler.rulerModeType || (this.settings.ruler.wordTracking ? "word" : "line");
    if (this.dom.popoverModeLine) this.dom.popoverModeLine.classList.toggle("active", curRulerMode === "line");
    if (this.dom.popoverModeWord) this.dom.popoverModeWord.classList.toggle("active", curRulerMode === "word");
    document.querySelectorAll("[data-ruler-mode-type]").forEach(btn => {
      btn.classList.toggle("active", btn.dataset.rulerModeType === curRulerMode);
    });
    const currentStyle = this.settings.ruler.style || this.settings.ruler.mode || "highlight";
    let currentFocus = this.settings.ruler.focusMode || "off";
    if (currentFocus === "above") currentFocus = "up";
    if (currentFocus === "below") currentFocus = "down";

    if (this.dom.popoverStyleButtons) {
      this.dom.popoverStyleButtons.forEach(btn => {
        btn.classList.toggle("active", (btn.dataset.rulerStyle || btn.dataset.rulerMode) === currentStyle);
      });
    }
    if (this.dom.popoverColorButtons) {
      this.dom.popoverColorButtons.forEach(btn => {
        btn.classList.toggle("active", btn.dataset.rulerColor === this.settings.ruler.color);
      });
    }
    if (this.dom.rulerModeSelects) {
      this.dom.rulerModeSelects.forEach(btn => {
        btn.classList.toggle("active", (btn.dataset.rulerStyle || btn.dataset.rulerMode) === currentStyle);
      });
    }
    if (this.dom.rulerColorSelects) {
      this.dom.rulerColorSelects.forEach(btn => {
        btn.classList.toggle("active", btn.dataset.rulerColor === this.settings.ruler.color);
      });
    }
    document.querySelectorAll("[data-ruler-focus]").forEach(btn => {
      const f = btn.dataset.rulerFocus;
      const normalized = (f === "above" ? "up" : (f === "below" ? "down" : f));
      btn.classList.toggle("active", normalized === currentFocus);
    });
    this.updateTouchZonesUI();
    this.updateRulerSettingsVisibility(currentStyle, currentFocus, this.isPdfMode);
    this.syncAllSegmentedBubbles(false);
  }


  updateRulerHeightUI() {
    const isAuto = this.settings.ruler.autoHeight ?? true;
    const heightVal = `${this.settings.ruler.height}px`;

    // 1. Panel nastavení
    if (this.dom.sliderRulerHeight && this.dom.valRulerHeight) {
      this.dom.sliderRulerHeight.value = this.settings.ruler.height;
      if (isAuto) {
        this.dom.valRulerHeight.textContent = "Auto";
        this.dom.sliderRulerHeight.disabled = true;
        this.dom.sliderRulerHeight.style.opacity = "0.45";
        this.dom.sliderRulerHeight.style.pointerEvents = "none";
      } else {
        this.dom.valRulerHeight.textContent = heightVal;
        this.dom.sliderRulerHeight.disabled = false;
        this.dom.sliderRulerHeight.style.opacity = "1";
        this.dom.sliderRulerHeight.style.pointerEvents = "auto";
      }
    }

    // 2. Rychlý popover
    if (this.dom.popoverSliderRulerHeight && this.dom.popoverValRulerHeight) {
      this.dom.popoverSliderRulerHeight.value = this.settings.ruler.height;
      if (isAuto) {
        this.dom.popoverValRulerHeight.textContent = "Auto";
        this.dom.popoverSliderRulerHeight.disabled = true;
        this.dom.popoverSliderRulerHeight.style.opacity = "0.45";
        this.dom.popoverSliderRulerHeight.style.pointerEvents = "none";
      } else {
        this.dom.popoverValRulerHeight.textContent = heightVal;
        this.dom.popoverSliderRulerHeight.disabled = false;
        this.dom.popoverSliderRulerHeight.style.opacity = "1";
        this.dom.popoverSliderRulerHeight.style.pointerEvents = "auto";
      }
    }
  }

  syncPdfRulerUI(config) {
    if (!config) config = {};
    const height = Math.max(16, Math.min(120, Math.round(Number(config.height) || 32)));
    const autoHeight = config.autoHeight !== undefined
      ? config.autoHeight !== false
      : (this.settings.ruler?.pdfAutoHeight !== false);

    this.updatePdfAutoHeightUI(autoHeight, height);
  }

  /**
   * Nastaví stav aplikace a pravítka pro obrazový/skenovaný PDF dokument (bez textové vrstvy).
   * @param {boolean} isImageOnly
   */
  setImageOnlyPdf(isImageOnly) {
    const flag = !!isImageOnly;
    this.isImageOnlyPdf = flag;

    if (this.currentBook && (this.currentBook.isPdf || this.currentBook.format === "pdf")) {
      this.currentBook.isImageOnlyPdf = flag;
      try {
        storage.saveBook(this.currentBook);
      } catch (e) {}
    }

    if (this.ruler) {
      this.ruler.setImageOnlyPdf(flag);
    }

    if (flag) {
      if (!this._savedRulerSettings) {
        this._savedRulerSettings = {
          snapToLines: this.settings.ruler.snapToLines !== false,
          pdfAutoHeight: this.settings.ruler.pdfAutoHeight !== false,
          followMode: this.settings.ruler.followMode || "mouse",
          wordTracking: !!this.settings.ruler.wordTracking
        };
      }

      this.settings.ruler.snapToLines = false;
      this.settings.ruler.pdfAutoHeight = false;
      this.settings.ruler.wordTracking = false;
      if (this.settings.ruler.followMode === "keyboard") {
        this.settings.ruler.followMode = "mouse";
      }
    } else {
      if (this._savedRulerSettings) {
        this.settings.ruler.snapToLines = this._savedRulerSettings.snapToLines;
        this.settings.ruler.pdfAutoHeight = this._savedRulerSettings.pdfAutoHeight;
        this.settings.ruler.followMode = this._savedRulerSettings.followMode;
        this.settings.ruler.wordTracking = this._savedRulerSettings.wordTracking;
        this._savedRulerSettings = null;
      } else if (this.settings?.ruler) {
        if (this.settings.ruler.snapToLines === undefined) this.settings.ruler.snapToLines = true;
        if (this.settings.ruler.pdfAutoHeight === undefined) this.settings.ruler.pdfAutoHeight = true;
        this.settings.ruler.wordTracking = !!this.settings.ruler.wordTracking;
      }
      if (!["mouse", "keyboard", "trackpad"].includes(this.settings.ruler.followMode)) {
        this.settings.ruler.followMode = "mouse";
      }
    }

    const snapVal = this.settings.ruler.snapToLines !== false;
    if (this.dom.rulerSnapSetting) this.setSwitchState(this.dom.rulerSnapSetting, snapVal);
    if (this.dom.popoverRulerSnapToggle) this.setSwitchState(this.dom.popoverRulerSnapToggle, snapVal);
    document.querySelectorAll("#setting-ruler-snap, #ruler-snap-setting, #popover-ruler-snap, #popover-ruler-snap-toggle, [data-ruler-snap='toggle']").forEach(el => this.setSwitchState(el, snapVal));
    if (this.dom.rulerWordTrackingSetting) this.setSwitchState(this.dom.rulerWordTrackingSetting, !!this.settings.ruler.wordTracking);

    this.updateRulerFollowModeUI(flag);

    const currentHeight = this.currentBook?.pdfRulerConfig?.height || this.ruler?.getPdfRulerHeight?.() || 32;
    this.updatePdfAutoHeightUI(flag ? false : (this.settings.ruler.pdfAutoHeight !== false), currentHeight);
    this.updateRulerToggleButtonUI();
    this.updateTouchZonesUI();
    this.updateRulerSettingsVisibility(this.settings?.ruler?.mode, this.isPdfMode);
  }

  updatePdfAutoHeightUI(autoHeight, height = null) {
    const isImageOnly = this.isPdfMode && !!this.isImageOnlyPdf;
    const isAuto = !isImageOnly && (autoHeight !== false);
    const currentHeight = height !== null
      ? Math.max(16, Math.min(120, Math.round(Number(height) || 32)))
      : (this.currentBook?.pdfRulerConfig?.height || this.ruler?.getPdfRulerHeight?.() || 32);

    if (this.dom.popoverPdfAutoHeight) {
      this.setSwitchState(this.dom.popoverPdfAutoHeight, isAuto);
    }
    if (this.dom.settingPdfAutoHeight) {
      this.setSwitchState(this.dom.settingPdfAutoHeight, isAuto);
    }

    // Quick popover slider container
    if (this.dom.popoverSliderPdfHeight) {
      this.dom.popoverSliderPdfHeight.value = currentHeight;
      this.dom.popoverSliderPdfHeight.disabled = isAuto;
    }
    if (this.dom.popoverPdfHeightContainer) {
      this.dom.popoverPdfHeightContainer.style.opacity = isAuto ? "0.45" : "1";
      this.dom.popoverPdfHeightContainer.style.pointerEvents = isAuto ? "none" : "auto";
    }
    if (this.dom.popoverValPdfHeight) {
      this.dom.popoverValPdfHeight.textContent = isAuto ? "Auto" : `${currentHeight} px`;
    }

    // Settings drawer slider container
    if (this.dom.sliderPdfRulerHeight) {
      this.dom.sliderPdfRulerHeight.value = currentHeight;
      this.dom.sliderPdfRulerHeight.disabled = isAuto;
    }
    if (this.dom.drawerPdfHeightContainer) {
      this.dom.drawerPdfHeightContainer.style.opacity = isAuto ? "0.45" : "1";
      this.dom.drawerPdfHeightContainer.style.pointerEvents = isAuto ? "none" : "auto";
    }
    if (this.dom.valPdfRulerHeight) {
      this.dom.valPdfRulerHeight.textContent = isAuto ? "Auto" : `${currentHeight} px`;
    }
  }

  async togglePdfAutoHeight(forcedValue = null) {
    if (this.isPdfMode && this.isImageOnlyPdf) return;

    const currentVal = this.ruler?.pdfAutoHeight !== undefined
      ? this.ruler.pdfAutoHeight
      : (this.settings.ruler.pdfAutoHeight !== false);
    const nextVal = forcedValue !== null ? !!forcedValue : !currentVal;

    this.settings.ruler.pdfAutoHeight = nextVal;
    if (typeof storage.saveSetting === "function") {
      storage.saveSetting("rulerPdfAutoHeight", nextVal);
    }
    storage.saveSettings(this.settings);

    if (this.currentBook && (this.currentBook.isPdf || this.currentBook.format === "pdf")) {
      if (!this.currentBook.pdfRulerConfig) {
        this.currentBook.pdfRulerConfig = { height: 32, autoHeight: nextVal };
      } else {
        this.currentBook.pdfRulerConfig.autoHeight = nextVal;
      }
      try {
        await storage.updateBookPdfRulerConfig(this.currentBook.id, this.currentBook.pdfRulerConfig);
      } catch (err) {
        console.warn("[LuminaApp] Nelze uložit pdfRulerConfig autoHeight:", err);
      }
    }

    if (this.ruler) {
      this.ruler.setPdfAutoHeight(nextVal);
    }

    this.updatePdfAutoHeightUI(nextVal);
  }

  setPdfRulerUIVisibility(isPdf) {
    this.updateSettingsTabsVisibility(isPdf);
    this.updateRulerSettingsVisibility(this.settings?.ruler?.mode, isPdf);
  }

  /**
   * Kontextově adaptivní viditelnost ovládacích prvků pravítka v popoveru a draweru.
   * @param {string} [style] - off | highlight | bottom-cover
   * @param {string|boolean} [focusMode] - off | up | down | both (nebo boolean isPdf při legacy volání)
   * @param {boolean} [isPdf] - zda je aktivní PDF dokument
   */
  updateRulerSettingsVisibility(style = null, focusMode = null, isPdf = null) {
    if (typeof focusMode === "boolean") {
      isPdf = focusMode;
      focusMode = null;
    }
    const activeStyle = style || this.settings?.ruler?.style || this.settings?.ruler?.mode || this.ruler?.style || "highlight";
    let activeFocus = focusMode || this.settings?.ruler?.focusMode || this.ruler?.focusMode || "off";
    if (activeFocus === "above") activeFocus = "up";
    if (activeFocus === "below") activeFocus = "down";
    const activePdf = isPdf !== null && isPdf !== undefined ? !!isPdf : !!this.isPdfMode;
    const isImageOnly = activePdf && !!this.isImageOnlyPdf;

    // 1. Color section: skryto pro styl "off" (Vypnuto)
    const hideColor = activeStyle === "off";
    const popoverColor = this.dom.popoverRulerColorSection || document.getElementById("popover-ruler-color-section");
    if (popoverColor) popoverColor.classList.toggle("is-hidden", hideColor);

    const drawerColor = this.dom.drawerRulerColorSection || document.getElementById("drawer-ruler-color-section");
    if (drawerColor) drawerColor.classList.toggle("is-hidden", hideColor);

    // 2. Dimming opacity section: skryto a zakázáno pro zaostření "off" (Vypnuto)
    const hideOpacity = activeFocus === "off";
    const popoverOpacity = this.dom.popoverRulerOpacitySection || document.getElementById("popover-ruler-opacity-section");
    if (popoverOpacity) popoverOpacity.classList.toggle("is-hidden", hideOpacity);

    const drawerOpacity = this.dom.drawerRulerOpacitySection || document.getElementById("drawer-ruler-opacity-section");
    if (drawerOpacity) drawerOpacity.classList.toggle("is-hidden", hideOpacity);

    if (this.dom.sliderRulerOpacity) this.dom.sliderRulerOpacity.disabled = hideOpacity;
    if (this.dom.popoverSliderRulerOpacity) this.dom.popoverSliderRulerOpacity.disabled = hideOpacity;

    // 2b. Intenzita zvýraznění řádku a slov: viditelné pro styl "highlight" (Zvýrazňovač)
    const curRulerModeForIntensity = this.settings?.ruler?.rulerModeType || (this.settings?.ruler?.wordTracking ? "word" : "line");
    const isHighlightStyle = activeStyle === "highlight";
    const hideLineIntensity = !isHighlightStyle;
    const hideWordIntensity = !isHighlightStyle || isImageOnly || curRulerModeForIntensity !== "word";

    const popoverLineIntensity = this.dom.popoverRulerLineIntensitySection || document.getElementById("popover-ruler-line-intensity-section");
    if (popoverLineIntensity) popoverLineIntensity.classList.toggle("is-hidden", hideLineIntensity);
    const drawerLineIntensity = this.dom.drawerRulerLineIntensitySection || document.getElementById("drawer-ruler-line-intensity-section");
    if (drawerLineIntensity) drawerLineIntensity.classList.toggle("is-hidden", hideLineIntensity);
    if (this.dom.sliderRulerLineIntensity) this.dom.sliderRulerLineIntensity.disabled = hideLineIntensity;
    if (this.dom.popoverSliderRulerLineIntensity) this.dom.popoverSliderRulerLineIntensity.disabled = hideLineIntensity;

    const popoverWordIntensity = this.dom.popoverRulerWordIntensitySection || document.getElementById("popover-ruler-word-intensity-section");
    if (popoverWordIntensity) popoverWordIntensity.classList.toggle("is-hidden", hideWordIntensity);
    const drawerWordIntensity = this.dom.drawerRulerWordIntensitySection || document.getElementById("drawer-ruler-word-intensity-section");
    if (drawerWordIntensity) drawerWordIntensity.classList.toggle("is-hidden", hideWordIntensity);
    if (this.dom.sliderRulerWordIntensity) this.dom.sliderRulerWordIntensity.disabled = hideWordIntensity;
    if (this.dom.popoverSliderRulerWordIntensity) this.dom.popoverSliderRulerWordIntensity.disabled = hideWordIntensity;

    // 3. PDF height & auto-height section: skryto pro režim bottom-cover nebo mimo PDF dokument
    const hidePdfHeight = !activePdf || activeStyle === "bottom-cover";
    const popoverPdf = this.dom.popoverPdfRulerSection || document.getElementById("popover-pdf-ruler-section");
    if (popoverPdf) popoverPdf.classList.toggle("is-hidden", hidePdfHeight);

    const drawerPdf = this.dom.drawerPdfRulerSection || document.getElementById("drawer-pdf-ruler-section");
    if (drawerPdf) drawerPdf.classList.toggle("is-hidden", hidePdfHeight);

    // 4. Automatická výška v PDF: při image-only PDF skrýt přepínač auto-výšky
    const popoverAutoHeightRow = this.dom.popoverPdfAutoHeightRow || document.getElementById("popover-pdf-auto-height-row");
    if (popoverAutoHeightRow) popoverAutoHeightRow.classList.toggle("is-hidden", isImageOnly);

    const drawerAutoHeightRow = this.dom.drawerPdfAutoHeightRow || document.getElementById("drawer-pdf-auto-height-row");
    if (drawerAutoHeightRow) drawerAutoHeightRow.classList.toggle("is-hidden", isImageOnly);

    // Manuální slider výšky: při image-only PDF je VŽDY zobrazen a aktivní (nezávisle na auto-height přepínači)
    if (isImageOnly) {
      if (this.dom.popoverPdfHeightContainer) {
        this.dom.popoverPdfHeightContainer.style.opacity = "1";
        this.dom.popoverPdfHeightContainer.style.pointerEvents = "auto";
      }
      if (this.dom.popoverSliderPdfHeight) {
        this.dom.popoverSliderPdfHeight.disabled = false;
      }
      if (this.dom.drawerPdfHeightContainer) {
        this.dom.drawerPdfHeightContainer.style.opacity = "1";
        this.dom.drawerPdfHeightContainer.style.pointerEvents = "auto";
      }
      if (this.dom.sliderPdfRulerHeight) {
        this.dom.sliderPdfRulerHeight.disabled = false;
      }
    }

    // 5. Magnetické přichytávání k řádkům: skrýt pro image-only PDF v popoveru i draweru
    const popoverSnap = this.dom.popoverSnapLinesSection || document.getElementById("popover-snap-lines-section");
    if (popoverSnap) popoverSnap.classList.toggle("is-hidden", isImageOnly);

    const drawerSnap = this.dom.drawerSnapLinesSection || document.getElementById("drawer-snap-lines-section");
    if (drawerSnap) drawerSnap.classList.toggle("is-hidden", isImageOnly);

    // 6. Režim zvýraznění: Slova (Word tracking): skrýt nebo zablokovat v popoveru i draweru
    const popoverModeSection = this.dom.popoverRulerModeSection || document.getElementById("popover-ruler-mode-section");
    if (popoverModeSection) popoverModeSection.classList.toggle("is-hidden", isImageOnly);

    const popoverModeWord = this.dom.popoverModeWord || document.getElementById("popover-mode-word");
    const popoverModeLine = this.dom.popoverModeLine || document.getElementById("popover-mode-line");
    const popoverModeSegmented = this.dom.popoverModeSegmented || document.getElementById("popover-mode-segmented");
    const curRulerMode = this.settings.ruler?.rulerModeType || (this.settings.ruler?.wordTracking ? "word" : "line");
    if (popoverModeWord) {
      popoverModeWord.classList.toggle("is-hidden", isImageOnly);
      popoverModeWord.disabled = isImageOnly;
    }
    if (isImageOnly) {
      if (popoverModeWord) popoverModeWord.classList.remove("active");
      if (popoverModeLine) popoverModeLine.classList.add("active");
    } else {
      if (popoverModeWord) popoverModeWord.classList.toggle("active", curRulerMode === "word");
      if (popoverModeLine) popoverModeLine.classList.toggle("active", curRulerMode === "line");
    }
    if (popoverModeSegmented) {
      popoverModeSegmented.classList.toggle("is-single-segment", isImageOnly);
    }

    const drawerWordTracking = this.dom.drawerWordTrackingSection || document.getElementById("drawer-word-tracking-section");
    if (drawerWordTracking) {
      drawerWordTracking.classList.toggle("is-hidden", isImageOnly);
    }

    // 7. Způsob pohybu: Klávesové šipky (skryto pro image-only PDF) a Trackpad (pouze pro dotyková zařízení)
    this.updateRulerFollowModeUI(isImageOnly);
  }

  updateRulerFollowModeUI(isImageOnly = null) {
    const activeImageOnly = isImageOnly !== null
      ? !!isImageOnly
      : (!!this.isPdfMode && !!this.isImageOnlyPdf);
    const isTouch = this.isTouchCapableDevice();
    document.body.classList.toggle("is-touch-device", isTouch);

    if (!this.settings.ruler) this.settings.ruler = {};
    if (!["mouse", "keyboard", "trackpad"].includes(this.settings.ruler.followMode)) {
      this.settings.ruler.followMode = "mouse";
    }

    const showKeyboard = !activeImageOnly;
    const showTrackpad = true;
    const visibleCount = 1 + (showKeyboard ? 1 : 0) + (showTrackpad ? 1 : 0);
    const effectiveMode = (activeImageOnly && this.settings.ruler.followMode === "keyboard")
      ? "mouse"
      : this.settings.ruler.followMode;

    const popoverFollowSection = this.dom.popoverFollowSection || document.getElementById("popover-follow-section");
    const settingsFollowSection = this.dom.settingsFollowSection || document.getElementById("settings-follow-section");

    [popoverFollowSection, settingsFollowSection].forEach((section) => {
      if (!section) return;
      section.classList.toggle("is-image-only", activeImageOnly);
      section.classList.toggle("is-single-follow", visibleCount === 1);
      const control = section.querySelector(".popover-styles-grid, .popover-segmented-control");
      if (control) {
        control.classList.remove("columns-1", "columns-2", "columns-3");
        control.classList.add(`columns-${visibleCount}`);
      }
    });

    document.querySelectorAll("[data-ruler-follow='keyboard']").forEach((btn) => {
      btn.classList.toggle("is-hidden", !showKeyboard);
      btn.disabled = !showKeyboard;
    });

    document.querySelectorAll("[data-ruler-follow='trackpad']").forEach((btn) => {
      btn.classList.toggle("is-hidden", !showTrackpad);
      btn.disabled = !showTrackpad;
    });

    document.querySelectorAll("[data-ruler-follow]").forEach((btn) => {
      const isActive = !btn.classList.contains("is-hidden") && btn.dataset.rulerFollow === effectiveMode;
      btn.classList.toggle("active", isActive);
    });
  }

  async updatePdfRulerHeight(height) {
    const clamped = Math.max(16, Math.min(120, Math.round(Number(height) || 32)));
    if (this.ruler) {
      this.ruler.setPdfRulerHeight(clamped, true);
    }
    if (this.dom.popoverSliderPdfHeight) this.dom.popoverSliderPdfHeight.value = clamped;
    if (this.dom.popoverValPdfHeight) this.dom.popoverValPdfHeight.textContent = `${clamped} px`;
    if (this.dom.sliderPdfRulerHeight) this.dom.sliderPdfRulerHeight.value = clamped;
    if (this.dom.valPdfRulerHeight) this.dom.valPdfRulerHeight.textContent = `${clamped} px`;

    if (this.currentBook && (this.currentBook.isPdf || this.currentBook.format === "pdf")) {
      if (!this.currentBook.pdfRulerConfig) {
        this.currentBook.pdfRulerConfig = { height: 32, autoHeight: this.ruler?.pdfAutoHeight !== false };
      }
      this.currentBook.pdfRulerConfig.height = clamped;
      try {
        await storage.updateBookPdfRulerConfig(this.currentBook.id, this.currentBook.pdfRulerConfig);
      } catch (err) {
        console.warn("[LuminaApp] Nelze uložit pdfRulerConfig výšku:", err);
      }
    }
  }

  // --- KNIHOVNA & NAHRÁVÁNÍ ---

  async handleFileUpload(file) {
    if (this.isImporting) {
      console.warn("[LuminaApp] Import souboru již probíhá, požadavek ignorován.");
      return;
    }
    this.isImporting = true;
    try {
      const isPdf = file.name.toLowerCase().endsWith(".pdf") || file.type === "application/pdf";
      if (isPdf) {
        this.showToast("Zpracovávám PDF dokument...", "info");
        try {
          const fileHash = await computeFileHash(file);
          const bookId = `pdf_${fileHash}`;

          // Kontrola, zda kniha se stejným ID nebo obsahem již neexistuje v IndexedDB
          const existingBook = await storage.findBookByIdOrHash(bookId, fileHash);
          if (existingBook) {
            this.showToast(`Dokument „${existingBook.title}“ již v knihovně existuje.`, "info");
            await this.renderLibrary();
            await this.openBook(existingBook.id);
            return;
          }

          const buffer = await file.arrayBuffer();
          // Nezávislá kopie pro IndexedDB úložiště, aby nedošlo k chybě detached ArrayBuffer
          const storageBuffer = buffer.slice(0);
          this.isPdfMode = true;
          document.body.classList.add("is-pdf-mode");
          if (this.dom.readerContent) this.dom.readerContent.classList.add("is-pdf-mode");
          if (this.ruler) this.ruler.setPdfMode(true);

          if (this.currentParser) {
            this.currentParser.destroy();
            this.currentParser = null;
          }
          if (this.pdfLoader) {
            this.pdfLoader.destroy();
            this.pdfLoader = null;
          }

          this.pdfLoader = new PDFLoader(this, this.dom.readerContent);
          await this.pdfLoader.load(buffer);

          const title = file.name.replace(/\.pdf$/i, "");

          let coverDataUrl = null;
          try {
            if (this.pdfLoader.canvas) {
              coverDataUrl = this.pdfLoader.canvas.toDataURL("image/jpeg", 0.75);
            }
          } catch (e) {
            console.warn("Nepodařilo se vytvořit náhled obálky PDF:", e);
          }

          const pdfRulerConfig = { height: 32, autoHeight: true };
          const isImageOnly = !!this.pdfLoader.isImageOnlyPdf;
          const bookData = {
            id: bookId,
            fileHash,
            file_hash: fileHash,
            title: title,
            author: "PDF Dokument",
            creator: "PDF Dokument",
            fileName: file.name,
            file_name: file.name,
            file_path: `books/${bookId}.pdf`,
            format: "pdf",
            isPdf: true,
            isImageOnlyPdf: isImageOnly,
            language: "cs",
            description: `PDF dokument (${this.pdfLoader.numPages} stran)`,
            coverDataUrl,
            fileData: storageBuffer,
            data: storageBuffer,
            addedAt: Date.now(),
            lastReadAt: Date.now(),
            currentChapterIndex: 0,
            currentPageIndex: 0,
            totalChapters: 1,
            totalWords: this.pdfLoader.numPages * 250,
            wordsRead: 0,
            progressPercent: 0,
            pdfRulerConfig,
            syncedToCloud: false,
            isPendingSync: true
          };

          if (typeof storage.removeDeletedBookRecord === "function") {
            storage.removeDeletedBookRecord(bookId, { fileHash, filePath: bookData.file_path });
          }
          await storage.saveBook(bookData);
          supabaseSync.uploadBook(bookData).catch(err => {
            console.error("[Supabase Sync] PDF upload failed:", err);
          });
          this.currentBook = bookData;
          storage.setLastActiveBookId(bookId);

          this.setImageOnlyPdf(isImageOnly);
          if (this.ruler) this.ruler.setPdfMode(true, pdfRulerConfig);
          this.syncPdfRulerUI(pdfRulerConfig);
          this.setPdfRulerUIVisibility(true);

          this.showToast(`Dokument „${title}“ byl úspěšně přidán!`, "success");
          await this.renderLibrary();

          this.showReaderView();
          if (this.dom.bookTitleEl) this.dom.bookTitleEl.textContent = title;
          if (this.isVerticalReadingMode()) {
            await this.pdfLoader.renderAllPagesVertical(this.pdfLoader.currentPage);
          } else {
            await this.pdfLoader.renderPage(this.pdfLoader.currentPage, 0, { isReflow: true });
          }
          await this.renderPdfToc();
          this.updatePageUI();
          tracker.startSession(bookId, title, 0, (bookData.totalWords || 1), 0);
          this.pdfLoader.calculateTotalWordsInBackground(bookId);
        } catch (err) {
          console.error("Chyba při nahrávání PDF:", err);
          this.showToast(`Chyba při čtení PDF: ${err.message}`, "error");
        }
        return;
      }

      this.isPdfMode = false;
      document.body.classList.remove("is-pdf-mode");
      if (this.dom.readerContent) this.dom.readerContent.classList.remove("is-pdf-mode");
      this.setImageOnlyPdf(false);
      if (this.ruler) this.ruler.setPdfMode(false);
      this.setPdfRulerUIVisibility(false);
      if (this.pdfLoader) {
        this.pdfLoader.destroy();
        this.pdfLoader = null;
      }

      this.showToast("Zpracovávám EPUB soubor...", "info");
      try {
        const buffer = await file.arrayBuffer();
        // Nezávislá kopie pro IndexedDB a cloud synchronizaci, aby nedošlo k chybě detached ArrayBuffer
        const storageBuffer = buffer.slice(0);
        const parser = await EpubParser.parse(buffer);

        // Spočítáme slova
        const wordStats = await parser.calculateTotalWords();

        const bookId = parser.metadata.identifier || `book_${Date.now()}_${Math.random().toString(36).substr(2, 6)}`;

        let coverDataUrl = null;
        if (parser.coverBlobUrl) {
          // Převedeme na trvalý data URL pro uložení
          try {
            const res = await fetch(parser.coverBlobUrl);
            const blob = await res.blob();
            coverDataUrl = await this.blobToDataUrl(blob);
          } catch (e) {
            console.warn("Nepodařilo se převést obálku na DataURL:", e);
          }
        }

        const author = parser.metadata.creator || "Neznámý autor";
        const bookData = {
          id: bookId,
          title: parser.metadata.title || file.name.replace(/\.epub$/i, ""),
          author: author,
          creator: author,
          fileName: file.name,
          file_name: file.name,
          format: "epub",
          isPdf: false,
          language: parser.metadata.language || "cs",
          description: parser.metadata.description || "",
          coverDataUrl,
          fileData: storageBuffer,
          data: storageBuffer,
          addedAt: Date.now(),
          lastReadAt: Date.now(),
          progressUpdatedAt: 0,
          currentChapterIndex: 0,
          scrollPercent: 0,
          totalChapters: parser.spine.length,
          totalWords: wordStats.totalWords,
          wordsRead: 0,
          progressPercent: 0,
          syncedToCloud: false,
          isPendingSync: true
        };

        if (typeof storage.removeDeletedBookRecord === "function") {
          storage.removeDeletedBookRecord(bookId, { fileName: file.name, title: bookData.title });
        }
        await storage.saveBook(bookData);
        supabaseSync.uploadBook(bookData).catch(err => {
          console.error("[Supabase Sync] EPUB upload failed:", err);
        });
        this.showToast(`Kniha „${bookData.title}“ byla úspěšně přidána!`, "success");
        await this.renderLibrary();

        // Rovnou otevřít nově přidanou knihu
        await this.openBook(bookId);
      } catch (err) {
        console.error("Chyba při nahrávání EPUB:", err);
        this.showToast(`Chyba při čtení EPUB: ${err.message}`, "error");
      }
    } finally {
      this.isImporting = false;
      if (this.dom.fileInput) {
        this.dom.fileInput.value = "";
      }
    }
  }

  async loadLibrary() {
    try {
      if (this.isAuthenticatedSession()) {
        await supabaseSync.syncAll({ silent: true });
      }
    } catch (e) {
      console.warn("[Supabase Sync] Chyba při načítání knihovny z cloudu:", e);
    }
    await storage.deduplicateBooks();
    const books = await storage.getAllBooks();
    if (books && Array.isArray(books)) {
      books.forEach(b => storage.normalizeBookProgress(b));
    }
    await this.refreshStatsUI();
    return this.renderBookGrid(books);
  }

  async renderLibrary() {
    await storage.deduplicateBooks();
    const books = await storage.getAllBooks();
    return this.renderBookGrid(books);
  }

  renderBookGrid(books) {
    if (!this.dom.bookGrid) return;
    this.dom.bookGrid.innerHTML = "";

    if (!books || books.length === 0) {
      if (this.dom.emptyLibrary) this.dom.emptyLibrary.classList.remove("is-hidden");
      this.dom.bookGrid.classList.add("is-hidden");
      return;
    }

    if (this.dom.emptyLibrary) this.dom.emptyLibrary.classList.add("is-hidden");
    this.dom.bookGrid.classList.remove("is-hidden");

    books.forEach(book => {
      const card = this.createBookCard(book);
      this.dom.bookGrid.appendChild(card);
    });
  }

  createBookCard(book) {
    const extractProgressPercent = (src) => {
      if (!src || typeof src !== "object") return 0;
      const anchor = src.readingAnchor || src.reading_anchor;
      if (anchor && typeof anchor.bookProgress === "number" && !isNaN(anchor.bookProgress)) {
        return anchor.bookProgress;
      }
      if (typeof src.progress === "number" && !isNaN(src.progress)) {
        return (src.progress > 0 && src.progress < 1 && !anchor) ? src.progress * 100 : src.progress;
      }
      if (typeof src.scroll_progress === "number" && !isNaN(src.scroll_progress)) {
        return (src.scroll_progress > 0 && src.scroll_progress <= 1) ? src.scroll_progress * 100 : src.scroll_progress;
      }
      if (typeof src.progressPercent === "number" && !isNaN(src.progressPercent)) {
        return (src.progressPercent > 0 && src.progressPercent < 1 && !anchor) ? src.progressPercent * 100 : src.progressPercent;
      }
      if (typeof src.scrollPercent === "number" && !isNaN(src.scrollPercent)) {
        return (src.scrollPercent > 0 && src.scrollPercent <= 1) ? src.scrollPercent * 100 : src.scrollPercent;
      }
      if (src.currentPage && src.numPages) {
        return Math.round((src.currentPage / src.numPages) * 100);
      }
      if (src.current_page && src.total_pages) {
        return Math.round((src.current_page / src.total_pages) * 100);
      }
      if (typeof src.currentPageIndex === "number" && src.numPages) {
        return Math.round(((src.currentPageIndex + 1) / src.numPages) * 100);
      }
      return 0;
    };

    let progressValue = extractProgressPercent(book);

    if (book.id) {
      const cached = storage.getCachedBookProgress(book.id);
      if (cached) {
        const bookTs = getBookProgressTimestamp(book);
        const cachedTs = getBookProgressTimestamp(cached);
        if (cachedTs > bookTs || (progressValue === 0 && extractProgressPercent(cached) > 0)) {
          progressValue = extractProgressPercent(cached);
        }
      }
    }

    progressValue = Math.max(0, Math.min(100, Math.round(progressValue)));
    book.progress = progressValue;
    book.progressPercent = progressValue;

    const isCachedLocally = book.hasLocalFile === true || Boolean(book.fileData || book.data);
    const isDownloading = this._downloadingBookIds?.has(book.id);

    const card = document.createElement("div");
    card.className = "book-card";
    if (!isCachedLocally) card.classList.add("is-cloud-only");
    if (isDownloading) card.classList.add("is-downloading");
    card.dataset.bookId = book.id;
    card.setAttribute("tabindex", "0");

    const coverHtml = book.coverDataUrl
      ? `<img src="${book.coverDataUrl}" alt="${book.title}" class="book-cover-img" />`
      : `<div class="book-cover-placeholder">
           <span class="cover-icon" aria-hidden="true">
             <svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
               <path d="M2 6.5A2.5 2.5 0 0 1 4.5 4H10a2 2 0 0 1 2 2v13.5a1.5 1.5 0 0 0-1.5-1.5H4.5A2.5 2.5 0 0 1 2 15.5v-9Z"/>
               <path d="M22 6.5A2.5 2.5 0 0 0 19.5 4H14a2 2 0 0 0-2 2v13.5a1.5 1.5 0 0 1 1.5-1.5h6A2.5 2.5 0 0 0 22 15.5v-9Z"/>
             </svg>
           </span>
           <span class="cover-title">${book.title}</span>
         </div>`;

    const cloudBadgeHtml = !isCachedLocally
      ? `<span class="book-cloud-badge" title="Kniha je v cloudu – soubor se stáhne při prvním otevření" aria-label="Uloženo v cloudu">
           <svg width="12" height="12" viewBox="0.5 0 25 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
             <path d="M17.5 19H9a6.5 6.5 0 1 1 1.3-12.87A5.5 5.5 0 0 1 20.9 8.9 4.5 4.5 0 0 1 17.5 19Z"></path>
           </svg>
         </span>`
      : "";

    const loadingOverlayHtml = `
      <div class="book-card-loading-overlay" aria-hidden="true">
        <span class="book-card-spinner"></span>
        <span class="book-card-loading-label">Stahuji…</span>
      </div>`;

    const lastReadText = book.lastReadAt
      ? new Date(book.lastReadAt).toLocaleDateString("cs-CZ")
      : "Nová";

    card.innerHTML = `
      <div class="book-cover-wrapper">
        ${coverHtml}
        ${cloudBadgeHtml}
        ${loadingOverlayHtml}
        <div class="book-card-actions">
          <button class="btn-delete-book" title="Odebrat knihu" data-id="${book.id}">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 6h18m-2 0v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>
          </button>
        </div>
      </div>
      <div class="book-info">
        <h3 class="book-title" title="${book.title}">${book.title}</h3>
        <p class="book-author">${book.author || book.creator || ""}</p>
        <div class="book-meta">
          <div class="book-progress-bar-small book-card-progress-bar">
            <div class="fill book-progress-fill progress-fill" style="width: ${progressValue}%;"></div>
          </div>
          <div class="book-meta-text">
            <span class="book-progress-text">${progressValue}%</span>
            <span>${lastReadText}</span>
          </div>
        </div>
      </div>
    `;

    if (book.coverDataUrl) {
      const coverWrapper = card.querySelector(".book-cover-wrapper");
      const coverImg = card.querySelector(".book-cover-img");
      this.applyTextCoverThemeIfPlainPage(book, coverWrapper, coverImg);
    }

    // Otevření knihy (kliknutím nebo klávesnicí)
    card.addEventListener("click", (e) => {
      if (e.target.closest(".btn-delete-book")) return;
      this.openBook(book.id);
    });
    card.addEventListener("keydown", (e) => {
      if (e.target.closest(".btn-delete-book")) return;
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        this.openBook(book.id);
      }
    });

    // Smazání knihy
    const btnDelete = card.querySelector(".btn-delete-book");
    btnDelete.addEventListener("click", async (e) => {
      e.stopPropagation();
      if (confirm(`Opravdu chcete odebrat knihu „${book.title}“ z knihovny?`)) {
        const bookSnapshot = { ...book };
        if (this.currentBook && this.currentBook.id === book.id) {
          this.currentBook = null;
        }
        if (this._supabaseSyncTimer) {
          clearTimeout(this._supabaseSyncTimer);
          this._supabaseSyncTimer = null;
        }
        if (this.saveProgressTimer) {
          clearTimeout(this.saveProgressTimer);
          this.saveProgressTimer = null;
        }
        if (supabaseSync && typeof supabaseSync.markBookPendingDeletion === "function") {
          supabaseSync.markBookPendingDeletion(bookSnapshot);
        }

        await storage.deleteBook(book.id);
        if (typeof storage.recalculateAndNormalizeStats === "function") {
          await storage.recalculateAndNormalizeStats().catch(() => {});
        }
        await this.renderLibrary();
        await this.refreshStatsUI();

        const cloudRes = await supabaseSync.deleteBook(bookSnapshot).catch(err => {
          console.warn("[SupabaseSync] Smazání knihy z cloudu selhalo:", err);
          return { success: false, error: err };
        });

        if (cloudRes?.success) {
          this.showToast(`Kniha byla odebrána`, "info");
        } else if (cloudRes?.reason === "offline") {
          this.showToast(`Kniha byla odebrána lokálně (smaže se ze serveru po připojení)`, "info");
        } else {
          this.showToast(`Kniha odebrána lokálně; smazání ze serveru se zopakuje při příští synchronizaci`, "warning");
        }
      }
    });

    return card;
  }

  /**
   * Zjistí, zda úvodní náhled knihy tvoří jen bílá stránka s textem (bez barevného přebalu),
   * a pokud ano, označí kontejner třídou .is-text-cover pro přizpůsobení motivu aplikace.
   */
  applyTextCoverThemeIfPlainPage(book, coverWrapper, coverImg) {
    if (!coverWrapper || !coverImg || !book?.coverDataUrl) return;
    if (!this._textCoverCache) this._textCoverCache = new Map();

    const cacheKey = book.id || `${book.coverDataUrl.length}_${book.coverDataUrl.slice(0, 48)}`;
    if (this._textCoverCache.has(cacheKey)) {
      coverWrapper.classList.toggle("is-text-cover", !!this._textCoverCache.get(cacheKey));
      return;
    }

    const analyze = () => {
      let isPlainWhitePage = false;
      try {
        const w = 32;
        const h = 48;
        const canvas = document.createElement("canvas");
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext("2d", { willReadFrequently: true });
        if (ctx) {
          ctx.drawImage(coverImg, 0, 0, w, h);
          const data = ctx.getImageData(0, 0, w, h).data;
          const totalPixels = w * h;
          let whiteCount = 0;
          let colorfulCount = 0;

          for (let i = 0; i < data.length; i += 4) {
            const r = data[i];
            const g = data[i + 1];
            const b = data[i + 2];
            const a = data[i + 3];
            if (a < 20 || (r >= 225 && g >= 225 && b >= 225)) {
              whiteCount++;
            }
            const maxC = Math.max(r, g, b);
            const minC = Math.min(r, g, b);
            if (maxC - minC > 35) {
              colorfulCount++;
            }
          }

          const whiteRatio = whiteCount / totalPixels;
          const colorfulRatio = colorfulCount / totalPixels;
          isPlainWhitePage = whiteRatio >= 0.62 && colorfulRatio < 0.04;
        }
      } catch (e) {
        isPlainWhitePage = false;
      }

      this._textCoverCache.set(cacheKey, isPlainWhitePage);
      coverWrapper.classList.toggle("is-text-cover", isPlainWhitePage);
    };

    if (coverImg.complete && coverImg.naturalWidth > 0) {
      analyze();
    } else {
      coverImg.addEventListener("load", analyze, { once: true });
    }
  }

  // --- CLOUD SYNC & ZÁLOHOVÁNÍ (SUPABASE) ---

  initCloudSync() {
    supabaseSync.onStatusChange((status) => {
      if (status === "syncing" && this.isAuthenticatedSession()) {
        this._authSyncStarted = true;
      } else if (status === "synced" && this.isAuthenticatedSession() && this._authSyncStarted) {
        this._hasCompletedAuthSync = true;
      }
      this.updateSyncUI(status);
    });

    supabaseSync.onSyncCompleted(async (stats) => {
      if (this.isAuthenticatedSession() && this._authSyncStarted) {
        this._hasCompletedAuthSync = true;
        this.updateSyncUI("synced");
      }
      const isReaderActive = this.dom.viewReader && !this.dom.viewReader.classList.contains("is-hidden");
      const isStatsModalOpen = this.dom.statsModal && this.dom.statsModal.classList.contains("open");
      if (isReaderActive && this.currentBook && stats?.bookmarksUpdatedBookIds?.includes(this.currentBook.id)) {
        this.updateBookmarkButtonUI();
        if (this._activeTocTab === "bookmarks") {
          this.renderBookmarks();
        }
      }
      if (isReaderActive && !isStatsModalOpen) {
        this._libraryNeedsRefresh = true;
        this._statsNeedRefresh = true;
        return;
      }
      console.log("[LuminaApp] Cloud sync byl dokončen, obnovuji statistiky a knihovnu:", stats);
      await this.refreshStatsUI();
      if (!isReaderActive) {
        await this.renderLibrary();
      }
    });

    // Globální posluchač události dokončení synchronizace a rekonsiliace relací
    window.addEventListener("lumina-sync-completed", async (e) => {
      if (this.isAuthenticatedSession()) {
        this.refreshAccountQuota();
      }
      const isReaderActive = this.dom.viewReader && !this.dom.viewReader.classList.contains("is-hidden");
      const isStatsModalOpen = this.dom.statsModal && this.dom.statsModal.classList.contains("open");
      if (!isReaderActive || isStatsModalOpen) {
        await this.refreshStatsUI();
      }
    });

    window.addEventListener("lumina-quota-changed", () => {
      if (this.isAuthenticatedSession()) {
        this.refreshAccountQuota();
      }
    });

    window.addEventListener("lumina-quota-exceeded", () => {
      this.showToast(
        "Nelze zálohovat do cloudu – překročen limit úložiště. Kniha zůstává dostupná lokálně na tomto zařízení. Pro synchronizaci uvolněte místo smazáním starších knih.",
        "error",
        7000
      );
      if (this.isAuthenticatedSession()) {
        this.refreshAccountQuota();
      }
    });
  }

  updateSyncUI(status) {
    const btn = this.dom.btnCloudSync;
    if (!btn) return;

    let effectiveStatus = status || "idle";
    const isAuthenticated = this.isAuthenticatedSession();
    if (!isAuthenticated) {
      if (effectiveStatus === "synced" || effectiveStatus === "syncing" || effectiveStatus === "error") {
        effectiveStatus = navigator.onLine ? "idle" : "offline";
      }
    } else if (effectiveStatus === "synced" && !this._hasCompletedAuthSync) {
      effectiveStatus = navigator.onLine ? "idle" : "offline";
    }

    btn.classList.remove("status-idle", "status-syncing", "status-synced", "status-error", "status-offline");
    btn.classList.add(`status-${effectiveStatus}`);

    const iconIdle = btn.querySelector(".icon-sync-idle");
    const iconSpin = btn.querySelector(".icon-sync-spin");
    const iconDone = btn.querySelector(".icon-sync-done");
    const iconOffline = btn.querySelector(".icon-sync-offline");

    if (iconIdle) iconIdle.classList.toggle("is-hidden", effectiveStatus !== "idle");
    if (iconSpin) iconSpin.classList.toggle("is-hidden", effectiveStatus !== "syncing");
    if (iconDone) iconDone.classList.toggle("is-hidden", effectiveStatus !== "synced");
    if (iconOffline) iconOffline.classList.toggle("is-hidden", effectiveStatus !== "offline" && effectiveStatus !== "error");

    const textEl = this.dom.syncStatusText;
    if (textEl) {
      if (effectiveStatus === "syncing") {
        textEl.textContent = "Synchronizuji...";
      } else if (effectiveStatus === "synced") {
        textEl.textContent = "Synchronizováno";
      } else if (effectiveStatus === "offline") {
        textEl.textContent = "Offline";
      } else if (effectiveStatus === "error") {
        textEl.textContent = "Chyba syncu";
      } else {
        textEl.textContent = "Cloud Sync";
      }
    }

    const mobileTextEl = this.dom.syncStatusMobileText;
    if (mobileTextEl) {
      if (effectiveStatus === "syncing") {
        mobileTextEl.textContent = "Sync…";
      } else if (effectiveStatus === "offline") {
        mobileTextEl.textContent = "Offline";
      } else if (effectiveStatus === "error") {
        mobileTextEl.textContent = "Chyba";
      } else {
        mobileTextEl.textContent = "Cloud";
      }
    }

    if (effectiveStatus === "synced") {
      btn.title = "Všechny knihy a postup čtení jsou synchronizovány se Supabase";
    } else if (effectiveStatus === "syncing") {
      btn.title = "Probíhá synchronizace se Supabase cloudem...";
    } else if (effectiveStatus === "offline") {
      btn.title = "Aplikace běží offline. Veškerá data jsou bezpečně v zařízení.";
    } else if (effectiveStatus === "error") {
      btn.title = "Při synchronizaci došlo k chybě. Klikněte pro opakování.";
    } else {
      btn.title = "Synchronizovat knihy a postup čtení s cloudem";
    }
  }

  setBookCardDownloading(bookId, isDownloading) {
    if (!bookId) return;
    if (!this._downloadingBookIds) this._downloadingBookIds = new Set();
    if (isDownloading) {
      this._downloadingBookIds.add(bookId);
    } else {
      this._downloadingBookIds.delete(bookId);
    }
    if (this.dom.bookGrid) {
      const cards = this.dom.bookGrid.querySelectorAll(".book-card");
      for (const card of cards) {
        if (card.dataset.bookId === bookId) {
          card.classList.toggle("is-downloading", !!isDownloading);
          if (!isDownloading) {
            card.classList.remove("is-cloud-only");
          }
        }
      }
    }
  }

  async handleManualCloudSync() {
    if (!this.isAuthenticatedSession()) {
      this.showToast("Pro cloudovou synchronizaci se prosím přihlaste.", "info");
      this.openLoginModal();
      return;
    }
    await ensureActiveUserIsolation(getCurrentSession() || getCurrentUser());
    this._authSyncStarted = true;
    this.showToast("Synchronizuji metadata a postup s cloudem...", "info");
    const res = await supabaseSync.syncAll();
    if (res?.success) {
      this._hasCompletedAuthSync = true;
      this.updateSyncUI("synced");
      const stats = res.stats || {};
      const parts = [];
      if (stats.metadataSynced > 0) parts.push(`nová metadata knih: ${stats.metadataSynced}`);
      if (stats.deletedFromCloud > 0) parts.push(`odebráno z cloudu: ${stats.deletedFromCloud}`);
      if (stats.coversDownloaded > 0) parts.push(`obálky: ${stats.coversDownloaded}`);
      if (stats.downloaded > 0) parts.push(`staženo knih: ${stats.downloaded}`);
      if (stats.uploaded > 0) parts.push(`nahráno knih: ${stats.uploaded}`);
      if (stats.updatedFromCloud > 0) parts.push(`postup z cloudu`);
      if (stats.uploadedToCloud > 0) parts.push(`postup odeslán`);
      if (stats.sessionsDownloaded > 0) parts.push(`relace staženy: ${stats.sessionsDownloaded}`);
      if (stats.sessionsUploaded > 0) parts.push(`relace odeslány: ${stats.sessionsUploaded}`);
      if (stats.sessionsPurged > 0) parts.push(`relace promazány: ${stats.sessionsPurged}`);
      if (stats.sessionsMerged > 0) parts.push(`statistiky sloučeny`);
      
      const msg = parts.length > 0
        ? `Cloudová synchronizace dokončena (${parts.join(", ")})`
        : "Všechny knihy a statistiky čtení jsou aktuální.";
      this.showToast(msg, "success");
      await this.refreshStatsUI();
      await this.renderLibrary();
    } else if (res?.reason === "offline") {
      this.showToast("Zařízení je offline. Knihovna funguje plně lokálně.", "warning");
      await this.refreshStatsUI();
    } else if (res?.reason === "already_syncing") {
      this.showToast("Synchronizace již probíhá...", "info");
    } else {
      this.showToast("Synchronizace se nezdařila. Zkontrolujte připojení k internetu.", "error");
      await this.refreshStatsUI();
    }
  }

  async syncWithCloud(interactive = false) {
    if (!this.isAuthenticatedSession()) {
      this.updateSyncUI(navigator.onLine ? "idle" : "offline");
      return { success: false, reason: "unauthenticated" };
    }
    try {
      this._authSyncStarted = true;
      const res = await supabaseSync.syncAll({ silent: !interactive });
      if (res?.success) {
        this._hasCompletedAuthSync = true;
        this.updateSyncUI("synced");
        if (res.stats?.metadataSynced > 0 || res.stats?.deletedFromCloud > 0 || res.stats?.coversDownloaded > 0 || res.stats?.downloaded > 0 || res.stats?.updatedFromCloud > 0) {
          await this.renderLibrary();
          if (this.currentBook) {
            const refreshed = await storage.getBook(this.currentBook.id);
            if (refreshed && (refreshed.lastReadAt || 0) > (this.currentBook.lastReadAt || 0)) {
              this.currentBook = refreshed;
            }
          }
        }
        await this.refreshStatsUI();
      }
      return res;
    } catch (err) {
      console.warn("[LuminaApp] syncWithCloud selhal:", err);
      return { success: false, reason: "error" };
    }
  }

  // --- ČTENÍ KNIHY ---

  async openBook(bookId, options = {}) {
    if (!bookId) return;
    if (this._downloadingBookIds?.has(bookId) || this._isOpeningBook) return;

    let book = await storage.getBook(bookId);
    if (!book) {
      this.showToast("Kniha nebyla v databázi nalezena.", "error");
      return;
    }

    // 0. Striktní on-demand (lazy) stažení binárního souboru knihy až při kliknutí, pokud ještě není v IndexedDB
    let rawBinary = await storage.getBookFile(book.id);
    if (!rawBinary) {
      if (options.isAutoRestore) {
        localStorage.setItem("lumina_active_view", "library");
        return;
      }
      if (!supabaseSync || !supabaseSync.isOnline()) {
        this.showToast("Kniha není uložena v zařízení a jste offline. Připojte se pro stažení.", "error");
        return;
      }

      this.setBookCardDownloading(book.id, true);
      this.showToast(`Stahuji knihu „${book.title}“ z cloudu...`, "info");
      try {
        const dl = await supabaseSync.downloadBookFile(book);
        if (!dl || !dl.arrayBuffer) {
          this.showToast("Soubor knihy se nepodařilo stáhnout z cloudu.", "error");
          return;
        }
        rawBinary = dl.arrayBuffer;
        if (dl.book) {
          book = dl.book;
        }
        this._libraryNeedsRefresh = true;
      } catch (dlErr) {
        console.error("[LuminaApp] Chyba při on-demand stahování knihy:", dlErr);
        this.showToast(`Nepodařilo se stáhnout knihu: ${dlErr?.message || "chyba sítě"}`, "error");
        return;
      } finally {
        this.setBookCardDownloading(bookId, false);
        if (book.id !== bookId) {
          this.setBookCardDownloading(book.id, false);
        }
      }
    } else {
      this.showToast("Otevírám knihu...", "info");
    }

    if (this.currentParser) {
      this.currentParser.destroy();
      this.currentParser = null;
    }
    if (this.pdfLoader) {
      this.pdfLoader.destroy();
      this.pdfLoader = null;
    }

    try {
      this._isOpeningBook = true;
      this._isRestoringPosition = true;
      this._currentEpubAnchor = null;
      this._pendingReflowAnchor = null;
      this._chapterTextIndexCache = new Map();
      this.currentBook = book;
      if (typeof tracker !== "undefined") {
        tracker.initBookProgress(book.id, book);
      }
      if (this.ruler) {
        this.ruler.resetSessionTracking();
      }
      this._chapterDataCache = new Map();
      this._bionicChapterCache = new Map();
      this._cachedColumnStep = null;
      this._isLoadingNextChapter = false;
      this._isLoadingPrevChapter = false;
      this._isModeTransitioning = false;
      this.searchIndexCache = new Map();
      this.clearSearch();
      storage.setLastActiveBookId(book.id);

      // 1. Porovnáme IndexedDB vs localStorage podle přesného časového razítka
      try {
        const cached = storage.getCachedBookProgress(book.id);
        if (cached) {
          const idbTime = getBookProgressTimestamp(book);
          const lsTime = getBookProgressTimestamp(cached);
          if (lsTime > idbTime || (lsTime === idbTime && cached.readingAnchor && !book.readingAnchor)) {
            if (typeof cached.currentChapterIndex === "number") book.currentChapterIndex = cached.currentChapterIndex;
            if (typeof cached.currentPageIndex === "number") book.currentPageIndex = cached.currentPageIndex;
            if (typeof cached.currentPage === "number") book.currentPage = cached.currentPage;
            if (typeof cached.pageRatio === "number") book.pageRatio = cached.pageRatio;
            if (typeof cached.scrollPercent === "number") book.scrollPercent = cached.scrollPercent;
            if (typeof cached.progress === "number") book.progress = cached.progress;
            if (typeof cached.progressPercent === "number") book.progressPercent = cached.progressPercent;
            if (cached.readingAnchor) book.readingAnchor = cached.readingAnchor;
            if (lsTime > 0) {
              book.progressUpdatedAt = lsTime;
              book.lastReadAt = lsTime;
            }
          }
        }
      } catch (e) {
        console.warn("[LuminaApp] Nelze načíst mezipaměť postupu z localStorage:", e);
      }

      // 2. Před vykreslením nebo odesláním dat vždy porovnáme lokální stav se vzdáleným stavem v Supabase
      let localTimeBeforeRemote = getBookProgressTimestamp(book);
      let shouldPushLocalAfterRestore = false;
      if (supabaseSync && typeof supabaseSync.isOnline === "function" && supabaseSync.isOnline()) {
        try {
          const remoteResult = await Promise.race([
            supabaseSync.fetchBookProgress(book.id, book),
            new Promise((resolve) => setTimeout(() => resolve(null), 2500))
          ]);
          if (remoteResult && remoteResult.cloudRow && Object.prototype.hasOwnProperty.call(remoteResult.cloudRow, "bookmarks")) {
            supabaseSync._booksSchemaHasBookmarksCol = true;
            await supabaseSync.reconcileBookBookmarks(book.id, remoteResult.cloudRow.bookmarks, { pushIfChanged: true });
          }
          if (remoteResult && remoteResult.progressUpdates) {
            const cloudTime = remoteResult.timestamp || 0;
            if (cloudTime > localTimeBeforeRemote + 50) {
              Object.assign(book, remoteResult.progressUpdates);
              await storage.updateBookProgress(book.id, remoteResult.progressUpdates);
              try {
                localStorage.setItem(`lumina_progress_${book.id}`, JSON.stringify(remoteResult.progressUpdates));
              } catch (_) {}
              if (typeof tracker !== "undefined") {
                tracker.initBookProgress(book.id, book);
              }
              console.log(`[LuminaApp] Při otevírání vyhrál novější postup z cloudu (ts: ${cloudTime} > ${localTimeBeforeRemote}).`);
            } else if (localTimeBeforeRemote > cloudTime + 50) {
              shouldPushLocalAfterRestore = true;
            }
          }
        } catch (remoteCheckErr) {
          console.warn("[LuminaApp] Kontrola vzdálené pozice před otevřením selhala, používám lokální:", remoteCheckErr);
        }
      }

      if (book.isPdf || book.format === "pdf") {
        this.isPdfMode = true;
        document.body.classList.add("is-pdf-mode");
        if (this.dom.readerContent) this.dom.readerContent.classList.add("is-pdf-mode");
        const isKnownImageOnly = book.isImageOnlyPdf === true;
        this.setImageOnlyPdf(isKnownImageOnly);
        const pdfConfig = book.pdfRulerConfig || {
          height: 32,
          autoHeight: this.settings.ruler.pdfAutoHeight !== false
        };
        if (pdfConfig.autoHeight === undefined) {
          pdfConfig.autoHeight = this.settings.ruler.pdfAutoHeight !== false;
        }
        if (this.ruler) this.ruler.setPdfMode(true, pdfConfig);
        this.syncPdfRulerUI(pdfConfig);
        this.setPdfRulerUIVisibility(true);

        if (!this.pdfLoader) {
          this.pdfLoader = new PDFLoader(this, this.dom.readerContent);
        }

        const targetPage = (typeof book.currentPageIndex === "number" && book.currentPageIndex >= 0)
          ? book.currentPageIndex + 1
          : 1;

        this.showReaderView();
        if (this.dom.bookTitleEl) this.dom.bookTitleEl.textContent = book.title;

        // Zahájíme novou relaci čtení pro PDF dokument
        tracker.startSession(book.id, book.title, 0, (book.totalWords || 1), 0);

        try {
          const rawPdf = rawBinary || book.fileData || book.data;
          if (!rawPdf) {
            throw new Error("PDF dokument neobsahuje žádná data souboru.");
          }
          let fileBuffer;
          if (rawPdf instanceof ArrayBuffer) {
            fileBuffer = rawPdf.slice(0);
          } else if (rawPdf instanceof Blob) {
            fileBuffer = await rawPdf.arrayBuffer();
          } else if (ArrayBuffer.isView(rawPdf)) {
            fileBuffer = rawPdf.buffer.slice(rawPdf.byteOffset, rawPdf.byteOffset + rawPdf.byteLength);
          } else {
            fileBuffer = rawPdf;
          }
          await this.pdfLoader.load(fileBuffer, targetPage);
          this.setImageOnlyPdf(this.pdfLoader.isImageOnlyPdf);
          if (targetPage > 1 && this.pdfLoader.currentPage !== targetPage) {
            await this.pdfLoader.goToPage(targetPage);
          }

          this.syncRulerAfterBookLoad({ isPdf: true });

          await this.renderPdfToc();
          this.updatePageUI();
          this.pdfLoader.calculateTotalWordsInBackground(book.id);
        } finally {
          this._isOpeningBook = false;
          this._isRestoringPosition = false;
        }
        if (shouldPushLocalAfterRestore) {
          supabaseSync.syncProgress(book.id, {
            currentChapterIndex: 0,
            currentPageIndex: Math.max(0, (this.pdfLoader?.currentPage || targetPage) - 1),
            scrollPercent: book.scrollPercent,
            pageRatio: book.pageRatio,
            progressUpdatedAt: localTimeBeforeRemote,
            lastReadAt: localTimeBeforeRemote,
            pdfRulerHeight: book.pdfRulerConfig?.height
          }, { immediate: true });
        }
        return;
      }

      this.isPdfMode = false;
      document.body.classList.remove("is-pdf-mode");
      if (this.dom.readerContent) this.dom.readerContent.classList.remove("is-pdf-mode");
      this.setImageOnlyPdf(false);
      if (this.ruler) this.ruler.setPdfMode(false);
      this.setPdfRulerUIVisibility(false);

      const rawBuffer = rawBinary || book.fileData || book.data;
      if (!rawBuffer) {
        throw new Error("Kniha neobsahuje žádná data souboru.");
      }
      let epubBuffer;
      if (rawBuffer instanceof ArrayBuffer) {
        epubBuffer = rawBuffer.slice(0);
      } else if (rawBuffer instanceof Blob) {
        epubBuffer = await rawBuffer.arrayBuffer();
      } else if (ArrayBuffer.isView(rawBuffer)) {
        epubBuffer = rawBuffer.buffer.slice(rawBuffer.byteOffset, rawBuffer.byteOffset + rawBuffer.byteLength);
      } else {
        epubBuffer = rawBuffer;
      }

      this.currentParser = await EpubParser.parse(epubBuffer);

      if (this.dom.bookTitleEl) this.dom.bookTitleEl.textContent = book.title;
      this.renderToc();

      // Zobrazit reader view ještě PŘED měřením rozměrů, aby clientWidth a scrollWidth nebyly 0!
      this.showReaderView();

      // Rychle spočítáme celkový počet slov knihy na pozadí a zkusíme obnovit přesné stránkování z cache
      this.bookWordCounts = null;
      this.bookPagination = null;
      this.invalidateMeasuredPagination(true);
      const hasCachedPagination = this.tryRestoreCachedPagination(book.id);
      this.recomputeGlobalPagination();
      const wordCountPromise = this.currentParser.calculateTotalWords().then(counts => {
        this.bookWordCounts = counts;
        if (!this._calibratedWordsPerPage && this.currentChapterWords >= 150 && this.totalPagesInChapter >= 2) {
          this._calibratedWordsPerPage = Math.max(50, Math.min(1200, Math.round(this.currentChapterWords / this.totalPagesInChapter)));
        }
        if (!this._fullPaginationMeasured) {
          this.recomputeGlobalPagination();
          this.renderScrubberTicks();
          this.updatePageUI();
        }
        return counts;
      }).catch(e => {
        console.warn("Nelze spočítat celková slova knihy:", e);
        return null;
      });

      // Obnovení kapitoly a přesné pozice (primárně přes obsahovou kotvu, se zpětnou kompatibilitou pro starší záznamy)
      const maxSpineIdx = Math.max(0, (this.currentParser.spine?.length || 1) - 1);
      let targetPage = 0;
      if (book.readingAnchor && typeof book.readingAnchor === "object") {
        const anchorCh = typeof book.readingAnchor.chapterIndex === "number"
          ? book.readingAnchor.chapterIndex
          : (Number(book.currentChapterIndex) || 0);
        this.currentChapterIndex = Math.max(0, Math.min(maxSpineIdx, anchorCh));
        targetPage = {
          anchor: book.readingAnchor,
          ratio: book.readingAnchor.chapterRatio ?? book.pageRatio,
          fallbackPage: typeof book.currentPageIndex === "number" ? book.currentPageIndex : 0
        };
      } else {
        let legacyCh = Number(book.currentChapterIndex) || 0;
        let legacyRatio = typeof book.pageRatio === "number" ? book.pageRatio : undefined;
        let legacyPageIdx = typeof book.currentPageIndex === "number" ? book.currentPageIndex : undefined;
        const legacyPct = Number(book.progressPercent ?? book.progress ?? 0) || 0;

        // Zpětná kompatibilita: pokud je uloženo pouze celkové procento bez kapitoly/stránky
        if (legacyCh === 0 && (!legacyPageIdx || legacyPageIdx === 0) && (!legacyRatio || legacyRatio === 0) && legacyPct > 0) {
          const counts = await wordCountPromise;
          const frac = Math.max(0, Math.min(1, legacyPct / 100));
          if (counts && counts.totalWords > 0 && Array.isArray(counts.chapterWords)) {
            const targetWord = frac * counts.totalWords;
            let acc = 0;
            for (let ci = 0; ci < counts.chapterWords.length; ci++) {
              const cw = counts.chapterWords[ci] || 0;
              if (acc + cw >= targetWord || ci === counts.chapterWords.length - 1) {
                legacyCh = ci;
                legacyRatio = cw > 0 ? Math.max(0, Math.min(1, (targetWord - acc) / cw)) : 0;
                break;
              }
              acc += cw;
            }
          } else {
            const pos = frac * (maxSpineIdx + 1);
            legacyCh = Math.min(maxSpineIdx, Math.floor(pos));
            legacyRatio = pos - legacyCh;
          }
        }

        this.currentChapterIndex = Math.max(0, Math.min(maxSpineIdx, legacyCh));
        targetPage = typeof legacyPageIdx === "number" && legacyPageIdx >= 0
          ? { fallbackPage: legacyPageIdx, pageIndex: legacyPageIdx, ratio: legacyRatio }
          : (legacyRatio !== undefined ? { ratio: legacyRatio } : 0);
      }

      try {
        await this.loadCurrentChapter(targetPage);
        this.syncRulerAfterBookLoad({ isPdf: false });
        this._currentEpubAnchor = book.readingAnchor || this.captureCurrentEpubAnchor();
      } finally {
        this._isOpeningBook = false;
        this._isRestoringPosition = false;
      }

      if (!hasCachedPagination && !this._fullPaginationMeasured) {
        this.scheduleFullBookPaginationMeasurement(0);
      }

      if (shouldPushLocalAfterRestore && localTimeBeforeRemote > 0) {
        supabaseSync.syncProgress(book.id, {
          currentChapterIndex: this.currentChapterIndex,
          currentPageIndex: this.currentPageIndex,
          pageRatio: book.pageRatio,
          scrollPercent: book.scrollPercent,
          readingAnchor: book.readingAnchor || this._currentEpubAnchor || null,
          progressUpdatedAt: localTimeBeforeRemote,
          lastReadAt: localTimeBeforeRemote
        }, { immediate: true });
      }
    } catch (err) {
      this._isOpeningBook = false;
      this._isRestoringPosition = false;
      console.error("Chyba při otevírání knihy:", err);
      this.showToast(`Knihu se nepodařilo otevřít: ${err.message}`, "error");
    }
  }

  schedulePdfViewportRelayout(options = {}) {
    if (!this.isPdfMode || !this.pdfLoader || this.dom.viewReader?.classList.contains("is-hidden")) {
      return;
    }
    if (this._pdfRelayoutTimer) {
      clearTimeout(this._pdfRelayoutTimer);
      this._pdfRelayoutTimer = null;
    }
    const run = async () => {
      if (!this.isPdfMode || !this.pdfLoader || this.dom.viewReader?.classList.contains("is-hidden")) {
        return;
      }
      if (this.isVerticalReadingMode()) {
        await this.pdfLoader.renderAllPagesVertical(this.pdfLoader.currentPage);
      } else {
        await this.pdfLoader.renderPage(this.pdfLoader.currentPage, 0, { isReflow: true });
      }
      this.updatePageUI();
      if (this.ruler && this.ruler.enabled) {
        this.ruler.refreshLines(false);
        if (this.ruler.wordTracking && typeof this.ruler.refreshWords === "function") {
          this.ruler.refreshWords();
        }
        this.ruler.applyPosition();
      }
    };

    if (options.immediate) {
      run();
      return;
    }
    this._pdfRelayoutTimer = setTimeout(run, 120);
  }

  onPdfPageRendered(currentPage, numPages, isReflow = false, isInitial = false, explicitDirection = null) {
    const prevPageIndex = this.currentPageIndex;
    this.currentPageIndex = currentPage - 1;
    this.totalPagesInChapter = numPages;
    const isInitialLoad = !!isInitial || !!this._isOpeningBook;
    const isPageChanged = !isReflow && !isInitialLoad && this.currentPageIndex !== prevPageIndex;
    const direction = explicitDirection !== null
      ? explicitDirection
      : (isPageChanged ? (this.currentPageIndex > prevPageIndex ? 1 : -1) : 0);
    if (isPageChanged || isInitialLoad) {
      this.wordsCreditedOnCurrentPage = 0;
    }
    if (this.currentBook) {
      const visibleWords = this.getVisibleWordsOnCurrentPage();
      tracker.onPageChange({
        bookId: this.currentBook.id,
        bookTitle: this.currentBook.title,
        chapterIndex: 0,
        pageIndex: this.currentPageIndex,
        visibleWords: visibleWords,
        direction: isInitialLoad ? 0 : direction,
        isReflow: !!isReflow,
        isInitialLoad: isInitialLoad
      });
    }
    const progress = numPages > 0 ? currentPage / numPages : 0;
    tracker.updateScrollProgress(progress);
    this.updatePageUI();
    this.saveProgress();

    // Re-synchronize reading ruler with the freshly rendered text layer
    if (this.ruler && this.ruler.enabled) {
      if (isReflow) {
        requestAnimationFrame(() => {
          if (!this.ruler || !this.ruler.enabled) return;
          this.ruler.refreshLines(false);
          if (this.ruler.wordTracking && typeof this.ruler.refreshWords === "function") {
            this.ruler.refreshWords();
          }
          this.ruler.applyPosition();
        });
      } else {
        this.ruler.onPageChange(direction, isPageChanged, true);
      }
    }
    this.releaseNavigationLocks();
  }

  async renderPdfToc() {
    if (!this.dom.tocList) return;
    this.dom.tocList.innerHTML = "";
    if (!this.pdfLoader || !this.pdfLoader.pdfDoc) {
      this.dom.tocList.innerHTML = `<li class="toc-empty">Dokument neobsahuje obsah.</li>`;
      return;
    }

    try {
      const outline = await this.pdfLoader.pdfDoc.getOutline();
      if (outline && outline.length > 0) {
        for (const item of outline) {
          const li = document.createElement("li");
          li.className = "toc-item";
          li.textContent = item.title;

          li.addEventListener("click", async () => {
            tracker.cancelCurrentPageDwell();
            let pageNum = 1;
            if (typeof item.dest === "string") {
              const dest = await this.pdfLoader.pdfDoc.getDestination(item.dest);
              if (dest) {
                const pageIndex = await this.pdfLoader.pdfDoc.getPageIndex(dest[0]);
                pageNum = pageIndex + 1;
              }
            } else if (Array.isArray(item.dest)) {
              const pageIndex = await this.pdfLoader.pdfDoc.getPageIndex(item.dest[0]);
              pageNum = pageIndex + 1;
            }
            await this.pdfLoader.goToPage(pageNum);
            this.closeDrawer("toc");
          });

          this.dom.tocList.appendChild(li);
        }
        return;
      }
    } catch (e) {
      console.warn("Chyba při čtení osnovy PDF:", e);
    }

    const numPages = this.pdfLoader.numPages || 0;
    if (numPages <= 0) {
      this.dom.tocList.innerHTML = `<li class="toc-empty">Dokument neobsahuje obsah.</li>`;
      return;
    }

    const step = numPages > 50 ? 10 : 1;
    for (let p = 1; p <= numPages; p += step) {
      const li = document.createElement("li");
      li.className = "toc-item";
      li.textContent = `Strana ${p}`;
      li.dataset.page = p;
      li.addEventListener("click", async () => {
        tracker.cancelCurrentPageDwell();
        await this.pdfLoader.goToPage(p);
        this.closeDrawer("toc");
      });
      this.dom.tocList.appendChild(li);
    }
  }

  async waitForContentReady() {
    // 1. Počkat na načtení webových fontů
    if (document.fonts && document.fonts.ready) {
      try {
        await document.fonts.ready;
      } catch (e) {
        console.warn("[LuminaApp] document.fonts.ready varování:", e);
      }
    }

    // 2. Počkat na načtení a dekódování obrázků v kapitole
    if (this.dom.readerContent) {
      const mediaList = Array.from(this.dom.readerContent.querySelectorAll("img, image"));
      if (mediaList.length > 0) {
        const imagePromises = mediaList.map(el => {
          if (el.tagName.toLowerCase() === "img") {
            el.loading = "eager";
            el.decoding = "async";
            if (el.complete && el.naturalHeight !== 0) {
              return typeof el.decode === "function" ? el.decode().catch(() => {}) : Promise.resolve();
            }
            return new Promise(resolve => {
              const onFinish = () => {
                el.removeEventListener("load", onFinish);
                el.removeEventListener("error", onFinish);
                if (typeof el.decode === "function") {
                  el.decode().catch(() => {}).then(resolve);
                } else {
                  resolve();
                }
              };
              el.addEventListener("load", onFinish, { once: true });
              el.addEventListener("error", onFinish, { once: true });
            });
          }
          return Promise.resolve();
        });

        // Bezpečnostní timeout 1000ms pro případ offline/chybějících obrázků
        await Promise.race([
          Promise.all(imagePromises),
          new Promise(resolve => setTimeout(resolve, 1000))
        ]);
      }
    }

    // 3. Dvojitý requestAnimationFrame pro dokončení vykreslovacího a fragmentačního průchodu WebKitu
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  }

  isProgressSaveBlocked() {
    if (!this.currentBook || (!this.currentParser && !this.isPdfMode)) return true;
    if (this._isOpeningBook || this._isRestoringPosition || this._isLoadingChapter || this._isModeTransitioning || this._isScrubbingPreview) {
      return true;
    }
    return false;
  }

  invalidateChapterTextIndexCache(chapterIndex = null) {
    if (!this._chapterTextIndexCache) {
      this._chapterTextIndexCache = new Map();
      return;
    }
    if (chapterIndex === null || chapterIndex === undefined) {
      this._chapterTextIndexCache.clear();
    } else {
      this._chapterTextIndexCache.delete(`${chapterIndex}:0`);
      this._chapterTextIndexCache.delete(`${chapterIndex}:1`);
    }
  }

  getChapterTextIndex(rootElement, chapterIndex, forceRebuild = false) {
    if (!rootElement) return { normalizedText: "", runs: [] };
    if (!this._chapterTextIndexCache) {
      this._chapterTextIndexCache = new Map();
    }
    const key = `${chapterIndex}:${this.settings.fastReading ? 1 : 0}`;
    const cached = !forceRebuild ? this._chapterTextIndexCache.get(key) : null;
    if (cached && cached.root === rootElement) {
      return cached.indexData;
    }
    const indexData = buildChapterTextIndex(rootElement);
    this._chapterTextIndexCache.set(key, { root: rootElement, indexData });
    return indexData;
  }

  computeNormalizedBookProgress(chapterIndex = this.currentChapterIndex, charOffset = 0, chapterLength = 0, fallbackMetrics = null) {
    if (this.isPdfMode && this.pdfLoader) {
      const curr = this.pdfLoader.currentPage || 1;
      const total = Math.max(1, this.pdfLoader.numPages || 1);
      return Math.max(0, Math.min(100, Math.round((curr / total) * 10000) / 100));
    }

    const spineLen = this.currentParser?.spine?.length || 1;
    const isFirstPage = chapterIndex <= 0 && !this.isVerticalReadingMode() && (this.currentPageIndex || 0) === 0 && charOffset <= 0;
    if (isFirstPage) return 0;

    const isLastChapter = chapterIndex >= spineLen - 1;
    const isLastPage = isLastChapter && !this.isVerticalReadingMode() && (this.currentPageIndex >= Math.max(0, (this.totalPagesInChapter || 1) - 1));
    if (isLastPage) return 100;

    let chapterFraction = 0;
    if (chapterLength > 0 && charOffset >= 0) {
      chapterFraction = Math.max(0, Math.min(1, charOffset / chapterLength));
    } else if (!this.isVerticalReadingMode()) {
      const totalP = Math.max(1, this.totalPagesInChapter || 1);
      chapterFraction = totalP > 1 ? Math.max(0, Math.min(1, (this.currentPageIndex || 0) / (totalP - 1))) : 0;
    }

    if (this.bookWordCounts && Array.isArray(this.bookWordCounts.chapterWords) && this.bookWordCounts.totalWords > 0) {
      let wordsBefore = 0;
      for (let i = 0; i < Math.min(chapterIndex, this.bookWordCounts.chapterWords.length); i++) {
        wordsBefore += this.bookWordCounts.chapterWords[i] || 0;
      }
      const chWords = this.bookWordCounts.chapterWords[chapterIndex] || 0;
      const approxWords = wordsBefore + chapterFraction * chWords;
      const pct = (approxWords / this.bookWordCounts.totalWords) * 100;
      return Math.max(0, Math.min(100, Math.round(pct * 100) / 100));
    }

    const metrics = fallbackMetrics || this.getBookMetrics();
    if (metrics && metrics.totalBookPages > 1) {
      const pct = ((metrics.currBookPage - 1) / (metrics.totalBookPages - 1)) * 100;
      return Math.max(0, Math.min(100, Math.round(pct * 100) / 100));
    }
    return 0;
  }

  captureCurrentEpubAnchor() {
    if (this.isPdfMode || !this.currentParser || !this.dom.readerContent) return null;
    if (this.dom.viewReader && this.dom.viewReader.classList.contains("is-hidden")) return null;

    try {
      if (this.isVerticalReadingMode()) {
        const vp = this.dom.pagedViewport;
        if (!vp) return null;
        const vpRect = vp.getBoundingClientRect();
        const sections = this.dom.readerContent.querySelectorAll(".epub-chapter-section");
        let targetSec = null;
        for (const sec of sections) {
          const r = sec.getBoundingClientRect();
          if (r.bottom > vpRect.top + 4) {
            targetSec = sec;
            break;
          }
        }
        if (!targetSec) targetSec = this.getActiveVerticalChapterSection();
        if (!targetSec) return null;

        const chIdx = parseInt(targetSec.dataset.chapterIndex, 10);
        const safeChIdx = Number.isNaN(chIdx) ? (this.currentChapterIndex || 0) : chIdx;
        const indexData = this.getChapterTextIndex(targetSec, safeChIdx);
        const secHeight = Math.max(1, targetSec.offsetHeight);
        const maxSecScroll = Math.max(1, secHeight - vp.clientHeight);
        const scrollIntoSec = Math.max(0, Math.min(maxSecScroll, vp.scrollTop - targetSec.offsetTop));
        const chapterRatio = maxSecScroll > 0 ? scrollIntoSec / maxSecScroll : 0;

        const anchor = captureViewportAnchor({
          rootElement: targetSec,
          contentElement: targetSec,
          viewportElement: vp,
          chapterIndex: safeChIdx,
          isVertical: true,
          chapterRatio,
          bookProgress: 0,
          indexData
        });
        if (anchor) {
          anchor.bookProgress = this.computeNormalizedBookProgress(safeChIdx, anchor.charOffset, anchor.chapterLength);
        }
        return anchor;
      }

      const { stageWidth, exactStep } = this.getExactColumnStep();
      if (stageWidth <= 0 || exactStep <= 0) return null;
      const chIdx = this.currentChapterIndex || 0;
      const pageIndex = Math.max(0, Math.min(Math.max(0, (this.totalPagesInChapter || 1) - 1), this.currentPageIndex || 0));
      const totalPages = Math.max(1, this.totalPagesInChapter || 1);
      const chapterRatio = totalPages > 1 ? pageIndex / (totalPages - 1) : 0;
      const indexData = this.getChapterTextIndex(this.dom.readerContent, chIdx);

      const anchor = captureViewportAnchor({
        rootElement: this.dom.readerContent,
        contentElement: this.dom.readerContent,
        stageElement: this.dom.pagedStage,
        chapterIndex: chIdx,
        pageIndex,
        exactStep,
        stageWidth,
        isVertical: false,
        chapterRatio,
        bookProgress: 0,
        indexData
      });
      if (anchor) {
        anchor.bookProgress = this.computeNormalizedBookProgress(chIdx, anchor.charOffset, anchor.chapterLength);
      }
      return anchor;
    } catch (err) {
      console.warn("[LuminaApp] Chyba při zachycení EPUB obsahové kotvy:", err);
      return null;
    }
  }

  resolveEpubAnchorToPage(anchor) {
    if (!anchor || this.isPdfMode || this.isVerticalReadingMode() || !this.dom.readerContent || !this.dom.pagedStage) {
      return null;
    }
    const { stageWidth, exactStep } = this.getExactColumnStep();
    if (stageWidth <= 0 || exactStep <= 0) return null;

    const chIdx = this.currentChapterIndex || 0;
    const indexData = this.getChapterTextIndex(this.dom.readerContent, chIdx);
    const mapped = mapAnchorToPageIndex({
      rootElement: this.dom.readerContent,
      contentElement: this.dom.readerContent,
      stageElement: this.dom.pagedStage,
      anchor,
      exactStep,
      stageWidth,
      totalPages: Math.max(1, this.totalPagesInChapter || 1),
      indexData
    });

    if (!mapped) return null;
    let targetPage = mapped.pageIndex;
    while (targetPage > 0 && !this.hasVisibleContentOnPage(targetPage)) {
      targetPage--;
    }
    return targetPage;
  }

  restoreEpubAnchorToViewport(anchor) {
    if (!anchor || this.isPdfMode || !this.dom.readerContent) return false;
    if (this.isVerticalReadingMode()) {
      const vp = this.dom.pagedViewport;
      if (!vp) return false;
      const targetCh = typeof anchor.chapterIndex === "number" ? anchor.chapterIndex : (this.currentChapterIndex || 0);
      const sec = this.dom.readerContent.querySelector(`.epub-chapter-section[data-chapter-index="${targetCh}"]`)
        || this.getActiveVerticalChapterSection()
        || this.dom.readerContent;
      const indexData = this.getChapterTextIndex(sec, targetCh);
      const res = mapAnchorToVerticalOffset({
        rootElement: sec,
        viewportElement: vp,
        anchor,
        indexData
      });
      if (res && Number.isFinite(res.scrollDelta)) {
        const maxScroll = Math.max(0, vp.scrollHeight - vp.clientHeight);
        vp.scrollTop = Math.max(0, Math.min(maxScroll, vp.scrollTop + res.scrollDelta));
        return true;
      }
      return false;
    }

    const pageIdx = this.resolveEpubAnchorToPage(anchor);
    if (typeof pageIdx === "number") {
      this.goToPage(pageIdx, null, true, { isReflow: true });
      return true;
    }
    return false;
  }

  saveProgress(immediate = false, options = {}) {
    if (this.isProgressSaveBlocked()) return;

    const now = Date.now();
    const totalPages = this.isPdfMode
      ? (this.pdfLoader ? this.pdfLoader.numPages : 1)
      : Math.max(1, this.totalPagesInChapter || 1);
    const pageIndex = this.isPdfMode
      ? (this.pdfLoader ? Math.max(0, Math.min(totalPages - 1, this.pdfLoader.currentPage - 1)) : 0)
      : Math.max(0, Math.min(totalPages - 1, this.currentPageIndex || 0));
    const pageProgress = (pageIndex + 1) / totalPages;
    const pageRatio = totalPages > 1 ? pageIndex / (totalPages - 1) : 0;

    let computedProgress = 0;
    let currBookPageNum = 1;
    let totalBookPagesNum = 1;
    let readingAnchor = null;

    if (this.isPdfMode && this.pdfLoader) {
      currBookPageNum = this.pdfLoader.currentPage || (pageIndex + 1);
      totalBookPagesNum = this.pdfLoader.numPages || totalPages;
      computedProgress = totalBookPagesNum > 0 ? Math.round((currBookPageNum / totalBookPagesNum) * 100) : 0;
    } else {
      const metrics = this.getBookMetrics();
      currBookPageNum = metrics?.currBookPage || (pageIndex + 1);
      totalBookPagesNum = metrics?.totalBookPages || totalPages;

      readingAnchor = options.preserveAnchor
        ? (this._currentEpubAnchor || this.captureCurrentEpubAnchor())
        : (this.captureCurrentEpubAnchor() || this._currentEpubAnchor);

      if (readingAnchor) {
        readingAnchor = {
          ...readingAnchor,
          chapterRatio: Math.round((readingAnchor.chapterRatio ?? pageRatio) * 10000) / 10000,
          updatedAt: now
        };
        if (typeof readingAnchor.bookProgress !== "number" || isNaN(readingAnchor.bookProgress)) {
          readingAnchor.bookProgress = this.computeNormalizedBookProgress(
            readingAnchor.chapterIndex,
            readingAnchor.charOffset,
            readingAnchor.chapterLength,
            metrics
          );
        }
        this._currentEpubAnchor = readingAnchor;
        computedProgress = Math.round(readingAnchor.bookProgress);
      } else {
        computedProgress = Math.round(this.computeNormalizedBookProgress(this.currentChapterIndex || 0, 0, 0, metrics));
      }
    }
    computedProgress = Math.max(0, Math.min(100, Math.round(computedProgress)));

    const hwm = (typeof tracker !== "undefined" && tracker.highWaterMark) ? { ...tracker.highWaterMark } : null;

    const effectiveScrollPercent = this.isPdfMode
      ? pageProgress
      : (readingAnchor && typeof readingAnchor.bookProgress === "number"
        ? Math.max(0, Math.min(1, readingAnchor.bookProgress / 100))
        : Math.max(0, Math.min(1, computedProgress / 100)));

    const progressData = {
      currentChapterIndex: this.currentChapterIndex || 0,
      currentPageIndex: pageIndex,
      pageRatio: readingAnchor?.chapterRatio ?? pageRatio,
      scrollPercent: effectiveScrollPercent,
      progress: computedProgress,
      progressPercent: computedProgress,
      currentPage: currBookPageNum,
      numPages: totalBookPagesNum,
      progressUpdatedAt: now,
      lastReadAt: now,
      highWaterMark: hwm
    };
    if (!this.isPdfMode && readingAnchor) {
      progressData.readingAnchor = readingAnchor;
    }

    // Synchronizace parametrů v paměti aplikace
    this.currentBook.currentChapterIndex = progressData.currentChapterIndex;
    this.currentBook.currentPageIndex = pageIndex;
    this.currentBook.pageRatio = progressData.pageRatio;
    this.currentBook.scrollPercent = progressData.scrollPercent;
    this.currentBook.progress = computedProgress;
    this.currentBook.progressPercent = computedProgress;
    this.currentBook.currentPage = currBookPageNum;
    this.currentBook.numPages = totalBookPagesNum;
    this.currentBook.progressUpdatedAt = now;
    this.currentBook.lastReadAt = now;
    this.currentBook.highWaterMark = hwm;
    if (!this.isPdfMode && readingAnchor) {
      this.currentBook.readingAnchor = readingAnchor;
    }

    if (this.isVerticalReadingMode() && this.dom.pagedViewport) {
      if (this.isPdfMode) {
        const vp = this.dom.pagedViewport;
        const maxScroll = Math.max(1, vp.scrollHeight - vp.clientHeight);
        const vRatio = Math.max(0, Math.min(1, vp.scrollTop / maxScroll));
        progressData.pageRatio = vRatio;
        progressData.scrollPercent = vRatio;
        this.currentBook.pageRatio = vRatio;
        this.currentBook.scrollPercent = vRatio;

        if (this.pdfLoader && this.pdfLoader.currentPage && this.pdfLoader.numPages) {
          const vProg = Math.max(0, Math.min(100, Math.round((this.pdfLoader.currentPage / this.pdfLoader.numPages) * 100)));
          progressData.progress = vProg;
          progressData.progressPercent = vProg;
          progressData.currentPage = this.pdfLoader.currentPage;
          progressData.numPages = this.pdfLoader.numPages;
          this.currentBook.progress = vProg;
          this.currentBook.progressPercent = vProg;
          this.currentBook.currentPage = this.pdfLoader.currentPage;
          this.currentBook.numPages = this.pdfLoader.numPages;
        } else {
          const vProg = Math.max(0, Math.min(100, Math.round(vRatio * 100)));
          progressData.progress = vProg;
          progressData.progressPercent = vProg;
          this.currentBook.progress = vProg;
          this.currentBook.progressPercent = vProg;
        }
      } else {
        const activeSection = this.getActiveVerticalChapterSection();
        if (activeSection) {
          const vp = this.dom.pagedViewport;
          const secHeight = Math.max(1, activeSection.offsetHeight);
          const maxSecScroll = Math.max(1, secHeight - vp.clientHeight);
          const scrollIntoSec = Math.max(0, Math.min(maxSecScroll, vp.scrollTop - activeSection.offsetTop));
          const chapterRatio = maxSecScroll > 0 ? scrollIntoSec / maxSecScroll : 0;

          const chIdx = readingAnchor ? readingAnchor.chapterIndex : parseInt(activeSection.dataset.chapterIndex, 10);
          progressData.currentChapterIndex = chIdx;
          progressData.pageRatio = readingAnchor?.chapterRatio ?? chapterRatio;
          this.currentBook.currentChapterIndex = chIdx;
          this.currentBook.pageRatio = progressData.pageRatio;

          const metrics = this.getBookMetrics();
          const vProg = readingAnchor && typeof readingAnchor.bookProgress === "number"
            ? Math.max(0, Math.min(100, Math.round(readingAnchor.bookProgress)))
            : ((metrics && metrics.totalBookPages > 0) ? Math.min(100, Math.round((metrics.currBookPage / metrics.totalBookPages) * 100)) : 0);
          progressData.progress = vProg;
          progressData.progressPercent = vProg;
          progressData.scrollPercent = Math.max(0, Math.min(1, vProg / 100));
          progressData.currentPage = metrics.currBookPage;
          progressData.numPages = metrics.totalBookPages;
          this.currentBook.progress = vProg;
          this.currentBook.progressPercent = vProg;
          this.currentBook.scrollPercent = progressData.scrollPercent;
          this.currentBook.currentPage = metrics.currBookPage;
          this.currentBook.numPages = metrics.totalBookPages;
        }
      }
    }

    // 1. Okamžitý synchronní zápis do localStorage (nulová ztráta pozice i při okamžitém zavření karty/PWA)
    if (this._saveLocalProgressTimer) {
      clearTimeout(this._saveLocalProgressTimer);
      this._saveLocalProgressTimer = null;
    }
    try {
      localStorage.setItem(`lumina_progress_${this.currentBook.id}`, JSON.stringify(progressData));
      localStorage.setItem("lumina_last_book_id", this.currentBook.id);
      localStorage.setItem("lumina_active_view", "reader");
    } catch (e) {
      console.warn("[LuminaApp] Chyba při zápisu postupu do localStorage:", e);
    }

    // Příznak pro bezpečný refresh knihovny při návratu ze čtečky
    this._libraryNeedsRefresh = true;

    // 2. Okamžitý trvalý zápis do IndexedDB (bez dlouhého odkládání)
    if (this.saveProgressTimer) {
      clearTimeout(this.saveProgressTimer);
      this.saveProgressTimer = null;
    }
    const doSaveIDB = () => {
      if (!this.currentBook) return;
      storage.updateBookProgress(this.currentBook.id, progressData).catch(err => {
        console.warn("[LuminaApp] Chyba při ukládání postupu do IndexedDB:", err);
      });
    };
    if (options.debouncedIdb && !immediate) {
      this.saveProgressTimer = setTimeout(doSaveIDB, 180);
    } else {
      doSaveIDB();
    }

    // 3. Synchronizace se Supabase (okamžitá s koalescencí při listování/skoku; keepalive při odchodu/skrytí)
    if (this._supabaseSyncTimer) {
      clearTimeout(this._supabaseSyncTimer);
      this._supabaseSyncTimer = null;
    }
    const useImmediateCloud = immediate || !options.debouncedCloud;
    supabaseSync.syncProgress(this.currentBook.id, progressData, {
      immediate: useImmediateCloud,
      keepalive: !!options.keepalive
    });
  }

  // --- KONTINUÁLNÍ ČTENÍ A SPRÁVA KAPITOL PRO EPUB (MODE-VERTICAL) ---

  async getOrLoadChapter(index) {
    if (!this.currentParser) throw new Error("Parser není k dispozici");
    if (!this._chapterDataCache) {
      this._chapterDataCache = new Map();
    }
    if (this._chapterDataCache.has(index)) {
      return this._chapterDataCache.get(index);
    }
    const chapterData = await this.currentParser.loadChapter(index);
    this._chapterDataCache.set(index, chapterData);
    return chapterData;
  }

  getChapterTitle(index) {
    if (this._chapterDataCache?.has(index)) {
      const data = this._chapterDataCache.get(index);
      if (data?.title) return data.title;
    }
    if (this.currentParser?.spine && this.currentParser.spine[index]) {
      const spineEntry = this.currentParser.spine[index];
      if (spineEntry.title) return spineEntry.title;
      if (this.currentParser.toc) {
        const cleanSpine = (spineEntry.fullPath || "").split("#")[0].split("?")[0];
        const found = this.currentParser.toc.find(t => {
          if (!t?.fullHref) return false;
          const cleanToc = t.fullHref.split("#")[0].split("?")[0];
          return cleanToc === cleanSpine;
        });
        if (found?.title) return found.title;
      }
    }
    return `Kapitola ${index + 1}`;
  }

  createChapterSectionElement(chapterIndex, rawHtml) {
    const section = document.createElement("section");
    section.className = "epub-chapter-section";
    section.dataset.chapterIndex = String(chapterIndex);

    const htmlToRender = this.settings.fastReading
      ? this.toBionicReadingHtml(rawHtml || "", chapterIndex)
      : (rawHtml || "");
    section.innerHTML = htmlToRender;

    const imgs = section.querySelectorAll("img");
    imgs.forEach(img => {
      img.loading = "eager";
      img.decoding = "async";
    });

    return section;
  }

  attachImageLoadHandlers(sectionEl, isPrepended = false) {
    if (!sectionEl) return;
    const vp = this.dom.pagedViewport;
    const imgs = sectionEl.querySelectorAll("img");
    imgs.forEach(img => {
      if (!img.complete) {
        let prevImgHeight = img.offsetHeight;
        img.addEventListener("load", () => {
          if (isPrepended && vp && vp.scrollTop > 0) {
            const hDiff = img.offsetHeight - prevImgHeight;
            if (hDiff !== 0) {
              vp.scrollTop += hDiff;
              if (this.ruler && this.ruler.enabled && Number.isFinite(this.ruler.currentY)) {
                this.ruler.currentY += hDiff;
              }
            }
          }
          if (this.ruler && this.ruler.enabled) {
            if (typeof this.ruler.refreshLinesDebounced === "function") {
              this.ruler.refreshLinesDebounced(100);
            } else {
              this.ruler.refreshLines();
            }
          }
        }, { once: true });
      }
    });
  }

  getActiveVerticalChapterSection() {
    if (!this.dom.readerContent || !this.dom.pagedViewport) return null;
    const sections = this.dom.readerContent.querySelectorAll(".epub-chapter-section");
    if (sections.length === 0) return null;
    if (sections.length === 1) return sections[0];

    const vpRect = this.dom.pagedViewport.getBoundingClientRect();
    const vpCenterY = vpRect.top + vpRect.height / 2;

    let activeSection = null;
    let minDistance = Infinity;

    for (const sec of sections) {
      const rect = sec.getBoundingClientRect();
      if (rect.top <= vpCenterY && rect.bottom >= vpCenterY) {
        return sec;
      }
      const dist = Math.abs((rect.top + rect.bottom) / 2 - vpCenterY);
      if (dist < minDistance) {
        minDistance = dist;
        activeSection = sec;
      }
    }

    return activeSection || sections[0];
  }

  getLastLoadedChapterSection() {
    if (!this.dom.readerContent) return null;
    const sections = this.dom.readerContent.querySelectorAll(".epub-chapter-section");
    if (sections.length === 0) return null;
    let maxIdx = -1;
    let lastSection = null;
    sections.forEach(sec => {
      const idx = parseInt(sec.dataset.chapterIndex, 10);
      if (idx > maxIdx) {
        maxIdx = idx;
        lastSection = sec;
      }
    });
    return lastSection;
  }

  getFirstLoadedChapterSection() {
    if (!this.dom.readerContent) return null;
    const sections = this.dom.readerContent.querySelectorAll(".epub-chapter-section");
    if (sections.length === 0) return null;
    let minIdx = Infinity;
    let firstSection = null;
    sections.forEach(sec => {
      const idx = parseInt(sec.dataset.chapterIndex, 10);
      if (idx < minIdx) {
        minIdx = idx;
        firstSection = sec;
      }
    });
    return firstSection;
  }

  checkVerticalInfiniteScroll() {
    if (!this.isVerticalReadingMode() || this.isPdfMode || !this.currentParser || this._isModeTransitioning) return;
    const vp = this.dom.pagedViewport;
    if (!vp) return;

    const sections = this.dom.readerContent?.querySelectorAll(".epub-chapter-section");
    if (!sections || sections.length === 0) return;

    // 1. Spodní práh pro dynamické postupné připojování (Forward Appending - 600px)
    if (!this._isLoadingNextChapter) {
      const lastSection = this.getLastLoadedChapterSection();
      if (lastSection) {
        const maxIdx = parseInt(lastSection.dataset.chapterIndex, 10);
        if (maxIdx < this.currentParser.spine.length - 1) {
          const lastRect = lastSection.getBoundingClientRect();
          const vpRect = vp.getBoundingClientRect();
          const distToBottom = lastRect.bottom - vpRect.bottom;
          if (distToBottom <= 600) {
            this.appendNextChapter(maxIdx + 1);
          }
        }
      }
    }

    // 2. Horní práh pro dynamické zpětné předřazování (Backward Prepending - 600px)
    if (!this._isLoadingPrevChapter) {
      const firstSection = this.getFirstLoadedChapterSection();
      if (firstSection) {
        const minIdx = parseInt(firstSection.dataset.chapterIndex, 10);
        if (minIdx > 0) {
          const firstRect = firstSection.getBoundingClientRect();
          const vpRect = vp.getBoundingClientRect();
          const distToTop = vpRect.top - firstRect.top;
          if (vp.scrollTop <= 600 || distToTop <= 600) {
            this.prependPrevChapter(minIdx - 1);
          }
        }
      }
    }
  }

  async appendNextChapter(nextIdx) {
    if (this._isLoadingNextChapter || !this.isVerticalReadingMode() || this.isPdfMode || !this.currentParser || this._isModeTransitioning) return;
    if (nextIdx >= this.currentParser.spine.length) return;

    this._isLoadingNextChapter = true;
    try {
      while (nextIdx < this.currentParser.spine.length) {
        const candidate = await this.getOrLoadChapter(nextIdx);
        if (candidate && !candidate.isBlank) break;
        nextIdx++;
      }
      if (nextIdx >= this.currentParser.spine.length) return;

      const chapterData = await this.getOrLoadChapter(nextIdx);
      if (!this.isVerticalReadingMode() || !this.currentParser || this._isModeTransitioning) return;

      if (!this.dom.readerContent.querySelector(`.epub-chapter-section[data-chapter-index="${nextIdx}"]`)) {
        const sectionEl = this.createChapterSectionElement(nextIdx, chapterData.html);
        this.dom.readerContent.appendChild(sectionEl);

        this.attachImageLoadHandlers(sectionEl, false);

        if (this.ruler && this.ruler.enabled) {
          if (typeof this.ruler.refreshLinesDebounced === "function") {
            this.ruler.refreshLinesDebounced(150);
          } else {
            this.ruler.refreshLines();
          }
        }

        requestAnimationFrame(() => {
          this.checkVerticalInfiniteScroll();
        });
      }
    } catch (err) {
      console.error(`Chyba při načítání následující kapitoly ${nextIdx}:`, err);
    } finally {
      this._isLoadingNextChapter = false;
    }
  }

  async prependPrevChapter(prevIdx) {
    if (this._isLoadingPrevChapter || !this.isVerticalReadingMode() || this.isPdfMode || !this.currentParser || this._isModeTransitioning) return;
    if (prevIdx < 0) return;

    this._isLoadingPrevChapter = true;
    const vp = this.dom.pagedViewport;
    try {
      while (prevIdx >= 0) {
        const candidate = await this.getOrLoadChapter(prevIdx);
        if (candidate && !candidate.isBlank) break;
        prevIdx--;
      }
      if (prevIdx < 0) return;

      const chapterData = await this.getOrLoadChapter(prevIdx);
      if (!this.isVerticalReadingMode() || !this.currentParser || this._isModeTransitioning) return;

      if (!this.dom.readerContent.querySelector(`.epub-chapter-section[data-chapter-index="${prevIdx}"]`)) {
        const sectionEl = this.createChapterSectionElement(prevIdx, chapterData.html);

        const prevScrollHeight = vp.scrollHeight;
        const prevScrollTop = vp.scrollTop;

        this.dom.readerContent.prepend(sectionEl);

        const addedHeight = vp.scrollHeight - prevScrollHeight;
        vp.scrollTop = prevScrollTop + addedHeight;

        if (this.ruler && this.ruler.enabled && Number.isFinite(this.ruler.currentY)) {
          this.ruler.currentY += addedHeight;
        }

        this.attachImageLoadHandlers(sectionEl, true);

        if (this.ruler && this.ruler.enabled) {
          if (typeof this.ruler.refreshLinesDebounced === "function") {
            this.ruler.refreshLinesDebounced(150);
          } else {
            this.ruler.refreshLines();
          }
        }
      }
    } catch (err) {
      console.error(`Chyba při přednačítání předchozí kapitoly ${prevIdx}:`, err);
    } finally {
      this._isLoadingPrevChapter = false;
    }
  }

  async loadVerticalCurrentChapter(targetPage = 0) {
    this._isLoadingChapter = true;
    const stage = this.dom.pagedStage;
    if (stage) {
      stage.classList.add("is-chapter-loading");
      stage.style.transition = "none";
      stage.style.opacity = "0";
    }
    if (this.dom.readerContent) {
      this.dom.readerContent.classList.add("is-chapter-loading");
      this.dom.readerContent.style.transition = "none";
      this.dom.readerContent.style.opacity = "0";
      this.dom.readerContent.style.transform = "none";
    }
    if (this.ruler && this.ruler.enabled && !this._isOpeningBook) {
      this.ruler.prepareForPageTransition(targetPage === "last" ? -1 : 1);
    }

    this.isNavigating = true;
    this.isNavigatingPage = true;
    this.isLineLocked = true;

    let restoredOk = false;
    try {
      const chapterData = await this.getOrLoadChapter(this.currentChapterIndex);
      this.currentRawChapterHtml = chapterData.html;
      this.currentChapterWords = chapterData.wordCount || 0;
      this._maxVScrollByChapter = new Map();
      this.invalidateChapterTextIndexCache();

      const title = chapterData.title || this.getChapterTitle(this.currentChapterIndex);
      if (this.dom.chapterTitleEl) this.dom.chapterTitleEl.textContent = title;
      if (this.dom.pagedChapterName) this.dom.pagedChapterName.textContent = title;
      if (this.dom.footerTitleText) this.dom.footerTitleText.textContent = title;
      if (this.dom.bookTitleEl && this.currentBook?.title) this.dom.bookTitleEl.textContent = this.currentBook.title;

      // Vyprázdníme #reader-content a vložíme pouze sekci cílové kapitoly
      this.dom.readerContent.classList.toggle("bionic-active", !!this.settings.fastReading);
      this.dom.readerContent.innerHTML = "";
      const sectionEl = this.createChapterSectionElement(this.currentChapterIndex, chapterData.html);
      this.dom.readerContent.appendChild(sectionEl);

      this.attachImageLoadHandlers(sectionEl, false);

      tracker.startSession(
        this.currentBook.id,
        this.currentBook.title,
        this.currentChapterIndex,
        chapterData.wordCount,
        0
      );

      this.highlightActiveTocItem();

      await this.waitForContentReady();

      const vp = this.dom.pagedViewport;
      if (vp) {
        let anchored = false;
        if (typeof targetPage === "object" && targetPage !== null && targetPage.anchor) {
          anchored = this.restoreEpubAnchorToViewport(targetPage.anchor);
        }
        if (!anchored) {
          if (targetPage === "last") {
            vp.scrollTop = Math.max(0, vp.scrollHeight - vp.clientHeight);
          } else if (typeof targetPage === "object" && targetPage !== null && targetPage.ratio !== undefined) {
            vp.scrollTop = Math.round(targetPage.ratio * Math.max(0, vp.scrollHeight - vp.clientHeight));
          } else if (typeof targetPage === "number" && targetPage > 0) {
            vp.scrollTop = Math.round(targetPage * vp.clientHeight);
          } else {
            vp.scrollTop = 0;
          }
        }
      }

      this.updatePageUI();
      this._currentEpubAnchor = (typeof targetPage === "object" && targetPage?.anchor)
        ? targetPage.anchor
        : this.captureCurrentEpubAnchor();
      restoredOk = true;

      if (this.ruler && this.ruler.enabled) {
        this.ruler.forceReleaseNavigationLocks();
        this.ruler.refreshLines();
        if (this.ruler.wordTracking) this.ruler.refreshWords();
        if (this.ruler.followMode === "keyboard" && this.ruler.stationaryScreenY === null) {
          this.ruler.initDefaultStationaryAnchor();
        } else {
          this.ruler.applyPosition();
        }
      }
    } catch (e) {
      console.error("Chyba při načítání kapitoly ve vertikálním režimu:", e);
      this.showToast(`Chyba při načítání kapitoly: ${e.message}`, "error");
    } finally {
      this._isLoadingChapter = false;
      if (stage) {
        stage.classList.remove("is-chapter-loading");
        stage.style.opacity = "1";
      }
      if (this.dom.readerContent) {
        this.dom.readerContent.classList.remove("is-chapter-loading");
        this.dom.readerContent.style.opacity = "1";
      }
      this.isNavigating = false;
      this.isNavigatingPage = false;
      this.isLineLocked = false;
      if (this.ruler) {
        this.ruler.forceReleaseNavigationLocks();
      }
    }

    if (restoredOk && !this._isOpeningBook && !this._isRestoringPosition && !this._isModeTransitioning) {
      this.saveProgress(true);
    }
  }

  async loadCurrentChapter(targetPage = 0) {
    if (!this.currentParser) return;
    tracker.cancelCurrentPageDwell();

    // Pojistka: pokud je čtečka skrytá, zobrazíme ji před měřením
    if (this.dom.viewReader && this.dom.viewReader.classList.contains("is-hidden")) {
      this.showReaderView();
    }

    if (this.isVerticalReadingMode()) {
      return await this.loadVerticalCurrentChapter(targetPage);
    }

    this._isLoadingChapter = true;

    // Phase 1 (Lock & Shield): Vizuální stínění během přechodu kapitoly
    const stage = this.dom.pagedStage;
    if (stage) {
      stage.classList.add("is-chapter-loading");
      stage.style.transition = "none";
      stage.style.opacity = "0";
    }
    if (this.dom.readerContent) {
      this.dom.readerContent.classList.add("is-chapter-loading");
      this.dom.readerContent.style.transition = "none";
      this.dom.readerContent.style.opacity = "0";
    }

    if (this.ruler && this.ruler.enabled && !this._isOpeningBook) {
      this.ruler.prepareForPageTransition(targetPage === "last" ? -1 : 1);
    }

    // 1. Okamžitý reset indexu a transformace před načtením a vložením nového DOMu
    if (targetPage !== "last") {
      this.currentPageIndex = (typeof targetPage === "number") ? targetPage : (targetPage?.pageIndex ?? 0);
      if (this.dom.readerContent) {
        this.dom.readerContent.style.transform = "translate3d(0px, 0, 0)";
      }
    } else {
      this.currentPageIndex = 0;
    }

    this.isNavigating = true;
    this.isNavigatingPage = true;
    this.isLineLocked = true;
    if (this.ruler) {
      this.ruler.isNavigating = true;
      this.ruler.isNavigatingPage = true;
      this.ruler.isLineLocked = true;
      if (targetPage !== "last") {
        this.ruler.activeLineIndex = 0;
        this.ruler.activeWordIndex = 0;
      }
    }

    clearTimeout(this._navSafetyTimer);
    this._navSafetyTimer = setTimeout(() => {
      if (this.isNavigating || this.isLineLocked || this.ruler?.isLineLocked) {
        console.warn('Navigation lock timed out. Forcing release.');
        this.isNavigating = false;
        this.isNavigatingPage = false;
        this.isLineLocked = false;
        if (this.ruler) {
          this.ruler.forceReleaseNavigationLocks();
        }
      }
    }, 1000);

    const chapterTimeout = setTimeout(() => {
      this.isNavigating = false;
      this.isNavigatingPage = false;
      this.isLineLocked = false;
      if (this.ruler) {
        this.ruler.forceReleaseNavigationLocks();
      }
    }, 1000);

    let loadedOk = false;
    try {
      const chapter = await this.currentParser.loadChapter(this.currentChapterIndex);
      this.currentRawChapterHtml = chapter.html;
      this.currentChapterWords = chapter.wordCount || 0;
      if (this.dom.chapterTitleEl) this.dom.chapterTitleEl.textContent = chapter.title;
      if (this.dom.pagedChapterName) this.dom.pagedChapterName.textContent = chapter.title;
      this.renderChapterHtml();

      // Dynamické sledování obrázků: pokud se nějaký obrázek donačte později, přepočítat layout a obnovit kotvu
      if (this.dom.readerContent) {
        const imgs = this.dom.readerContent.querySelectorAll("img");
        imgs.forEach(img => {
          if (!img.complete) {
            img.addEventListener("load", () => {
              const anchor = this._pendingReflowAnchor || this._currentEpubAnchor;
              this.recalcPages();
              let targetIdx = this.currentPageIndex;
              if (anchor && !this.isVerticalReadingMode()) {
                const resolved = this.resolveEpubAnchorToPage(anchor);
                if (typeof resolved === "number") targetIdx = resolved;
              }
              this.goToPage(targetIdx, null, true, { isReflow: true });
            }, { once: true });
          }
        });
      }

      // Nastavíme tracker pro novou kapitolu
      tracker.startSession(
        this.currentBook.id,
        this.currentBook.title,
        this.currentChapterIndex,
        chapter.wordCount,
        0
      );

      // Zvýraznění aktivní kapitoly v obsahu
      this.highlightActiveTocItem();

      // Počkáme na stabilizaci fontů a obrázků před výpočtem rozložení stran
      await this.waitForContentReady();

      this.recalcPages();

      let finalPageIndex = 0;
      let navDirection = 1;

      if (targetPage === "last") {
        finalPageIndex = Math.max(0, this.totalPagesInChapter - 1);
        while (finalPageIndex > 0 && !this.hasVisibleContentOnPage(finalPageIndex)) {
          finalPageIndex--;
        }
        navDirection = -1;
      } else if (typeof targetPage === "object" && targetPage !== null) {
        let resolvedFromAnchor = null;
        if (targetPage.anchor) {
          resolvedFromAnchor = this.resolveEpubAnchorToPage(targetPage.anchor);
        }
        if (typeof resolvedFromAnchor === "number") {
          finalPageIndex = resolvedFromAnchor;
        } else if (typeof targetPage.pageIndex === "number" && targetPage.pageIndex >= 0) {
          finalPageIndex = Math.max(0, Math.min(this.totalPagesInChapter - 1, targetPage.pageIndex));
        } else if (targetPage.ratio !== undefined) {
          finalPageIndex = Math.max(0, Math.min(this.totalPagesInChapter - 1, Math.round(targetPage.ratio * (this.totalPagesInChapter - 1))));
        } else if (typeof targetPage.fallbackPage === "number") {
          finalPageIndex = Math.max(0, Math.min(this.totalPagesInChapter - 1, targetPage.fallbackPage));
        }
        navDirection = finalPageIndex > 0 ? 1 : 0;
      } else if (typeof targetPage === "number") {
        finalPageIndex = Math.max(0, Math.min(this.totalPagesInChapter - 1, targetPage));
        navDirection = finalPageIndex > 0 ? 1 : 0;
      }

      // 1. Nejprve usadíme stránku i pravítko na cílovou pozici před odhalením obsahu
      this.goToPage(finalPageIndex, navDirection, true, { isInitialLoad: true, skipRulerUpdate: true });

      this._currentEpubAnchor = (typeof targetPage === "object" && targetPage?.anchor)
        ? targetPage.anchor
        : this.captureCurrentEpubAnchor();
      loadedOk = true;

      // 2. Synchronní refreshnutí a zamaskování pravítka pro cílovou stránku před zobrazením textu
      if (this.ruler && this.ruler.enabled) {
        this.ruler.resetPositionForPage(navDirection, true);
      }

      // 3. Reveal: Nyní bezpečně odebereme třídu is-chapter-loading a nastavíme opacity = "1"
      if (stage) {
        stage.classList.remove("is-chapter-loading");
        void stage.offsetWidth;
        stage.style.opacity = "1";
      }
      if (this.dom.readerContent) {
        this.dom.readerContent.classList.remove("is-chapter-loading");
        void this.dom.readerContent.offsetWidth;
        this.dom.readerContent.style.opacity = "1";
      }
      requestAnimationFrame(() => {
        if (stage) {
          stage.style.transition = "";
        }
        if (this.dom.readerContent) {
          this.dom.readerContent.style.transition = "";
        }
      });
    } catch (e) {
      if (stage) {
        stage.classList.remove("is-chapter-loading");
        stage.style.transition = "";
        stage.style.opacity = "1";
      }
      if (this.dom.readerContent) {
        this.dom.readerContent.classList.remove("is-chapter-loading");
        this.dom.readerContent.style.transition = "";
        this.dom.readerContent.style.opacity = "1";
      }
      this.isNavigating = false;
      this.isNavigatingPage = false;
      this.isLineLocked = false;
      if (this.ruler) {
        this.ruler.forceReleaseNavigationLocks();
      }
      console.error("Chyba při načítání kapitoly:", e);
      this.showToast(`Chyba při načítání kapitoly: ${e.message}`, "error");

      // Záchranné zobrazení, aby obrazovka nezůstala černá
      this.dom.readerContent.innerHTML = `
        <div style="padding: 3rem 1.5rem; text-align: center; color: var(--text-main); max-width: 600px; margin: 0 auto;">
          <h3 style="margin-bottom: 1rem; color: #ef4444; font-size: 1.25rem;">Kapitolu se nepodařilo načíst</h3>
          <p style="color: var(--text-muted); margin-bottom: 1.5rem; font-size: 0.95rem; line-height: 1.5;">${e.message || "Chyba při čtení dat ze souboru knihy."}</p>
          <div style="display: flex; gap: 1rem; justify-content: center; flex-wrap: wrap;">
            <button class="btn btn-secondary" onclick="window.luminaApp?.prevPage()">Předchozí strana</button>
            <button class="btn btn-primary" onclick="window.luminaApp?.nextPage()">Další strana</button>
          </div>
        </div>
      `;
      this.recalcPages();
    } finally {
      this._isLoadingChapter = false;
      clearTimeout(chapterTimeout);
      clearTimeout(this._navSafetyTimer);
      if (stage) {
        stage.classList.remove("is-chapter-loading");
        if (stage.style.opacity === "0") {
          stage.style.transition = "";
          stage.style.opacity = "1";
        }
      }
      if (this.dom.readerContent) {
        this.dom.readerContent.classList.remove("is-chapter-loading");
        if (this.dom.readerContent.style.opacity === "0") {
          this.dom.readerContent.style.transition = "";
          this.dom.readerContent.style.opacity = "1";
        }
      }
      this.isNavigating = false;
      this.isNavigatingPage = false;
      this.isLineLocked = false;
      if (this.ruler) {
        this.ruler.forceReleaseNavigationLocks();
      }
    }

    if (loadedOk && !this._isOpeningBook && !this._isRestoringPosition) {
      this.saveProgress(true);
    }
  }

  beginSliderDrag() {
    this._isSliderDragging = true;
    if (!this.isPdfMode && this.currentBook && !this._isOpeningBook && !this._pendingReflowAnchor) {
      this._pendingReflowAnchor = this.captureCurrentEpubAnchor() || this._currentEpubAnchor;
    }
    if (this.ruler && this.ruler.enabled) {
      this.ruler.prepareForPageTransition(1);
    }
    if (
      this.settings.fastReading &&
      !this.isPdfMode &&
      !this.isVerticalReadingMode() &&
      this.currentRawChapterHtml &&
      this.dom.readerContent
    ) {
      this.dom.readerContent.innerHTML = this.currentRawChapterHtml;
      this.invalidateChapterTextIndexCache(this.currentChapterIndex);
      this._bionicSuspendedForDrag = true;
    }
  }

  finishSliderDrag() {
    if (!this._isSliderDragging) return;
    this._isSliderDragging = false;
    if (this._sliderCommitTimer) {
      clearTimeout(this._sliderCommitTimer);
      this._sliderCommitTimer = null;
    }
    if (this._sliderCssRafId) {
      cancelAnimationFrame(this._sliderCssRafId);
      this._sliderCssRafId = null;
    }
    // Synchronously flush all typography and stage margin CSS custom properties
    // before measuring column step and line positions on the next animation frame
    document.documentElement.style.setProperty("--reader-font-size", `${this.settings.fontSize}px`);
    document.documentElement.style.setProperty("--reader-line-height", this.settings.lineHeight);
    document.documentElement.style.setProperty("--reader-letter-spacing", `${this.settings.letterSpacing}px`);
    document.documentElement.style.setProperty("--reader-word-spacing", `${this.settings.wordSpacing}px`);
    const m = this.settings.marginPercent ?? 8;
    document.documentElement.style.setProperty("--reader-stage-width", `${100 - (m * 2)}vw`);
    document.documentElement.style.setProperty("--col-gap", `${(m * 0.25).toFixed(2)}vw`);

    if (this._bionicSuspendedForDrag) {
      this.renderChapterHtml();
      this._bionicSuspendedForDrag = false;
    }
    this._cachedColumnStep = null;
    storage.saveSettings(this.settings);
    tracker.cancelCurrentPageDwell();

    const anchorToRestore = this._pendingReflowAnchor || this._currentEpubAnchor;
    this._pendingReflowAnchor = null;

    requestAnimationFrame(() => {
      if (this.isPdfMode) {
        if (this.ruler && this.ruler.enabled) {
          this.ruler.forceReleaseNavigationLocks();
          this.ruler.updateStyles();
          this.ruler.refreshLines();
          if (this.ruler.snapToLines && this.ruler.cachedLines.length > 0) {
            const clampedIdx = Math.max(0, Math.min(this.ruler.activeLineIndex >= 0 ? this.ruler.activeLineIndex : 0, this.ruler.cachedLines.length - 1));
            this.ruler.activeLineIndex = clampedIdx;
            const geom = this.ruler.computeLineGeometry(clampedIdx);
            if (geom) {
              this.ruler.height = geom.height;
              this.ruler.targetY = geom.targetY;
              this.ruler.currentY = geom.targetY;
            }
          }
          this.ruler.applyPosition();
        }
        return;
      }
      this.invalidateMeasuredPagination();
      this.recomputeGlobalPagination();
      if (this.isVerticalReadingMode()) {
        if (anchorToRestore) {
          this.restoreEpubAnchorToViewport(anchorToRestore);
          this._currentEpubAnchor = anchorToRestore;
        }
        this.recalcPages();
      } else {
        this.recalcPages();
        let targetPageIdx = this.currentPageIndex;
        if (anchorToRestore) {
          const resolvedPage = this.resolveEpubAnchorToPage(anchorToRestore);
          if (typeof resolvedPage === "number") {
            targetPageIdx = resolvedPage;
          }
          this._currentEpubAnchor = anchorToRestore;
        }
        this.goToPage(targetPageIdx, null, true, { isReflow: true });
      }
      this.renderScrubberTicks();
      if (this.ruler && this.ruler.enabled) {
        this.ruler.forceReleaseNavigationLocks();
        this.ruler.updateStyles();
        this.ruler.refreshLines();
        if (this.ruler.wordTracking) {
          this.ruler.refreshWords();
        }
        if (this.ruler.snapToLines && this.ruler.cachedLines.length > 0) {
          const clampedIdx = Math.max(0, Math.min(this.ruler.activeLineIndex >= 0 ? this.ruler.activeLineIndex : 0, this.ruler.cachedLines.length - 1));
          this.ruler.activeLineIndex = clampedIdx;
          const geom = this.ruler.computeLineGeometry(clampedIdx);
          if (geom) {
            this.ruler.height = geom.height;
            this.ruler.targetY = geom.targetY;
            this.ruler.currentY = geom.targetY;
          }
        }
        this.ruler.applyPosition();
      }
    });
  }

  handleTypographyOrLayoutChange(explicitAnchor = null) {
    if (!this.currentBook || this.isPdfMode || !this.dom.readerContent || this.dom.viewReader?.classList.contains("is-hidden")) return;

    const anchorToRestore = explicitAnchor || this._pendingReflowAnchor || this._currentEpubAnchor || this.captureCurrentEpubAnchor();
    this._cachedColumnStep = null;
    tracker.cancelCurrentPageDwell();

    if (this.isVerticalReadingMode()) {
      if (anchorToRestore) {
        this.restoreEpubAnchorToViewport(anchorToRestore);
        this._currentEpubAnchor = anchorToRestore;
      }
      this.recalcPages();
      this.updatePageUI();
    } else {
      this.invalidateMeasuredPagination();
      this.recomputeGlobalPagination();
      this.recalcPages();
      let targetPageIdx = this.currentPageIndex;
      if (anchorToRestore) {
        const resolvedPage = this.resolveEpubAnchorToPage(anchorToRestore);
        if (typeof resolvedPage === "number") {
          targetPageIdx = resolvedPage;
        }
        this._currentEpubAnchor = anchorToRestore;
      }
      this.goToPage(targetPageIdx, null, true, { isReflow: true });
      this.renderScrubberTicks();
    }

    if (this.ruler && this.ruler.enabled) {
      this.ruler.forceReleaseNavigationLocks?.();
      this.ruler.updateStyles?.();
      this.ruler.refreshLines();
      if (this.ruler.wordTracking) {
        this.ruler.refreshWords?.();
      }
      if (this.ruler.snapToLines && this.ruler.cachedLines.length > 0) {
        const clampedIdx = Math.max(0, Math.min(this.ruler.activeLineIndex >= 0 ? this.ruler.activeLineIndex : 0, this.ruler.cachedLines.length - 1));
        this.ruler.activeLineIndex = clampedIdx;
        const geom = this.ruler.computeLineGeometry(clampedIdx);
        if (geom) {
          this.ruler.height = geom.height;
          this.ruler.targetY = geom.targetY;
          this.ruler.currentY = geom.targetY;
        }
      }
      this.ruler.applyPosition();
    }
  }

  cleanTrailingEmptyNodes(root) {
    if (!root) return;

    const isNodeEmpty = (node) => {
      if (!node) return false;
      if (node.nodeType === Node.COMMENT_NODE) return true;
      if (node.nodeType === Node.TEXT_NODE) {
        return node.textContent.replace(/[\s\u00a0\u200b-\u200d\ufeff]+/g, "").length === 0;
      }
      if (node.nodeType === Node.ELEMENT_NODE) {
        const tag = node.tagName.toLowerCase();
        if (["img", "image", "svg", "canvas", "video", "audio", "table"].includes(tag)) {
          return false;
        }
        if (tag === "br" || tag === "hr") {
          return true;
        }
        const hasMedia = node.querySelector("img, image, svg, canvas, video, audio, table") !== null;
        if (hasMedia) return false;
        const text = node.textContent.replace(/[\s\u00a0\u200b-\u200d\ufeff]+/g, "");
        return text.length === 0;
      }
      return false;
    };

    while (root.lastChild) {
      if (isNodeEmpty(root.lastChild)) {
        root.removeChild(root.lastChild);
        continue;
      }
      if (root.lastChild.nodeType === Node.ELEMENT_NODE) {
        let nested = root.lastChild;
        while (nested.lastChild && isNodeEmpty(nested.lastChild)) {
          nested.removeChild(nested.lastChild);
        }
        if (isNodeEmpty(nested)) {
          root.removeChild(nested);
          continue;
        }
      }
      break;
    }

    // Vynulovat margin-bottom i padding-bottom na koncových potomcích pro zabránění přetečení
    let current = root.lastElementChild;
    while (current) {
      current.style.marginBottom = "0px";
      current.style.paddingBottom = "0px";
      current = current.lastElementChild;
    }
  }

  renderChapterHtml() {
    if (!this.dom.readerContent) return;
    this.invalidateChapterTextIndexCache(this.currentChapterIndex);
    this.dom.readerContent.classList.toggle("bionic-active", !!this.settings.fastReading);
    const htmlToRender = this.settings.fastReading
      ? this.toBionicReadingHtml(this.currentRawChapterHtml || "", this.currentChapterIndex)
      : (this.currentRawChapterHtml || "");
    this.dom.readerContent.innerHTML = htmlToRender;
    this.cleanTrailingEmptyNodes(this.dom.readerContent);
    const imgs = this.dom.readerContent.querySelectorAll("img");
    imgs.forEach(img => {
      img.loading = "eager";
      img.decoding = "async";
    });
  }

  applyFastReadingMode() {
    if (!this.currentBook || !this.dom.readerContent || this.isPdfMode) return;

    this.invalidateChapterTextIndexCache();
    const preToggleAnchor = this._currentEpubAnchor || this.captureCurrentEpubAnchor();
    tracker.cancelCurrentPageDwell();
    this.dom.readerContent.classList.toggle("bionic-active", !!this.settings.fastReading);

    if (this.isVerticalReadingMode()) {
      const vp = this.dom.pagedViewport;
      const prevMaxScroll = vp ? Math.max(1, vp.scrollHeight - vp.clientHeight) : 1;
      const vRatio = vp ? Math.max(0, Math.min(1, vp.scrollTop / prevMaxScroll)) : 0;

      const sections = this.dom.readerContent.querySelectorAll(".epub-chapter-section");
      sections.forEach(sec => {
        const chIdx = parseInt(sec.dataset.chapterIndex, 10);
        const rawHtml = this._chapterDataCache?.get(chIdx)?.html
          || (chIdx === this.currentChapterIndex ? this.currentRawChapterHtml : null);
        if (rawHtml !== null && rawHtml !== undefined) {
          sec.innerHTML = this.settings.fastReading
            ? this.toBionicReadingHtml(rawHtml, chIdx)
            : rawHtml;
        }
      });
      this.invalidateChapterTextIndexCache();

      if (preToggleAnchor && this.restoreEpubAnchorToViewport(preToggleAnchor)) {
        this._currentEpubAnchor = preToggleAnchor;
      } else if (vp) {
        const newMaxScroll = Math.max(0, vp.scrollHeight - vp.clientHeight);
        vp.scrollTop = Math.round(vRatio * newMaxScroll);
      }
      this.recalcPages();
    } else {
      const ratio = this.totalPagesInChapter > 1
        ? this.currentPageIndex / (this.totalPagesInChapter - 1)
        : 0;
      this.renderChapterHtml();
      this.recalcPages();
      let targetPage = this.totalPagesInChapter > 1
        ? Math.max(0, Math.min(this.totalPagesInChapter - 1, Math.round(ratio * (this.totalPagesInChapter - 1))))
        : 0;
      if (preToggleAnchor) {
        const resolvedPage = this.resolveEpubAnchorToPage(preToggleAnchor);
        if (typeof resolvedPage === "number") {
          targetPage = resolvedPage;
        }
        this._currentEpubAnchor = preToggleAnchor;
      }
      this.goToPage(targetPage, null, true, { isReflow: true });
    }

    if (this.ruler && this.ruler.enabled) {
      requestAnimationFrame(() => {
        if (!this.ruler || !this.ruler.enabled) return;
        this.ruler.refreshLines();
        this.ruler.refreshWords();
        this.ruler.applyPosition();
      });
    }
  }

  toBionicReadingHtml(html, chapterIndex = null) {
    if (!html || typeof html !== "string") return html;
    if (!this._bionicChapterCache) {
      this._bionicChapterCache = new Map();
    }
    const cacheKey = (chapterIndex !== null && chapterIndex !== undefined && !Number.isNaN(chapterIndex))
      ? `${this.currentBook?.id || "book"}:${chapterIndex}`
      : `raw:${html.length}:${html.slice(0, 48)}:${html.slice(-48)}`;

    const cachedEntry = this._bionicChapterCache.get(cacheKey);
    if (cachedEntry) {
      if (typeof cachedEntry === "string") {
        this._bionicChapterCache.delete(cacheKey);
        this._bionicChapterCache.set(cacheKey, cachedEntry);
        return cachedEntry;
      }
      if (cachedEntry.source === html) {
        this._bionicChapterCache.delete(cacheKey);
        this._bionicChapterCache.set(cacheKey, cachedEntry);
        return cachedEntry.result;
      }
    }

    try {
      // Single-pass HTML-aware regex: skips script/style/code/pre/svg blocks, HTML comments, tags, and entities,
      // and wraps only the bold prefix of each Unicode word in <b class="bionic-fixation"> without wrapper spans.
      HTML_BIONIC_REGEX.lastIndex = 0;
      const result = html.replace(HTML_BIONIC_REGEX, (match, skippedToken, word) => {
        if (skippedToken) return skippedToken;
        const len = word.length;
        const boldLen = len <= 3 ? 1 : Math.ceil(len * 0.45);
        return `<b class="bionic-fixation">${word.slice(0, boldLen)}</b>${word.slice(boldLen)}`;
      });

      if (this._bionicChapterCache.size >= 10) {
        const oldestKey = this._bionicChapterCache.keys().next().value;
        if (oldestKey !== undefined) {
          this._bionicChapterCache.delete(oldestKey);
        }
      }
      this._bionicChapterCache.set(cacheKey, { source: html, result });
      return result;
    } catch (e) {
      console.warn("Chyba při formátování rychlého čtení (Bionic):", e);
      return html;
    }
  }

  /**
   * Zjistí, zda daná stránka kapitoly obsahuje skutečný viditelný obsah (text nebo média).
   * Zabraňuje zobrazování a generování prázdných stran na konci kapitol.
   */
  hasVisibleContentOnPage(pageIndex, stageEl = this.dom.pagedStage, contentEl = this.dom.readerContent) {
    if (this.isPdfMode || this.isVerticalReadingMode()) return true;
    if (!stageEl || !contentEl) return true;
    const { stageWidth, exactStep } = this.getExactColumnStep();
    if (pageIndex < 0 || exactStep <= 0 || stageWidth <= 0) return false;

    const pageStartRel = pageIndex * exactStep;
    const pageEndRel = pageStartRel + stageWidth;

    const stageRect = stageEl.getBoundingClientRect();
    const stageLeft = stageRect.left;

    let currentOffset = 0;
    const transform = contentEl.style.transform;
    if (transform) {
      const match = transform.match(/translate3d\(\s*(-?[\d.]+)\s*px/);
      if (match) {
        currentOffset = Math.abs(parseFloat(match[1])) || 0;
      }
    }

    const elements = contentEl.querySelectorAll(
      "p, h1, h2, h3, h4, h5, h6, img, svg, canvas, table, blockquote, pre, code, ul, ol, li, div, section, article"
    );
    const range = document.createRange();

    for (let i = elements.length - 1; i >= 0; i--) {
      const el = elements[i];
      const tag = el.tagName.toLowerCase();
      const isMedia = ["img", "image", "svg", "canvas", "video", "audio", "table"].includes(tag);

      if (!isMedia && el.textContent.trim().length === 0) continue;

      if (isMedia) {
        const r = el.getBoundingClientRect();
        if (r.width > 0 && r.height > 0) {
          const rightRel = (r.right - stageLeft) + currentOffset;
          const leftRel = (r.left - stageLeft) + currentOffset;
          if (rightRel > pageStartRel + 3 && leftRel < pageEndRel - 3) {
            return true;
          }
        }
      } else {
        const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
        let textNode;
        while ((textNode = walker.nextNode())) {
          if (textNode.textContent.trim().length > 0) {
            try {
              range.selectNodeContents(textNode);
              const rects = range.getClientRects();
              for (let j = 0; j < rects.length; j++) {
                const r = rects[j];
                if (r.width > 0 && r.height > 0) {
                  const rightRel = (r.right - stageLeft) + currentOffset;
                  const leftRel = (r.left - stageLeft) + currentOffset;
                  if (rightRel > pageStartRel + 3 && leftRel < pageEndRel - 3) {
                    return true;
                  }
                }
              }
            } catch (e) {}
          }
        }
      }
    }
    return false;
  }

  recalcPages() {
    if (this.isPdfMode) {
      if (this.pdfLoader) {
        this.totalPagesInChapter = this.pdfLoader.numPages || 1;
        this.currentPageIndex = Math.max(0, Math.min(this.totalPagesInChapter - 1, (this.pdfLoader.currentPage || 1) - 1));
      }
      this.updatePageUI();
      return;
    }
    if (this.isVerticalReadingMode()) {
      const activeSection = this.getActiveVerticalChapterSection();
      const vp = this.dom.pagedViewport;
      const vpHeight = Math.max(1, vp?.clientHeight || 1);
      const secHeight = Math.max(1, activeSection ? activeSection.offsetHeight : (vp?.scrollHeight || 1));
      this.totalPagesInChapter = Math.max(1, Math.ceil(secHeight / vpHeight));
      this.updatePageUI();
      return;
    }
    if (!this.dom.pagedStage || !this.dom.readerContent) return;
    this._cachedColumnStep = null;
    const { stageWidth, gap, exactStep } = this.getExactColumnStep();
    if (stageWidth <= 0 || exactStep <= 0) return;
    this.pageGap = gap;
    const scrollWidth = this.dom.readerContent.scrollWidth;

    const colWidth = (typeof this.resolveEffectiveColumnCount === "function" && this.resolveEffectiveColumnCount() === 2)
      ? Math.max(50, (stageWidth - gap) / 2)
      : stageWidth;
    // Robustní bezpečnostní práh proti sub-pixelovému přetisku, mezerám a mikromarginům
    const safetyThreshold = Math.max(30, Math.min(gap + 20, colWidth * 0.35));

    if (scrollWidth <= stageWidth + safetyThreshold) {
      this.totalPagesInChapter = 1;
    } else {
      this.totalPagesInChapter = 1 + Math.ceil((scrollWidth - stageWidth - safetyThreshold) / exactStep);
    }

    // Ověříme, zda poslední vypočtená strana skutečně obsahuje viditelný text nebo média
    while (this.totalPagesInChapter > 1 && !this.hasVisibleContentOnPage(this.totalPagesInChapter - 1)) {
      console.log(`[LuminaReader] recalcPages: Vyřazuji prázdnou stranu ${this.totalPagesInChapter}`);
      this.totalPagesInChapter--;
    }

    this.currentPageIndex = Math.max(0, Math.min(this.totalPagesInChapter - 1, this.currentPageIndex));

    if (this.ruler && this.ruler._canonicalColTopOffsets) {
      this.ruler._canonicalColTopOffsets.clear();
    }

    this.recordMeasuredChapterPages(this.currentChapterIndex, this.totalPagesInChapter, this.currentChapterWords);
    this.updatePageUI();
  }

  /**
   * Spočítá počet slov viditelných na aktuální obrazovce/sloupci.
   * Pro EPUB v paged módu prochází DOM elementy viditelné v bounding boxu #paged-stage,
   * s robustním fallbackem na rovnoměrné rozdělení slov kapitoly [40, 650] slov.
   */
  getVisibleWordsOnCurrentPage() {
    if (this.isPdfMode) {
      if (this.pdfLoader) {
        return this.pdfLoader.getVisibleWords();
      }
      return 0;
    }

    if (this.isVerticalReadingMode()) {
      const vp = this.dom.pagedViewport;
      const activeSec = this.getActiveVerticalChapterSection();
      if (vp && activeSec) {
        const secWords = parseInt(activeSec.dataset.wordCount, 10) || 1000;
        const secHeight = Math.max(1, activeSec.offsetHeight);
        const vpHeight = Math.min(secHeight, vp.clientHeight);
        const ratio = vpHeight / secHeight;
        return Math.max(40, Math.min(650, Math.round(secWords * ratio)));
      }
      return 250;
    }

    // Horizontální stránkovaný režim EPUB:
    // Pozn.: this.ruler.cachedWords obsahuje pouze slova jednoho aktivního řádku (~8-15 slov),
    // proto jej nikdy nepoužíváme jako počet slov celé stránky!
    const chapterWords = this.currentChapterWords
      || (this.bookWordCounts?.chapterCounts?.[this.currentChapterIndex])
      || tracker.currentChapterWords
      || 1000;
    const pages = Math.max(1, this.totalPagesInChapter || 1);
    if (pages === 1 && chapterWords > 0) {
      return Math.max(15, Math.min(650, Math.round(chapterWords)));
    }
    return Math.max(40, Math.min(650, Math.round(chapterWords / pages)));
  }

  releaseNavigationLocks() {
    if (this._navSafetyTimer) {
      clearTimeout(this._navSafetyTimer);
      this._navSafetyTimer = null;
    }
    if (this.navigatingPageTimer) {
      clearTimeout(this.navigatingPageTimer);
      this.navigatingPageTimer = null;
    }
    this.isNavigating = false;
    this.isNavigatingPage = false;
    this.isLineLocked = false;
    const stage = this.dom.pagedStage;
    if (stage) stage.classList.remove("is-turning-page");
    if (this.dom.readerContent) this.dom.readerContent.classList.remove("is-turning-page");
    document.body.classList.remove("is-turning-page");
    if (this.ruler && typeof this.ruler.forceReleaseNavigationLocks === "function") {
      this.ruler.forceReleaseNavigationLocks();
    }
  }

  goToPage(pageIndex, explicitDirection = null, immediateRuler = true, options = {}) {
    const isInitial = !!options.isInitialLoad || !!this._isOpeningBook;
    const isNavJump = !!options.isNavigationJump;

    if (isNavJump || isInitial) {
      tracker.cancelCurrentPageDwell();
    }
    if (this.isPdfMode && this.pdfLoader) {
      const targetPage = Math.max(1, Math.min(this.pdfLoader.numPages, pageIndex + 1));
      if (options.isReflow && targetPage === this.pdfLoader.currentPage) {
        if (this.ruler && this.ruler.enabled) {
          this.ruler.applyPosition();
        }
        this.releaseNavigationLocks();
        return;
      }
      if (this.ruler && this.ruler.enabled && !isInitial && !isNavJump && typeof this.ruler.finalizeCurrentPageProgress === "function") {
        this.ruler.finalizeCurrentPageProgress();
      }
      this.pdfLoader.goToPage(targetPage, explicitDirection);
      return;
    }
    if (this.isVerticalReadingMode()) {
      if (this.dom.readerContent) {
        this.dom.readerContent.style.transform = "none";
      }
      this.updatePageUI();
      if (!isInitial && !this._isScrubbingPreview) {
        if (this._saveProgressTimer) {
          clearTimeout(this._saveProgressTimer);
          this._saveProgressTimer = null;
        }
        if (options.isReflow) {
          this.saveProgress(true, { preserveAnchor: true });
        } else {
          this.saveProgress(true);
        }
      }
      if (this.ruler && this.ruler.enabled) {
        this.ruler.refreshLines();
        if (this.ruler.wordTracking) this.ruler.refreshWords();
        this.ruler.applyPosition();
      }
      return;
    }
    const oldIndex = this.currentPageIndex;
    const isPageChanged = oldIndex !== pageIndex || explicitDirection !== null;

    if (isPageChanged && !isInitial && !isNavJump && this.ruler && this.ruler.enabled && typeof this.ruler.finalizeCurrentPageProgress === "function") {
      this.ruler.finalizeCurrentPageProgress();
    }

    this.currentPageIndex = Math.max(0, Math.min(this.totalPagesInChapter - 1, pageIndex));
    const { stageWidth, gap, exactStep } = this.getExactColumnStep();
    this.pageGap = gap;
    const offset = this.currentPageIndex * exactStep;
    const direction = explicitDirection !== null
      ? explicitDirection
      : (this.currentPageIndex > oldIndex ? 1 : (this.currentPageIndex < oldIndex ? -1 : 0));

    if (this.ruler && this.ruler._canonicalColTopOffsets && isPageChanged) {
      this.ruler._canonicalColTopOffsets.clear();
    }

    // Okamžitá hardwarově akcelerovaná CSS transformace stránky bez blokování snímku
    if (this.dom.readerContent) {
      if (options.isReflow || options.skipAnimation) {
        this.dom.readerContent.style.transition = "none";
      } else {
        this.dom.readerContent.style.transition = "";
      }
      this.dom.readerContent.style.transform = `translate3d(-${offset.toFixed(2)}px, 0, 0)`;
    }

    // Usazení masek zaostření na výchozí řádek PO transformaci sloupce pro udržení viditelnosti clon bez zmrazení chybných souřadnic
    if (this.ruler && this.ruler.enabled && isPageChanged && !options.skipRulerUpdate && !isInitial && !isNavJump) {
      this.ruler.prepareForPageTransition(direction);
    }

    const stage = this.dom.pagedStage;
    if (isPageChanged) {
      if (stage) stage.classList.add("is-turning-page");
      if (this.dom.readerContent) this.dom.readerContent.classList.add("is-turning-page");
      document.body.classList.add("is-turning-page");
    }

    // Post-navigation zámek pro debouncing syntetických gest a eventů na iPadu (WebKit)
    this.isNavigating = true;
    this.isNavigatingPage = true;
    this.isLineLocked = true;
    if (this.ruler && this.ruler.enabled) {
      this.ruler.isLineLocked = true;
      this.ruler.isNavigating = true;
      this.ruler.isNavigatingPage = true;
      this.ruler.lockAdvancement(200, direction >= 0 ? 1 : -1);
      if (direction >= 0) {
        this.ruler.activeLineIndex = 0;
        this.ruler.activeWordIndex = 0;
        this.ruler._postTransitionAnchorLineIndex = 0;
      } else {
        this.ruler._postTransitionAnchorLineIndex = -1;
      }
    }

    clearTimeout(this._navSafetyTimer);
    this._navSafetyTimer = setTimeout(() => {
      if (this.isNavigating || this.isLineLocked || (this.ruler?.enabled && this.ruler?.isLineLocked)) {
        console.warn('Navigation lock timed out. Forcing release.');
        this.releaseNavigationLocks();
      }
    }, 450); // 450ms safety fallback lock lifetime

    // Odemčení navigačního zámku ihned po doběhnutí CSS transformace (200 ms)
    if (this.navigatingPageTimer) clearTimeout(this.navigatingPageTimer);
    this.navigatingPageTimer = setTimeout(() => {
      this.releaseNavigationLocks();
    }, 200);

    try {
      // Zaznamenání přechodu stránky do trackeru s přesným počtem viditelných slov a dwell time
      if (isPageChanged || isInitial) {
        this.wordsCreditedOnCurrentPage = 0;
      }
      if (this.currentBook) {
        const visibleWords = this.getVisibleWordsOnCurrentPage();
        tracker.onPageChange({
          bookId: this.currentBook.id,
          bookTitle: this.currentBook.title,
          chapterIndex: this.currentChapterIndex,
          pageIndex: this.currentPageIndex,
          visibleWords: visibleWords,
          direction: isInitial ? 0 : direction,
          isReflow: !!options.isReflow,
          isInitialLoad: isInitial,
          isNavigationJump: isNavJump,
          bookData: this.currentBook
        });
      }

      // Měření postupu
      const pageProgress = (this.currentPageIndex + 1) / this.totalPagesInChapter;
      tracker.updateScrollProgress(pageProgress);

      this.updatePageUI();

      // Okamžité uložení obsahové kotvy při každém otočení stránky nebo skoku (nikdy při úvodním načítání)
      if (this._saveProgressTimer) {
        clearTimeout(this._saveProgressTimer);
        this._saveProgressTimer = null;
      }
      if (!isInitial && !this._isScrubbingPreview) {
        if (options.isReflow) {
          this.saveProgress(true, { preserveAnchor: true });
        } else {
          const capturedAnchor = this.captureCurrentEpubAnchor();
          if (capturedAnchor) {
            this._currentEpubAnchor = capturedAnchor;
          }
          this.saveProgress(true);
        }
      }

      // Odložená aktualizace pravítka po layout flush a ustálení na WebKitu/iPadu
      if (this.ruler && this.ruler.enabled) {
        if (this._rulerPageChangeRafId) {
          cancelAnimationFrame(this._rulerPageChangeRafId);
          this._rulerPageChangeRafId = null;
        }
        if (this._rulerPageChangeTimer) {
          clearTimeout(this._rulerPageChangeTimer);
          this._rulerPageChangeTimer = null;
        }
        const content = this.dom.readerContent || document.getElementById("reader-content");
        if (content && this._rulerTransitionEndHandler) {
          content.removeEventListener("transitionend", this._rulerTransitionEndHandler);
          this._rulerTransitionEndHandler = null;
        }

        if (!options?.skipRulerUpdate) {
          let transitionDuration = 0;
          if (content) {
            try {
              const cs = window.getComputedStyle(content);
              const transProp = cs.transitionProperty || "";
              const transDur = parseFloat(cs.transitionDuration) || 0;
              if (transDur > 0 && (transProp.includes("transform") || transProp === "all")) {
                transitionDuration = transDur * 1000;
              }
            } catch (e) {}
          }

          const executeRulerPageChange = () => {
            if (this._rulerPageChangeTimer) {
              clearTimeout(this._rulerPageChangeTimer);
              this._rulerPageChangeTimer = null;
            }
            if (content && this._rulerTransitionEndHandler) {
              content.removeEventListener("transitionend", this._rulerTransitionEndHandler);
              this._rulerTransitionEndHandler = null;
            }
            try {
              if (this.ruler && this.ruler.enabled) {
                if (content) void content.offsetWidth;
                this.ruler.pendingPointerX = null;
                this.ruler.pendingPointerY = null;
                this.ruler.pendingPointerType = null;
                if (this.ruler.pointerRafId) {
                  cancelAnimationFrame(this.ruler.pointerRafId);
                  this.ruler.pointerRafId = null;
                }
                this.ruler.rafPointerPending = false;
                this.ruler.refreshLines();
                this.ruler.resetPositionForPage(direction, isPageChanged);
              }
            } catch (rulerErr) {
              console.error("[LuminaApp] Error updating ruler on page change:", rulerErr);
            } finally {
              this.releaseNavigationLocks();
            }
          };

          if (transitionDuration > 0 && content) {
            this._rulerTransitionEndHandler = (e) => {
              if (e && e.target !== content) return;
              executeRulerPageChange();
            };
            content.addEventListener("transitionend", this._rulerTransitionEndHandler, { once: true });
            this._rulerPageChangeTimer = setTimeout(executeRulerPageChange, Math.min(200, Math.round(transitionDuration + 10)));
          } else if (immediateRuler) {
            this._rulerPageChangeRafId = requestAnimationFrame(() => {
              this._rulerPageChangeRafId = null;
              if (content) void content.offsetWidth;
              executeRulerPageChange();
            });
          } else {
            // Post-Transition Settle Verification: double requestAnimationFrame + debounced settle timeout (60ms)
            this._rulerPageChangeRafId = requestAnimationFrame(() => {
              this._rulerPageChangeRafId = requestAnimationFrame(() => {
                this._rulerPageChangeRafId = null;
                this._rulerPageChangeTimer = setTimeout(executeRulerPageChange, 60);
              });
            });
          }
        } else {
          this.releaseNavigationLocks();
        }
      } else {
        this.releaseNavigationLocks();
      }

      requestAnimationFrame(() => {
        if (stage) stage.classList.remove("is-turning-page");
        if (this.dom.readerContent) this.dom.readerContent.classList.remove("is-turning-page");
        document.body.classList.remove("is-turning-page");
      });
    } catch (err) {
      console.error('Page navigation error:', err);
      this.releaseNavigationLocks();
    }
  }

  async nextPage() {
    if (this.isVerticalReadingMode()) {
      const vp = this.dom.pagedViewport || document.getElementById("paged-viewport");
      if (vp) {
        const stride = Math.round(vp.clientHeight * 0.85);
        const maxScroll = vp.scrollHeight - vp.clientHeight;
        if (vp.scrollTop + stride >= maxScroll - 20) {
          const lastSec = this.getLastLoadedChapterSection();
          const lastIdx = lastSec ? parseInt(lastSec.dataset.chapterIndex, 10) : this.currentChapterIndex;
          if (!this.isPdfMode && this.currentParser && lastIdx < this.currentParser.spine.length - 1) {
            await this.appendNextChapter(lastIdx + 1);
          } else if (vp.scrollTop >= maxScroll - 5) {
            this.showToast("Dočetli jste knihu až do konce! 🎉", "success");
            return;
          }
        }
        vp.scrollBy({ top: stride, behavior: "smooth" });
      }
      return;
    }
    if (this.isPdfMode && this.pdfLoader) {
      const now = Date.now();
      if (this.isNavigating) return;
      if (now - this.lastPageTurnTime < this.PAGE_TURN_COOLDOWN) return;
      this.lastPageTurnTime = now;
      if (this.ruler && this.ruler.enabled) {
        if (typeof this.ruler.finalizeCurrentPageProgress === "function") {
          this.ruler.finalizeCurrentPageProgress();
        }
        this.ruler.prepareForPageTransition(1);
      }
      const moved = await this.pdfLoader.nextPage();
      if (!moved && this.ruler && this.ruler.enabled) {
        this.ruler.forceReleaseNavigationLocks();
        this.ruler.applyPosition();
      }
      return;
    }
    console.log(`[LuminaReader] nextPage() called, currentPageIndex: ${this.currentPageIndex}, totalPagesInChapter: ${this.totalPagesInChapter}`);
    const now = Date.now();
    if (this.isNavigating) {
      console.log("[LuminaReader] nextPage() blocked: navigation already in progress");
      return;
    }
    if (now - this.lastPageTurnTime < this.PAGE_TURN_COOLDOWN) {
      console.log("[LuminaReader] nextPage() blocked: cooldown active");
      return;
    }
    this.lastPageTurnTime = now;

    if (this.ruler && this.ruler.enabled && typeof this.ruler.finalizeCurrentPageProgress === "function") {
      this.ruler.finalizeCurrentPageProgress();
    }

    const stage = this.dom.pagedStage;
    if (stage) stage.classList.add("is-turning-page");
    if (this.dom.readerContent) this.dom.readerContent.classList.add("is-turning-page");
    document.body.classList.add("is-turning-page");

    this.isNavigating = true;
    this.isNavigatingPage = true;
    this.isLineLocked = true;
    if (this.ruler) {
      this.ruler.isLineLocked = true;
      this.ruler.lockAdvancement(200, 1);
      this.ruler.activeLineIndex = 0;
      this.ruler.activeWordIndex = 0;
      this.ruler.prepareForPageTransition(1);
    }

    clearTimeout(this._navSafetyTimer);
    this._navSafetyTimer = setTimeout(() => {
      if (this.isNavigating || this.isLineLocked || this.ruler?.isLineLocked) {
        console.warn('Navigation lock timed out. Forcing release.');
        this.releaseNavigationLocks();
      }
    }, 450); // 450ms safety fallback lock lifetime

    try {
      // 1. Pokud jsme ještě před koncem známých stran kapitoly, otočíme stranu v rámci kapitoly
      if (this.currentPageIndex < this.totalPagesInChapter - 1) {
        if (this.hasVisibleContentOnPage(this.currentPageIndex + 1)) {
          this.goToPage(this.currentPageIndex + 1, 1);
          console.log(`[LuminaReader] nextPage() resolved cleanly: page -> ${this.currentPageIndex + 1}`);
          return;
        } else {
          console.log(`[LuminaReader] nextPage(): detekována prázdná strana ${this.currentPageIndex + 2}, přesun na konec kapitoly`);
          this.totalPagesInChapter = this.currentPageIndex + 1;
        }
      }

      // 2. Zdánlivě jsme na konci kapitoly. Přepočítáme živý DOM rozměr,
      // abychom zabránili přeskočení nepřečteného textu kvůli donačteným obrázkům
      this.recalcPages();
      if (this.currentPageIndex < this.totalPagesInChapter - 1) {
        if (this.hasVisibleContentOnPage(this.currentPageIndex + 1)) {
          this.goToPage(this.currentPageIndex + 1, 1);
          console.log(`[LuminaReader] nextPage() advanced after recalc: page -> ${this.currentPageIndex + 1}`);
          return;
        } else {
          this.totalPagesInChapter = this.currentPageIndex + 1;
        }
      }

      // 3. Kapitola je skutečně dočtena: přechod na další kapitolu
      if (this.currentChapterIndex < this.currentParser.spine.length - 1) {
        console.log(`[LuminaReader] nextPage() advancing to next chapter -> ${this.currentChapterIndex + 1}`);
        tracker.commitCurrentBlockDwell(1, this.getVisibleWordsOnCurrentPage());
        this.wordsCreditedOnCurrentPage = 0;
        await this.navigateChapter(1, 0);
      } else {
        tracker.commitCurrentBlockDwell(1, this.getVisibleWordsOnCurrentPage());
        this.wordsCreditedOnCurrentPage = 0;
        this.showToast("Dočetli jste knihu až do konce! 🎉", "success");
        console.log("[LuminaReader] nextPage() reached end of book");
        this.releaseNavigationLocks();
      }
    } catch (err) {
      console.error('Page navigation error:', err);
      this.releaseNavigationLocks();
    }
  }

  async prevPage() {
    if (this.isVerticalReadingMode()) {
      const vp = this.dom.pagedViewport || document.getElementById("paged-viewport");
      if (vp) {
        const stride = Math.round(vp.clientHeight * 0.85);
        if (vp.scrollTop <= 20) {
          const firstSec = this.getFirstLoadedChapterSection();
          const firstIdx = firstSec ? parseInt(firstSec.dataset.chapterIndex, 10) : this.currentChapterIndex;
          if (!this.isPdfMode && this.currentParser && firstIdx > 0) {
            await this.prependPrevChapter(firstIdx - 1);
          }
        }
        vp.scrollBy({ top: -stride, behavior: "smooth" });
      }
      return;
    }
    if (this.isPdfMode && this.pdfLoader) {
      const now = Date.now();
      if (this.isNavigating) return;
      if (now - this.lastPageTurnTime < this.PAGE_TURN_COOLDOWN) return;
      this.lastPageTurnTime = now;
      if (this.ruler && this.ruler.enabled) {
        if (typeof this.ruler.finalizeCurrentPageProgress === "function") {
          this.ruler.finalizeCurrentPageProgress();
        }
        this.ruler.prepareForPageTransition(-1);
      }
      const moved = await this.pdfLoader.prevPage();
      if (!moved && this.ruler && this.ruler.enabled) {
        this.ruler.forceReleaseNavigationLocks();
        this.ruler.applyPosition();
      }
      return;
    }
    console.log(`[LuminaReader] prevPage() called, currentPageIndex: ${this.currentPageIndex}`);
    const now = Date.now();
    if (this.isNavigating) {
      console.log("[LuminaReader] prevPage() blocked: navigation already in progress");
      return;
    }
    if (now - this.lastPageTurnTime < this.PAGE_TURN_COOLDOWN) return;
    this.lastPageTurnTime = now;

    if (this.ruler && this.ruler.enabled && typeof this.ruler.finalizeCurrentPageProgress === "function") {
      this.ruler.finalizeCurrentPageProgress();
    }

    const stage = this.dom.pagedStage;
    if (stage) stage.classList.add("is-turning-page");
    if (this.dom.readerContent) this.dom.readerContent.classList.add("is-turning-page");
    document.body.classList.add("is-turning-page");

    this.isNavigating = true;
    this.isNavigatingPage = true;
    this.isLineLocked = true;
    if (this.ruler) {
      this.ruler.isLineLocked = true;
      this.ruler.lockAdvancement(200, -1);
      this.ruler.prepareForPageTransition(-1);
    }

    clearTimeout(this._navSafetyTimer);
    this._navSafetyTimer = setTimeout(() => {
      if (this.isNavigating || this.isLineLocked || this.ruler?.isLineLocked) {
        console.warn('Navigation lock timed out. Forcing release.');
        this.releaseNavigationLocks();
      }
    }, 450); // 450ms safety fallback lock lifetime

    try {
      if (this.currentPageIndex > 0) {
        this.goToPage(this.currentPageIndex - 1, -1);
        console.log(`[LuminaReader] prevPage() resolved cleanly: page -> ${this.currentPageIndex + 1}`);
      } else if (this.currentChapterIndex > 0) {
        console.log(`[LuminaReader] prevPage() moving to prev chapter -> ${this.currentChapterIndex - 1}`);
        await this.navigateChapter(-1, "last");
      } else {
        this.releaseNavigationLocks();
      }
    } catch (err) {
      console.error('Page navigation error:', err);
      this.releaseNavigationLocks();
    }
  }

  async navigateChapter(delta, targetPage = 0) {
    if (!this.currentParser) return;
    if (this.ruler && this.ruler.enabled && typeof this.ruler.finalizeCurrentPageProgress === "function") {
      this.ruler.finalizeCurrentPageProgress();
    }
    let newIdx = this.currentChapterIndex + delta;

    // Při sekvenčním listování (delta = 1 nebo -1) přeskočit zcela prázdné položky spine bez textu a médií
    if (Math.abs(delta) === 1) {
      while (newIdx >= 0 && newIdx < this.currentParser.spine.length) {
        try {
          const peekChapter = await this.getOrLoadChapter(newIdx);
          if (peekChapter && !peekChapter.isBlank) {
            break;
          }
          console.log(`[LuminaReader] Přeskakuji prázdnou položku spine na indexu ${newIdx}`);
          newIdx += delta;
        } catch (e) {
          break;
        }
      }
    }

    if (newIdx >= 0 && newIdx < this.currentParser.spine.length) {
      if (this.isVerticalReadingMode() && !this.isPdfMode) {
        const targetSec = this.dom.readerContent?.querySelector(`.epub-chapter-section[data-chapter-index="${newIdx}"]`);
        if (targetSec && Math.abs(delta) === 1) {
          this.currentChapterIndex = newIdx;
          const vp = this.dom.pagedViewport;
          if (vp) {
            let targetScrollTop = targetSec.offsetTop;
            if (targetPage === "last") {
              targetScrollTop = Math.max(0, targetSec.offsetTop + targetSec.offsetHeight - vp.clientHeight);
            }
            vp.scrollTo({ top: targetScrollTop, behavior: "smooth" });
          }
          this.updatePageUI();
          this.saveProgress(true);
          return;
        }
      }

      // Okamžité vizuální stínění a reset pozice při zahájení přechodu na jinou kapitolu
      const stage = this.dom.pagedStage;
      if (stage) {
        stage.classList.add("is-chapter-loading");
        stage.style.transition = "none";
        stage.style.opacity = "0";
      }
      if (this.dom.readerContent) {
        this.dom.readerContent.classList.add("is-chapter-loading");
        this.dom.readerContent.style.transition = "none";
        this.dom.readerContent.style.opacity = "0";
        if (targetPage !== "last") {
          this.dom.readerContent.style.transform = "translate3d(0px, 0, 0)";
        }
      }
      if (this.ruler && this.ruler.enabled) {
        this.ruler.prepareForPageTransition(delta >= 0 ? 1 : -1);
      }
      if (targetPage !== "last") {
        this.currentPageIndex = (typeof targetPage === "number") ? targetPage : (targetPage?.pageIndex ?? 0);
      } else {
        this.currentPageIndex = 0;
      }

      this.currentChapterIndex = newIdx;
      await this.loadCurrentChapter(targetPage);
    } else if (delta > 0) {
      this.showToast("Dočetli jste knihu až do konce! 🎉", "success");
    }
  }

  formatChapterRemaining(remainingPages, isPdf = false) {
    const isMobile = typeof window !== "undefined" && (
      window.innerWidth <= 600 ||
      (typeof window.matchMedia === "function" && window.matchMedia("(max-width: 600px)").matches)
    );

    let unit = "stran";
    if (remainingPages === 1) {
      unit = "stranu";
    } else if (remainingPages >= 2 && remainingPages <= 4) {
      unit = "strany";
    }

    if (isPdf) {
      return isMobile ? `zbývá: ${remainingPages} st.` : `zbývá: ${remainingPages} ${unit}`;
    }

    if (isMobile) {
      return `konec kap.: ${remainingPages} st.`;
    }
    return `konec kapitoly za: ${remainingPages} ${unit}`;
  }

  updatePageUI() {
    if (this.isPdfMode && this.pdfLoader) {
      const currBookPage = Math.max(1, Math.min(this.pdfLoader.numPages, this.pdfLoader.currentPage || 1));
      const totalBookPages = Math.max(1, this.pdfLoader.numPages || 1);
      const remainingPages = Math.max(0, totalBookPages - currBookPage);

      const pageLabel = (typeof this.pdfLoader.getSpreadPageLabel === "function")
        ? this.pdfLoader.getSpreadPageLabel(currBookPage)
        : String(currBookPage);

      if (this.dom.footerRemainingChapter) {
        this.dom.footerRemainingChapter.textContent = this.formatChapterRemaining(remainingPages, true);
      }
      if (this.dom.chapterPageCounter) {
        this.dom.chapterPageCounter.textContent = `strana ${pageLabel} z ${totalBookPages}`;
      } else if (this.dom.pageCounterText) {
        this.dom.pageCounterText.textContent = `strana ${pageLabel} z ${totalBookPages}`;
      }
      if (this.dom.footerBookPages) {
        this.dom.footerBookPages.textContent = `${pageLabel} z ${totalBookPages}`;
      }
      if (this.dom.bookPageCounter) {
        this.dom.bookPageCounter.textContent = `strana ${pageLabel} z ${totalBookPages}`;
      }
      const elCounter = document.getElementById("page-counter");
      if (elCounter) {
        elCounter.textContent = `${pageLabel} z ${totalBookPages}`;
      }

      if (this.isVerticalReadingMode()) {
        const vp = this.dom.pagedViewport;
        const scrollTop = vp ? vp.scrollTop : 0;
        const maxScroll = vp ? Math.max(1, vp.scrollHeight - vp.clientHeight) : 1;
        const hasPrev = scrollTop > 20 || currBookPage > 1;
        const hasNext = (scrollTop < maxScroll - 20) || currBookPage < totalBookPages;
        if (this.dom.btnPagePrev) this.dom.btnPagePrev.disabled = !hasPrev;
        if (this.dom.btnPageNext) this.dom.btnPageNext.disabled = !hasNext;

        const progressRatio = totalBookPages > 1 ? (currBookPage - 1) / (totalBookPages - 1) : 0;
        const overallProgress = Math.min(100, Math.round(progressRatio * 100));
        if (this.dom.progressBar) this.dom.progressBar.style.width = `${overallProgress}%`;
        if (this.dom.progressText) this.dom.progressText.textContent = `${overallProgress}%`;
      } else {
        let hasPrev, hasNext;
        if (this.pdfLoader.isSpreadActive?.()) {
          hasPrev = currBookPage > 1;
          const step = (currBookPage === 1) ? 1 : 2;
          hasNext = currBookPage + step <= totalBookPages;
        } else {
          hasPrev = currBookPage > 1;
          hasNext = currBookPage < totalBookPages;
        }
        if (this.dom.btnPagePrev) this.dom.btnPagePrev.disabled = !hasPrev;
        if (this.dom.btnPageNext) this.dom.btnPageNext.disabled = !hasNext;

        const overallProgress = totalBookPages > 0 ? Math.min(100, Math.round((currBookPage / totalBookPages) * 100)) : 0;
        if (this.dom.progressBar) this.dom.progressBar.style.width = `${overallProgress}%`;
        if (this.dom.progressText) this.dom.progressText.textContent = `${overallProgress}%`;
      }

      this.updateEtrBadge();
      this.updateScrubberUI();
      this.updatePillScrubberUI();
      return;
    }

    if (this.isVerticalReadingMode()) {
      const vp = this.dom.pagedViewport;
      if (vp) {
        const scrollTop = vp.scrollTop;
        const maxScroll = Math.max(1, vp.scrollHeight - vp.clientHeight);

        const activeSection = this.getActiveVerticalChapterSection();
        let activeIdx = this.currentChapterIndex;
        let totalPagesInCh = 1;
        let currPageInCh = 1;
        let remainingPagesInCh = 0;

        if (activeSection) {
          activeIdx = parseInt(activeSection.dataset.chapterIndex, 10);
          if (this.currentChapterIndex !== activeIdx) {
            this.currentChapterIndex = activeIdx;
            if (this.currentBook) this.currentBook.currentChapterIndex = activeIdx;
            this.highlightActiveTocItem();
            const chData = this._chapterDataCache?.get(activeIdx);
            if (chData && this.currentBook) {
              tracker.startSession(this.currentBook.id, this.currentBook.title, activeIdx, chData.wordCount, 0);
            }
          }

          const chTitle = this.getChapterTitle(activeIdx);
          if (this.dom.chapterTitleEl) this.dom.chapterTitleEl.textContent = chTitle;
          if (this.dom.pagedChapterName) this.dom.pagedChapterName.textContent = chTitle;
          if (this.dom.footerTitleText) this.dom.footerTitleText.textContent = chTitle;
          if (this.dom.bookTitleEl && this.currentBook?.title) this.dom.bookTitleEl.textContent = this.currentBook.title;

          const secHeight = Math.max(1, activeSection.offsetHeight);
          const vpHeight = Math.max(1, vp.clientHeight);
          totalPagesInCh = Math.max(1, Math.ceil(secHeight / vpHeight));
          const scrollIntoSec = Math.max(0, scrollTop - activeSection.offsetTop);
          const maxSecScroll = Math.max(1, secHeight - vpHeight);
          const chapterScrollRatio = Math.max(0, Math.min(1, scrollIntoSec / maxSecScroll));

          // Kontinuální akreditace slov při vertikálním skrolování s automatickou deduplikací vůči pravítku
          this._maxVScrollByChapter = this._maxVScrollByChapter || new Map();
          const prevRatio = this._maxVScrollByChapter.get(activeIdx) || 0;
          if (chapterScrollRatio > prevRatio) {
            const deltaRatio = chapterScrollRatio - prevRatio;
            const secWords = parseInt(activeSection.dataset.wordCount, 10) || this.currentChapterWords || 1000;
            const wordsScrolled = Math.round(deltaRatio * secWords);
            if (wordsScrolled >= 1) {
              this._maxVScrollByChapter.set(activeIdx, chapterScrollRatio);
              if (wordsScrolled <= 650) {
                const scrollContext = {
                  chapterIndex: activeIdx,
                  scrollRatio: chapterScrollRatio,
                  deltaRatio: deltaRatio,
                  bookId: this.currentBook?.id
                };
                if (typeof tracker.attributeScrollWords === "function") {
                  tracker.attributeScrollWords(wordsScrolled, scrollContext);
                } else {
                  tracker.attributeWords(wordsScrolled, scrollContext);
                }
              }
            }
          }

          currPageInCh = Math.max(1, Math.min(totalPagesInCh, Math.round(chapterScrollRatio * (totalPagesInCh - 1)) + 1));
          remainingPagesInCh = Math.max(0, totalPagesInCh - currPageInCh);

          this.currentPageIndex = currPageInCh - 1;
          this.totalPagesInChapter = totalPagesInCh;
          const secWordCount = parseInt(activeSection.dataset.wordCount, 10) || this.currentChapterWords || 0;
          this.recordMeasuredChapterPages(activeIdx, totalPagesInCh, secWordCount);

          const vPageIdx = currPageInCh - 1;
          if (this._lastVPageIdx !== vPageIdx || this._lastVChapterIdx !== activeIdx) {
            this._lastVPageIdx = vPageIdx;
            this._lastVChapterIdx = activeIdx;
            if (this.currentBook) {
              const visibleWords = this.getVisibleWordsOnCurrentPage();
              tracker.onPageChange({
                bookId: this.currentBook.id,
                bookTitle: this.currentBook.title,
                chapterIndex: activeIdx,
                pageIndex: vPageIdx,
                visibleWords: visibleWords,
                isVerticalScroll: true
              });
            }
          }
        }

        if (this.dom.footerRemainingChapter) {
          this.dom.footerRemainingChapter.textContent = this.formatChapterRemaining(remainingPagesInCh);
        }
        if (this.dom.chapterPageCounter) {
          this.dom.chapterPageCounter.textContent = `strana ${currPageInCh} z ${totalPagesInCh}`;
        } else if (this.dom.pageCounterText) {
          this.dom.pageCounterText.textContent = `strana ${currPageInCh} z ${totalPagesInCh}`;
        }

        const metrics = this.getBookMetrics();
        const currBookPage = metrics.currBookPage;
        const totalBookPages = metrics.totalBookPages;
        const isMeasuringBook = !this.isPdfMode && !this._fullPaginationMeasured && (this.currentParser?.spine?.length || 0) > 1;

        if (this.dom.footerBookPages) {
          this.dom.footerBookPages.textContent = isMeasuringBook ? "···" : `${currBookPage} z ${totalBookPages}`;
        }
        if (this.dom.bookPageCounter) {
          this.dom.bookPageCounter.textContent = isMeasuringBook ? "···" : `strana ${currBookPage} z ${totalBookPages}`;
        }

        const hasPrev = scrollTop > 20 || (activeIdx > 0);
        const hasNext = (scrollTop < maxScroll - 20) || (this.currentParser && activeIdx < this.currentParser.spine.length - 1);
        if (this.dom.btnPagePrev) this.dom.btnPagePrev.disabled = !hasPrev;
        if (this.dom.btnPageNext) this.dom.btnPageNext.disabled = !hasNext;

        const overallProgress = totalBookPages > 0 ? Math.min(100, Math.round((currBookPage / totalBookPages) * 100)) : 0;
        if (this.dom.progressBar) this.dom.progressBar.style.width = `${overallProgress}%`;
        if (this.dom.progressText) this.dom.progressText.textContent = `${overallProgress}%`;

        this.updateEtrBadge();
        this.updateScrubberUI();
        this.updatePillScrubberUI();
        return;
      }
    }

    const currChapterPage = this.currentPageIndex + 1;
    const totalChapterPages = Math.max(1, this.totalPagesInChapter);
    const remainingChapterPages = Math.max(0, this.totalPagesInChapter - currChapterPage);

    // 1. Informace o zbývajících stránkách v kapitole ("konec kapitoly za: X stran" / "konec kap.: X st.")
    if (this.dom.footerRemainingChapter) {
      this.dom.footerRemainingChapter.textContent = this.formatChapterRemaining(remainingChapterPages);
    }

    // Zpětná kompatibilita pro původní čítače
    if (this.dom.chapterPageCounter) {
      this.dom.chapterPageCounter.textContent = `strana ${currChapterPage} z ${totalChapterPages}`;
    } else if (this.dom.pageCounterText) {
      this.dom.pageCounterText.textContent = `strana ${currChapterPage} z ${totalChapterPages}`;
    }

    // 2. Počítadlo stránek pro celou knihu ("A z B" / "strana A z B")
    const metrics = this.getBookMetrics();
    const currBookPage = metrics.currBookPage;
    const totalBookPages = metrics.totalBookPages;
    const isMeasuringBook = !this.isPdfMode && !this._fullPaginationMeasured && (this.currentParser?.spine?.length || 0) > 1;

    if (this.dom.footerBookPages) {
      this.dom.footerBookPages.textContent = isMeasuringBook ? "···" : `${currBookPage} z ${totalBookPages}`;
    }
    if (this.dom.bookPageCounter) {
      this.dom.bookPageCounter.textContent = isMeasuringBook ? "···" : `strana ${currBookPage} z ${totalBookPages}`;
    }

    // 3. Tlačítka aktivní/neaktivní
    const hasPrev = this.currentPageIndex > 0 || this.currentChapterIndex > 0;
    const hasNext = this.currentPageIndex < this.totalPagesInChapter - 1 || this.currentChapterIndex < (this.currentParser?.spine.length || 1) - 1;

    if (this.dom.btnPagePrev) this.dom.btnPagePrev.disabled = !hasPrev;
    if (this.dom.btnPageNext) this.dom.btnPageNext.disabled = !hasNext;

    // 4. Celkový postup v knize
    const overallProgress = totalBookPages > 0 ? Math.min(100, Math.round((currBookPage / totalBookPages) * 100)) : 0;
    if (this.dom.progressBar) this.dom.progressBar.style.width = `${overallProgress}%`;
    if (this.dom.progressText) this.dom.progressText.textContent = `${overallProgress}%`;

    this.updateEtrBadge();
    this.updateScrubberUI();
    this.updatePillScrubberUI();
  }


  renderToc() {
    this.dom.tocList.innerHTML = "";
    if (!this.currentParser || this.currentParser.toc.length === 0) {
      this.dom.tocList.innerHTML = `<li class="toc-empty">Kniha neobsahuje obsah.</li>`;
      return;
    }

    this.currentParser.toc.forEach((item, i) => {
      const li = document.createElement("li");
      li.className = "toc-item";
      li.textContent = item.title;
      li.dataset.index = i;

      li.addEventListener("click", async () => {
        tracker.cancelCurrentPageDwell();
        // Najdeme odpovídající index ve spine
        const cleanHref = item.fullHref ? item.fullHref.split("#")[0].split("?")[0] : "";
        let decodedCleanHref = cleanHref;
        try { decodedCleanHref = decodeURIComponent(cleanHref); } catch (e) {}

        const spineIdx = this.currentParser.spine.findIndex(s => {
          if (!s || !s.fullPath) return false;
          const cleanSpine = s.fullPath.split("#")[0].split("?")[0];
          let decodedCleanSpine = cleanSpine;
          try { decodedCleanSpine = decodeURIComponent(cleanSpine); } catch (e) {}
          return cleanSpine === cleanHref ||
                 decodedCleanSpine === decodedCleanHref ||
                 cleanSpine.endsWith("/" + cleanHref) ||
                 decodedCleanSpine.endsWith("/" + decodedCleanHref);
        });

        if (spineIdx !== -1) {
          this.currentChapterIndex = spineIdx;
          if (this.isVerticalReadingMode() && !this.isPdfMode) {
            const existingSec = this.dom.readerContent?.querySelector(`.epub-chapter-section[data-chapter-index="${spineIdx}"]`);
            if (existingSec) {
              existingSec.scrollIntoView({ behavior: "auto", block: "start" });
              this.updatePageUI();
              this.saveProgress(true);
              this.closeDrawer("toc");
              return;
            }
          }
          await this.loadCurrentChapter(0);
          this.closeDrawer("toc");
        }
      });

      this.dom.tocList.appendChild(li);
    });
  }

  // --- ZÁLOŽKY (BOOKMARKS) ---

  getBookmarks(bookId = this.currentBook?.id) {
    if (!bookId) return [];
    try {
      const raw = localStorage.getItem(`lumina_bookmarks_${bookId}`);
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch (_) {
      return [];
    }
  }

  saveBookmarks(bookmarks, bookId = this.currentBook?.id) {
    if (!bookId) return;
    try {
      localStorage.setItem(`lumina_bookmarks_${bookId}`, JSON.stringify(bookmarks || []));
    } catch (_) {}
  }

  getCurrentPageTextSnippet() {
    try {
      if (this.isPdfMode) {
        const activePage = this.pdfLoader?.pageContainer
          || document.querySelector(`#reader-content .pdf-page-container[data-page-number="${this.pdfLoader?.currentPage || 1}"]`);
        const spans = activePage ? activePage.querySelectorAll(".textLayer span") : null;
        if (spans && spans.length > 0) {
          let text = "";
          for (const s of spans) {
            const t = (s.textContent || "").trim();
            if (t) text += (text ? " " : "") + t;
            if (text.length >= 90) break;
          }
          return text.replace(/\s+/g, " ").trim().slice(0, 80);
        }
        return "";
      }

      if (this.isVerticalReadingMode()) {
        const activeSec = this.getActiveVerticalChapterSection();
        const raw = activeSec ? (activeSec.textContent || "") : "";
        return raw.replace(/\s+/g, " ").trim().slice(0, 80);
      }

      if (this.dom.readerContent && this.dom.pagedStage) {
        const stageRect = this.dom.pagedStage.getBoundingClientRect();
        const blocks = this.dom.readerContent.querySelectorAll("p, h1, h2, h3, h4, li, blockquote");
        for (const el of blocks) {
          const r = el.getBoundingClientRect();
          if (r.width <= 0 || r.height <= 0) continue;
          if (r.right > stageRect.left + 4 && r.left < stageRect.right - 4 && r.bottom > stageRect.top && r.top < stageRect.bottom) {
            const t = (el.textContent || "").replace(/\s+/g, " ").trim();
            if (t) return t.slice(0, 80);
          }
        }
      }
    } catch (_) {}
    return "";
  }

  getCurrentBookmarkSnapshot() {
    if (!this.currentBook) return null;
    const metrics = this.getBookMetrics();
    const totalPages = Math.max(1, metrics.totalBookPages);
    const currBookPage = Math.max(1, Math.min(totalPages, metrics.currBookPage));
    const chapterIndex = this.isPdfMode ? 0 : (this.currentChapterIndex || 0);
    const totalPagesInCh = Math.max(1, this.totalPagesInChapter || 1);
    const pageInChapter = this.isPdfMode ? (currBookPage - 1) : Math.max(0, Math.min(totalPagesInCh - 1, this.currentPageIndex || 0));

    let pageRatio = 0;
    if (this.isPdfMode) {
      pageRatio = totalPages > 1 ? (currBookPage - 1) / (totalPages - 1) : 0;
    } else if (this.isVerticalReadingMode()) {
      const vp = this.dom.pagedViewport;
      const activeSec = this.getActiveVerticalChapterSection();
      if (vp && activeSec) {
        const maxSecScroll = Math.max(1, activeSec.offsetHeight - vp.clientHeight);
        const scrollIntoSec = Math.max(0, vp.scrollTop - activeSec.offsetTop);
        pageRatio = Math.max(0, Math.min(1, scrollIntoSec / maxSecScroll));
      } else {
        pageRatio = totalPagesInCh > 1 ? pageInChapter / (totalPagesInCh - 1) : 0;
      }
    } else {
      pageRatio = totalPagesInCh > 1 ? pageInChapter / (totalPagesInCh - 1) : 0;
    }

    const chapterTitle = this.isPdfMode
      ? (this.currentBook.title || "PDF Dokument")
      : this.getChapterTitle(chapterIndex);

    return {
      bookId: this.currentBook.id,
      bookPage: currBookPage,
      totalBookPages: totalPages,
      chapterIndex,
      pageInChapter,
      pageRatio,
      chapterTitle,
      snippet: this.getCurrentPageTextSnippet()
    };
  }

  isSameBookmarkLocation(bm, snap) {
    if (!bm || !snap) return false;
    if (this.isPdfMode) {
      return bm.bookPage === snap.bookPage;
    }
    if (bm.chapterIndex !== snap.chapterIndex) return false;
    if (bm.pageInChapter === snap.pageInChapter && bm.totalBookPages === snap.totalBookPages) return true;
    const totalPagesInCh = Math.max(1, this.totalPagesInChapter || 1);
    if (typeof bm.pageRatio === "number" && totalPagesInCh > 1) {
      const approxPage = Math.round(bm.pageRatio * (totalPagesInCh - 1));
      if (approxPage === snap.pageInChapter) return true;
    }
    return bm.bookPage === snap.bookPage;
  }

  findCurrentBookmark(bookmarks = this.getBookmarks()) {
    const snap = this.getCurrentBookmarkSnapshot();
    if (!snap || !Array.isArray(bookmarks)) return null;
    return bookmarks.find(bm => this.isSameBookmarkLocation(bm, snap)) || null;
  }

  toggleCurrentPageBookmark() {
    if (!this.currentBook) return;
    const snap = this.getCurrentBookmarkSnapshot();
    if (!snap) return;

    const bookmarks = this.getBookmarks(this.currentBook.id);
    const existingIdx = bookmarks.findIndex(bm => this.isSameBookmarkLocation(bm, snap));

    if (existingIdx !== -1) {
      const [removed] = bookmarks.splice(existingIdx, 1);
      if (removed?.id && supabaseSync && typeof supabaseSync.recordBookmarkDeleted === "function") {
        supabaseSync.recordBookmarkDeleted(this.currentBook.id, removed.id);
      }
      this.saveBookmarks(bookmarks, this.currentBook.id);
      if (supabaseSync && typeof supabaseSync.syncBookBookmarks === "function") {
        supabaseSync.syncBookBookmarks(this.currentBook.id);
      }
      this.updateBookmarkButtonUI();
      this.renderBookmarks();
      this.showToast(`Záložka na straně ${snap.bookPage} byla odebrána`, "info");
      return;
    }

    const newBookmark = {
      id: `bm_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      ...snap,
      createdAt: Date.now()
    };
    bookmarks.push(newBookmark);
    bookmarks.sort((a, b) => (a.bookPage - b.bookPage) || (a.chapterIndex - b.chapterIndex) || (a.pageRatio - b.pageRatio));
    this.saveBookmarks(bookmarks, this.currentBook.id);
    if (supabaseSync && typeof supabaseSync.syncBookBookmarks === "function") {
      supabaseSync.syncBookBookmarks(this.currentBook.id);
    }
    this.updateBookmarkButtonUI();
    this.renderBookmarks();
    this.showToast(`Záložka přidána (strana ${snap.bookPage})`, "success");
  }

  removeBookmarkById(bookmarkId) {
    if (!this.currentBook || !bookmarkId) return;
    if (supabaseSync && typeof supabaseSync.recordBookmarkDeleted === "function") {
      supabaseSync.recordBookmarkDeleted(this.currentBook.id, bookmarkId);
    }
    const bookmarks = this.getBookmarks(this.currentBook.id).filter(bm => bm.id !== bookmarkId);
    this.saveBookmarks(bookmarks, this.currentBook.id);
    if (supabaseSync && typeof supabaseSync.syncBookBookmarks === "function") {
      supabaseSync.syncBookBookmarks(this.currentBook.id);
    }
    this.updateBookmarkButtonUI();
    this.renderBookmarks();
  }

  updateBookmarkButtonUI() {
    const bookmarks = this.currentBook ? this.getBookmarks(this.currentBook.id) : [];
    const currentBm = this.currentBook ? this.findCurrentBookmark(bookmarks) : null;
    const isBookmarked = !!currentBm;

    if (this.dom.btnToggleBookmark) {
      this.dom.btnToggleBookmark.classList.toggle("is-bookmarked", isBookmarked);
      this.dom.btnToggleBookmark.setAttribute("aria-pressed", isBookmarked ? "true" : "false");
      this.dom.btnToggleBookmark.setAttribute(
        "title",
        isBookmarked ? "Odebrat záložku z této strany (klávesa B)" : "Přidat záložku na tuto stranu (klávesa B)"
      );
      this.dom.btnToggleBookmark.setAttribute(
        "aria-label",
        isBookmarked ? "Odebrat záložku" : "Přidat záložku"
      );
    }

    if (this.dom.btnAddBookmarkDrawer) {
      this.dom.btnAddBookmarkDrawer.classList.toggle("is-bookmarked", isBookmarked);
    }
    if (this.dom.btnAddBookmarkDrawerText) {
      this.dom.btnAddBookmarkDrawerText.textContent = isBookmarked
        ? "Odebrat záložku z této strany"
        : "Přidat záložku na tuto stranu";
    }

    if (this.dom.bookmarksCountBadge) {
      const count = bookmarks.length;
      this.dom.bookmarksCountBadge.textContent = String(count);
      this.dom.bookmarksCountBadge.classList.toggle("is-hidden", count === 0);
    }
  }

  setTocDrawerTab(tabName) {
    const showBookmarks = tabName === "bookmarks";
    this._activeTocTab = showBookmarks ? "bookmarks" : "toc";

    if (this.dom.btnDrawerTabToc) {
      this.dom.btnDrawerTabToc.classList.toggle("active", !showBookmarks);
      this.dom.btnDrawerTabToc.setAttribute("aria-selected", !showBookmarks ? "true" : "false");
    }
    if (this.dom.btnDrawerTabBookmarks) {
      this.dom.btnDrawerTabBookmarks.classList.toggle("active", showBookmarks);
      this.dom.btnDrawerTabBookmarks.setAttribute("aria-selected", showBookmarks ? "true" : "false");
    }
    if (this.dom.tocList) {
      this.dom.tocList.classList.toggle("is-hidden", showBookmarks);
    }
    if (this.dom.bookmarksPanel) {
      this.dom.bookmarksPanel.classList.toggle("is-hidden", !showBookmarks);
    }
    if (showBookmarks) {
      this.renderBookmarks();
    }
  }

  renderBookmarks() {
    this.updateBookmarkButtonUI();
    const listEl = this.dom.bookmarksList;
    if (!listEl) return;

    listEl.innerHTML = "";
    const bookmarks = this.currentBook ? this.getBookmarks(this.currentBook.id) : [];
    const currentSnap = this.currentBook ? this.getCurrentBookmarkSnapshot() : null;

    if (!bookmarks || bookmarks.length === 0) {
      const emptyLi = document.createElement("li");
      emptyLi.className = "bookmarks-empty";
      emptyLi.textContent = "Zatím nemáte žádné záložky. Klepněte na tlačítko výše nebo na ikonu záložky v pravém horním rohu (klávesa B).";
      listEl.appendChild(emptyLi);
      return;
    }

    const sorted = [...bookmarks].sort((a, b) => (a.bookPage - b.bookPage) || (a.chapterIndex - b.chapterIndex) || ((a.pageRatio || 0) - (b.pageRatio || 0)));
    sorted.forEach((bm) => {
      const li = document.createElement("li");
      li.className = "bookmark-item";
      if (currentSnap && this.isSameBookmarkLocation(bm, currentSnap)) {
        li.classList.add("is-current");
      }

      const mainBtn = document.createElement("button");
      mainBtn.type = "button";
      mainBtn.className = "bookmark-item-main";

      const topRow = document.createElement("div");
      topRow.className = "bookmark-item-top";

      const pageSpan = document.createElement("span");
      pageSpan.className = "bookmark-item-page";
      pageSpan.innerHTML = `<svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6.5 4.75A1.75 1.75 0 0 1 8.25 3h7.5A1.75 1.75 0 0 1 17.5 4.75v15.5a.5.5 0 0 1-.82.38L12 16.75l-4.68 3.88a.5.5 0 0 1-.82-.38V4.75Z"/></svg>`;
      const pageText = document.createElement("span");
      pageText.textContent = `Strana ${bm.bookPage}${bm.totalBookPages ? ` z ${bm.totalBookPages}` : ""}`;
      pageSpan.appendChild(pageText);

      const percentSpan = document.createElement("span");
      percentSpan.className = "bookmark-item-percent";
      const totalP = Math.max(1, bm.totalBookPages || this.getBookMetrics().totalBookPages || 1);
      const pct = totalP > 1 ? Math.round(((bm.bookPage - 1) / (totalP - 1)) * 100) : 0;
      percentSpan.textContent = `${Math.max(0, Math.min(100, pct))} %`;

      topRow.appendChild(pageSpan);
      topRow.appendChild(percentSpan);
      mainBtn.appendChild(topRow);

      if (bm.chapterTitle && !this.isPdfMode) {
        const chDiv = document.createElement("div");
        chDiv.className = "bookmark-item-chapter";
        chDiv.textContent = bm.chapterTitle;
        mainBtn.appendChild(chDiv);
      }

      if (bm.snippet) {
        const snipDiv = document.createElement("div");
        snipDiv.className = "bookmark-item-snippet";
        snipDiv.textContent = `„${bm.snippet}…“`;
        mainBtn.appendChild(snipDiv);
      }

      mainBtn.addEventListener("click", async () => {
        await this.navigateToBookmark(bm);
        this.closeDrawer("toc");
      });

      const delBtn = document.createElement("button");
      delBtn.type = "button";
      delBtn.className = "bookmark-item-delete";
      delBtn.title = "Odebrat záložku";
      delBtn.setAttribute("aria-label", `Odebrat záložku ze strany ${bm.bookPage}`);
      delBtn.innerHTML = `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>`;
      delBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        this.removeBookmarkById(bm.id);
      });

      li.appendChild(mainBtn);
      li.appendChild(delBtn);
      listEl.appendChild(li);
    });
  }

  async navigateToBookmark(bm) {
    if (!bm) return;
    tracker.cancelCurrentPageDwell();

    if (this.isPdfMode && this.pdfLoader) {
      await this.pdfLoader.goToPage(Math.max(1, Math.min(this.pdfLoader.numPages || 1, bm.bookPage || 1)));
      return;
    }

    const targetChapter = Math.max(0, Math.min((this.currentParser?.spine?.length || 1) - 1, bm.chapterIndex ?? 0));
    const ratio = typeof bm.pageRatio === "number" ? bm.pageRatio : 0;

    if (this.isVerticalReadingMode()) {
      const vp = this.dom.pagedViewport;
      const targetSec = this.dom.readerContent?.querySelector(`.epub-chapter-section[data-chapter-index="${targetChapter}"]`);
      if (targetSec && vp) {
        this.currentChapterIndex = targetChapter;
        const maxSecScroll = Math.max(0, targetSec.offsetHeight - vp.clientHeight);
        vp.scrollTop = targetSec.offsetTop + Math.round(ratio * maxSecScroll);
        this.updatePageUI();
        this.saveProgress(true);
        return;
      }
      this.currentChapterIndex = targetChapter;
      await this.loadCurrentChapter({ ratio, fallbackPage: bm.pageInChapter || 0 });
      return;
    }

    if (targetChapter === this.currentChapterIndex) {
      const targetPageIdx = (typeof bm.pageRatio === "number" && this.totalPagesInChapter > 1)
        ? Math.max(0, Math.min(this.totalPagesInChapter - 1, Math.round(bm.pageRatio * (this.totalPagesInChapter - 1))))
        : Math.max(0, Math.min(this.totalPagesInChapter - 1, bm.pageInChapter || 0));
      this.goToPage(targetPageIdx, null, false, { isNavigationJump: true });
    } else {
      this.currentChapterIndex = targetChapter;
      await this.loadCurrentChapter({ ratio, fallbackPage: bm.pageInChapter || 0 });
    }
  }

  highlightActiveTocItem() {
    if (!this.dom.tocList) return;
    const currentSpine = this.currentParser?.spine[this.currentChapterIndex];
    if (!currentSpine || !currentSpine.fullPath) return;
    const cleanSpine = currentSpine.fullPath.split("#")[0].split("?")[0];
    let decodedCleanSpine = cleanSpine;
    try { decodedCleanSpine = decodeURIComponent(cleanSpine); } catch (e) {}

    const items = this.dom.tocList.querySelectorAll(".toc-item");
    items.forEach(li => {
      const tocItem = this.currentParser.toc[parseInt(li.dataset.index, 10)];
      if (tocItem && tocItem.fullHref) {
        const cleanToc = tocItem.fullHref.split("#")[0].split("?")[0];
        let decodedCleanToc = cleanToc;
        try { decodedCleanToc = decodeURIComponent(cleanToc); } catch (e) {}

        if (cleanToc === cleanSpine || decodedCleanToc === decodedCleanSpine) {
          li.classList.add("active");
          return;
        }
      }
      li.classList.remove("active");
    });
  }

  updateProgressBar(chapterScrollPercent) {
    if (!this.currentParser) return;
    const totalChapters = this.currentParser.spine.length;
    const overallProgress = Math.round(((this.currentChapterIndex + chapterScrollPercent) / totalChapters) * 100);

    if (this.dom.progressBar) this.dom.progressBar.style.width = `${overallProgress}%`;
    if (this.dom.progressText) this.dom.progressText.textContent = `${overallProgress}% (Kapitola ${this.currentChapterIndex + 1} z ${totalChapters})`;
  }

  updateEtrBadge() {
    if (!tracker.currentChapterWords || !this.dom.etrBadge) return;
    const remainingWordsInChapter = Math.round(tracker.currentChapterWords * (1 - tracker.currentScrollPercent));
    const minutesLeft = tracker.getEstimatedMinutesRemaining(remainingWordsInChapter);
    this.dom.etrBadge.textContent = `~${minutesLeft} min do konce`;
  }

  // --- ZOBRAZENÍ A MODÁLY ---

  async showLibraryView() {
    this.saveProgress(true);
    localStorage.setItem("lumina_active_view", "library");
    tracker.stopSession();
    if (this._saveProgressTimer) {
      clearTimeout(this._saveProgressTimer);
      this._saveProgressTimer = null;
    }
    if (this._paginationMeasureTimer) {
      clearTimeout(this._paginationMeasureTimer);
      this._paginationMeasureTimer = null;
    }
    this._paginationMeasureEpoch = (this._paginationMeasureEpoch || 0) + 1;
    if (this._rulerPageChangeRafId) {
      cancelAnimationFrame(this._rulerPageChangeRafId);
      this._rulerPageChangeRafId = null;
    }
    if (this._rulerPageChangeTimer) {
      clearTimeout(this._rulerPageChangeTimer);
      this._rulerPageChangeTimer = null;
    }
    if (this.dom.readerContent && this._rulerTransitionEndHandler) {
      this.dom.readerContent.removeEventListener("transitionend", this._rulerTransitionEndHandler);
      this._rulerTransitionEndHandler = null;
    }
    this.releaseNavigationLocks();
    if (this.ruler) {
      this.ruler.resetSessionTracking();
    }
    this.closeDrawer("toc");
    this.closeDrawer("settings");
    this.closeStatsModal();
    this.closeFloatingDock();
    document.body.classList.remove("immersive-reading");
    document.body.classList.remove("in-reader-view");
    document.body.classList.remove("reader-chrome-hidden");
    document.body.classList.remove("is-pdf-mode");
    this.dom.viewReader.classList.add("is-hidden");
    this.dom.viewLibrary.classList.remove("is-hidden");
    if (this.ruler) {
      this.ruler.setEnabled(false);
      this.ruler.setPdfMode(false);
    }
    this.setImageOnlyPdf(false);
    this.setPdfRulerUIVisibility(false);
    if (this.dom.readerContent) {
      this.dom.readerContent.classList.remove("is-pdf-mode", "is-turning-page", "is-chapter-loading", "bionic-active");
      this.dom.readerContent.innerHTML = "";
      this.dom.readerContent.style.transform = "";
      this.dom.readerContent.style.transition = "";
      this.dom.readerContent.style.opacity = "";
    }
    if (this.dom.pagedStage) {
      this.dom.pagedStage.classList.remove("is-turning-page", "is-chapter-loading");
      this.dom.pagedStage.style.transition = "";
      this.dom.pagedStage.style.opacity = "";
    }
    if (this.currentParser) {
      try {
        this.currentParser.destroy();
      } catch (e) {}
      this.currentParser = null;
    }
    if (this.pdfLoader) {
      this.pdfLoader.destroy();
      this.pdfLoader = null;
    }
    this.isPdfMode = false;
    this._currentEpubAnchor = null;
    this._pendingReflowAnchor = null;
    this.currentBook = null;
    if (this._libraryNeedsRefresh) {
      await this.renderLibrary();
      this._libraryNeedsRefresh = false;
    }
    if (this._statsNeedRefresh) {
      await this.refreshStatsUI();
      this._statsNeedRefresh = false;
    }
  }

  syncRulerAfterBookLoad({ isPdf = false } = {}) {
    if (!this.ruler) return;
    const showRuler = this.settings.showRulerButton !== false;
    const style = this.settings.ruler?.style || this.settings.ruler?.mode || "highlight";
    const focus = this.settings.ruler?.focusMode || "off";
    const isBothOff = (!style || style === "off") && (!focus || focus === "off");
    const shouldEnable = showRuler && !!this.settings.ruler?.enabled && !isBothOff;

    if (shouldEnable) {
      this.releaseNavigationLocks();
      if (!this.ruler.enabled) {
        this.ruler.setEnabled(true);
      } else {
        this.ruler.refreshLines();
        if (this.ruler.wordTracking) {
          this.ruler.refreshWords();
        }
      }
      if (!this.isVerticalReadingMode()) {
        if (isPdf) {
          this.ruler.resetPositionForPage(1, false);
        } else {
          const lineIdx = this.ruler.activeLineIndex >= 0 ? this.ruler.activeLineIndex : 0;
          const geom = this.ruler.computeLineGeometry(lineIdx);
          if (geom) {
            this.ruler.height = geom.height;
            this.ruler.targetY = geom.targetY;
            this.ruler.currentY = geom.targetY;
          }
        }
      } else if (this.ruler.followMode === "keyboard" && this.ruler.stationaryScreenY === null) {
        this.ruler.initDefaultStationaryAnchor();
      }
      this.ruler.updateStyles();
      this.ruler.applyPosition();
    } else if (this.ruler.enabled) {
      this.ruler.setEnabled(false);
    }
    this.updateRulerToggleButtonUI();
  }

  showReaderView() {
    this.closeDrawer("toc");
    this.closeDrawer("settings");
    this.closeFloatingDock();
    this.dom.viewLibrary.classList.add("is-hidden");
    this.dom.viewReader.classList.remove("is-hidden");
    document.body.classList.add("in-reader-view");
    if (this.isPdfMode) {
      document.body.classList.add("is-pdf-mode");
      if (this.dom.readerContent) this.dom.readerContent.classList.add("is-pdf-mode");
    } else {
      document.body.classList.remove("is-pdf-mode");
      if (this.dom.readerContent) this.dom.readerContent.classList.remove("is-pdf-mode");
    }
    localStorage.setItem("lumina_active_view", "reader");
    if (this.currentBook) {
      localStorage.setItem("lumina_last_book_id", this.currentBook.id);
    }
    const showProgressBar = localStorage.getItem('showProgressBar') !== null
      ? localStorage.getItem('showProgressBar') === 'true'
      : (this.settings.showProgressBar !== undefined ? this.settings.showProgressBar : (this.settings.showFooterBar !== false));
    this.settings.showFooterBar = showProgressBar;
    this.settings.showProgressBar = showProgressBar;
    document.body.classList.toggle("show-footer-bar", showProgressBar);
    document.body.classList.toggle("hide-footer-bar", !showProgressBar);
    document.body.classList.remove("reader-chrome-hidden");
    if (this.ruler) {
      const pdfConfig = (this.isPdfMode && this.currentBook)
        ? (this.currentBook.pdfRulerConfig || {
            height: 32,
            autoHeight: this.settings.ruler.pdfAutoHeight !== false
          })
        : null;
      if (pdfConfig && pdfConfig.autoHeight === undefined) {
        pdfConfig.autoHeight = this.settings.ruler.pdfAutoHeight !== false;
      }
      this.ruler.setPdfMode(this.isPdfMode, pdfConfig);
    }
    this.setPdfRulerUIVisibility(this.isPdfMode);
    if (this.isPdfMode && this.currentBook?.pdfRulerConfig) {
      this.syncPdfRulerUI(this.currentBook.pdfRulerConfig);
    }
    const showRuler = this.settings.showRulerButton !== false;
    const rulerContainer = this.dom.rulerToggleBtn || this.dom.rulerSplitPill;
    if (rulerContainer && rulerContainer.style) {
      rulerContainer.style.display = showRuler ? "flex" : "none";
      rulerContainer.classList?.toggle?.("is-hidden", !showRuler);
    }
    const hasReaderContent = !!(this.dom.readerContent && this.dom.readerContent.innerHTML.trim());
    const isBothOff = (!this.settings.ruler.style || this.settings.ruler.style === "off") && (!this.settings.ruler.focusMode || this.settings.ruler.focusMode === "off");
    if (showRuler && this.settings.ruler.enabled && !isBothOff && hasReaderContent) {
      if (this.ruler) this.ruler.setEnabled(true);
    } else {
      if (isBothOff) this.settings.ruler.enabled = false;
      if (this.ruler) this.ruler.setEnabled(false);
    }
    this.updateTouchZonesUI();
    this.renderScrubberTicks();
    this.updateScrubberUI();
    this.setTocDrawerTab("toc");
    this.updateBookmarkButtonUI();
  }

  closeFloatingDock() {
    if (this.dom.inputScrubberPageJump && !this.dom.inputScrubberPageJump.classList.contains("is-hidden")) {
      this.dom.inputScrubberPageJump.classList.add("is-hidden");
      if (this.dom.btnScrubberPageJump) {
        this.dom.btnScrubberPageJump.classList.remove("is-hidden");
      }
    }
    if (this.dom.readerFloatingDock && !this.dom.readerFloatingDock.classList.contains("is-hidden")) {
      this.dom.readerFloatingDock.classList.add("is-hidden");
      if (this.dom.btnReaderMenuFab) {
        this.dom.btnReaderMenuFab.classList.remove("active");
        this.dom.btnReaderMenuFab.setAttribute("aria-expanded", "false");
      }
      if (this.dom.pillScrubberTooltip) {
        this.dom.pillScrubberTooltip.classList.add("is-hidden");
      }
    }
  }

  isLiquidGlassActive() {
    return document.body.classList.contains("ui-liquid-glass");
  }

  positionFontDropdownPortal() {
    const wrapper = this.dom.fontDropdownWrapper;
    const trigger = this.dom.fontDropdownTrigger;
    const menu = this.dom.fontDropdownMenu;
    if (!wrapper || !trigger || !menu || !wrapper.classList.contains("open")) return;
    if (!menu.classList.contains("is-liquid-glass-portal")) return;

    const triggerRect = trigger.getBoundingClientRect();
    if (triggerRect.width <= 0 || triggerRect.height <= 0) {
      this.closeFontDropdown();
      return;
    }

    const drawerBody = this.dom.settingsDrawer?.querySelector(".settings-drawer-body");
    if (drawerBody) {
      const bodyRect = drawerBody.getBoundingClientRect();
      if (triggerRect.bottom <= bodyRect.top + 4 || triggerRect.top >= bodyRect.bottom - 4) {
        this.closeFontDropdown();
        return;
      }
    }

    const gap = 6;
    const viewportMargin = 12;
    const spaceBelow = window.innerHeight - triggerRect.bottom - viewportMargin;
    const spaceAbove = triggerRect.top - viewportMargin;

    menu.style.position = "fixed";
    menu.style.left = `${Math.round(triggerRect.left)}px`;
    menu.style.right = "auto";
    menu.style.width = `${Math.round(triggerRect.width)}px`;
    menu.style.zIndex = "1100";

    if (spaceBelow < 160 && spaceAbove > spaceBelow) {
      menu.style.top = "auto";
      menu.style.bottom = `${Math.round(window.innerHeight - triggerRect.top + gap)}px`;
      menu.style.maxHeight = `${Math.min(280, Math.max(120, Math.floor(spaceAbove)))}px`;
    } else {
      menu.style.bottom = "auto";
      menu.style.top = `${Math.round(triggerRect.bottom + gap)}px`;
      menu.style.maxHeight = `${Math.min(280, Math.max(140, Math.floor(spaceBelow)))}px`;
    }
  }

  _attachFontDropdownPortalListeners() {
    if (this._fontDropdownPortalListenersAttached) return;
    this._fontDropdownPortalListenersAttached = true;

    this._onFontDropdownReposition = () => {
      if (this._fontDropdownRepositionRaf) return;
      this._fontDropdownRepositionRaf = requestAnimationFrame(() => {
        this._fontDropdownRepositionRaf = null;
        this.positionFontDropdownPortal();
      });
    };

    const drawerBody = this.dom.settingsDrawer?.querySelector(".settings-drawer-body");
    if (drawerBody) {
      drawerBody.addEventListener("scroll", this._onFontDropdownReposition, { passive: true });
    }
    window.addEventListener("resize", this._onFontDropdownReposition, { passive: true });
    if (this.dom.settingsDrawer) {
      this.dom.settingsDrawer.addEventListener("transitionend", this._onFontDropdownReposition);
    }
  }

  _detachFontDropdownPortalListeners() {
    if (!this._fontDropdownPortalListenersAttached) return;
    this._fontDropdownPortalListenersAttached = false;

    if (this._fontDropdownRepositionRaf) {
      cancelAnimationFrame(this._fontDropdownRepositionRaf);
      this._fontDropdownRepositionRaf = null;
    }

    const drawerBody = this.dom.settingsDrawer?.querySelector(".settings-drawer-body");
    if (drawerBody && this._onFontDropdownReposition) {
      drawerBody.removeEventListener("scroll", this._onFontDropdownReposition);
    }
    if (this._onFontDropdownReposition) {
      window.removeEventListener("resize", this._onFontDropdownReposition);
      if (this.dom.settingsDrawer) {
        this.dom.settingsDrawer.removeEventListener("transitionend", this._onFontDropdownReposition);
      }
    }
    this._onFontDropdownReposition = null;
  }

  openFontDropdown() {
    const wrapper = this.dom.fontDropdownWrapper;
    const trigger = this.dom.fontDropdownTrigger;
    const menu = this.dom.fontDropdownMenu;
    if (!wrapper || !trigger) return;

    wrapper.classList.add("open");
    trigger.setAttribute("aria-expanded", "true");

    if (menu && this.isLiquidGlassActive()) {
      // Move out of #settings-drawer (which creates a backdrop-filter/transform Backdrop Root)
      // so Safari & Chromium genuinely blur sibling controls inside the modal behind the menu.
      if (menu.parentElement !== document.body) {
        document.body.appendChild(menu);
      }
      menu.classList.add("is-liquid-glass-portal", "open");
      this.positionFontDropdownPortal();
      this._attachFontDropdownPortalListeners();
    }
  }

  closeFontDropdown() {
    const wrapper = this.dom.fontDropdownWrapper;
    const trigger = this.dom.fontDropdownTrigger;
    const menu = this.dom.fontDropdownMenu;

    this._detachFontDropdownPortalListeners();

    if (wrapper) {
      wrapper.classList.remove("open");
    }
    if (trigger) {
      trigger.setAttribute("aria-expanded", "false");
    }
    if (menu) {
      menu.classList.remove("is-liquid-glass-portal", "open");
      menu.style.position = "";
      menu.style.top = "";
      menu.style.bottom = "";
      menu.style.left = "";
      menu.style.right = "";
      menu.style.width = "";
      menu.style.maxHeight = "";
      menu.style.zIndex = "";
      if (wrapper && menu.parentElement !== wrapper) {
        wrapper.appendChild(menu);
      }
    }
  }

  toggleFontDropdown() {
    if (!this.dom.fontDropdownWrapper) return;
    if (this.dom.fontDropdownWrapper.classList.contains("open")) {
      this.closeFontDropdown();
    } else {
      this.openFontDropdown();
    }
  }

  toggleDrawer(name) {
    this.closeFloatingDock();
    if (name === "toc") {
      const willOpen = !this.dom.tocDrawer?.classList.contains("open");
      this.dom.tocDrawer?.classList.toggle("open", willOpen);
      this.dom.settingsDrawer?.classList.remove("open");
      this.closeFontDropdown();
      this.dom.searchDrawer?.classList.remove("open");
      document.body.classList.remove("settings-sheet-open");
      if (this.dom.drawerBackdrop) {
        this.dom.drawerBackdrop.classList.remove("backdrop-transparent");
        this.dom.drawerBackdrop.classList.toggle("active", willOpen);
      }
      if (willOpen) {
        this.renderBookmarks();
      }
    } else if (name === "settings") {
      const willOpen = !this.dom.settingsDrawer?.classList.contains("open");
      this.dom.settingsDrawer?.classList.toggle("open", willOpen);
      if (!willOpen) {
        this.closeFontDropdown();
      }
      this.dom.tocDrawer?.classList.remove("open");
      this.dom.searchDrawer?.classList.remove("open");
      document.body.classList.toggle("settings-sheet-open", willOpen);
      if (this.dom.drawerBackdrop) {
        this.dom.drawerBackdrop.classList.toggle("backdrop-transparent", willOpen);
        this.dom.drawerBackdrop.classList.toggle("active", willOpen);
      }
      if (willOpen) {
        this.updateSettingsTabsVisibility(this.isPdfMode);
        this.setPdfRulerUIVisibility(this.isPdfMode);
        this.updateRulerToggleButtonUI();
        this.updateRulerSettingsVisibility(this.settings?.ruler?.style || this.settings?.ruler?.mode, this.settings?.ruler?.focusMode, this.isPdfMode);
        if (this.isPdfMode) {
          const cfg = this.currentBook?.pdfRulerConfig || {
            height: this.ruler?.getPdfRulerHeight?.() || 32,
            autoHeight: this.ruler?.pdfAutoHeight !== false
          };
          this.syncPdfRulerUI(cfg);
        }
        requestAnimationFrame(() => {
          this.syncAllSegmentedBubbles(true);
        });
      }
    } else if (name === "search") {
      const willOpen = !this.dom.searchDrawer?.classList.contains("open");
      this.dom.searchDrawer?.classList.toggle("open", willOpen);
      this.dom.tocDrawer?.classList.remove("open");
      this.dom.settingsDrawer?.classList.remove("open");
      this.closeFontDropdown();
      document.body.classList.remove("settings-sheet-open");
      if (this.dom.drawerBackdrop) {
        this.dom.drawerBackdrop.classList.remove("backdrop-transparent");
        this.dom.drawerBackdrop.classList.toggle("active", willOpen);
      }
      if (willOpen && this.dom.inputBookSearch) {
        setTimeout(() => {
          this.dom.inputBookSearch.focus();
          this.dom.inputBookSearch.select();
        }, 120);
      }
    }
  }

  closeDrawer(name) {
    this.closeFloatingDock();
    if (name === "toc" && this.dom.tocDrawer) this.dom.tocDrawer.classList.remove("open");
    if (name === "settings" && this.dom.settingsDrawer) {
      this.dom.settingsDrawer.classList.remove("open");
      this.closeFontDropdown();
    }
    if (name === "search" && this.dom.searchDrawer) this.dom.searchDrawer.classList.remove("open");
    const isTocOpen = this.dom.tocDrawer && this.dom.tocDrawer.classList.contains("open");
    const isSettingsOpen = this.dom.settingsDrawer && this.dom.settingsDrawer.classList.contains("open");
    const isSearchOpen = this.dom.searchDrawer && this.dom.searchDrawer.classList.contains("open");
    const isAnyOpen = !!(isTocOpen || isSettingsOpen || isSearchOpen);

    document.body.classList.toggle("settings-sheet-open", !!isSettingsOpen);
    if (this.dom.drawerBackdrop) {
      this.dom.drawerBackdrop.classList.toggle("active", isAnyOpen);
      this.dom.drawerBackdrop.classList.toggle("backdrop-transparent", !!isSettingsOpen);
    }
  }

  openSettings(targetTab = null) {
    this.closeFloatingDock();
    if (this.dom.tocDrawer) this.dom.tocDrawer.classList.remove("open");
    if (this.dom.searchDrawer) this.dom.searchDrawer.classList.remove("open");
    if (this.dom.settingsDrawer) {
      this.dom.settingsDrawer.classList.add("open");
      document.body.classList.add("settings-sheet-open");
      if (this.dom.drawerBackdrop) {
        this.dom.drawerBackdrop.classList.add("backdrop-transparent", "active");
      }
      this.updateSettingsTabsVisibility(this.isPdfMode);
      if (targetTab) {
        this.switchToSettingsTab(targetTab);
      }
      this.setPdfRulerUIVisibility(this.isPdfMode);
      this.updateRulerToggleButtonUI();
      this.updateRulerSettingsVisibility(this.settings?.ruler?.style || this.settings?.ruler?.mode, this.settings?.ruler?.focusMode, this.isPdfMode);
      if (this.isPdfMode) {
        const cfg = this.currentBook?.pdfRulerConfig || {
          height: this.ruler?.getPdfRulerHeight?.() || 32,
          autoHeight: this.ruler?.pdfAutoHeight !== false
        };
        this.syncPdfRulerUI(cfg);
      }
      this.syncAllRangeFills();
    }
  }

  switchToSettingsTab(targetPaneId) {
    if (!this.dom.settingsDrawer) return;
    if (targetPaneId !== "tab-pane-font") {
      this.closeFontDropdown();
    }

    // V PDF režimu záložka Písmo není dostupná - přesměrovat na Vzhled
    if (this.isPdfMode && targetPaneId === "tab-pane-font") {
      targetPaneId = "tab-pane-appearance";
    }

    const settingsTabs = this.dom.settingsDrawer.querySelectorAll(".settings-tab-btn");
    const settingsPanes = this.dom.settingsDrawer.querySelectorAll(".settings-tab-pane");

    let targetBtn = this.dom.settingsDrawer.querySelector(`.settings-tab-btn[data-tab="${targetPaneId}"]`);
    let targetPane = document.getElementById(targetPaneId);

    // Fallback pokud cílový tab neexistuje nebo je skrytý
    if (!targetBtn || targetBtn.style.display === "none") {
      targetBtn = this.isPdfMode
        ? (this.dom.tabBtnAppearance || this.dom.settingsDrawer.querySelector('.settings-tab-btn[data-tab="tab-pane-appearance"]'))
        : (this.dom.tabBtnFont || settingsTabs[0]);
      if (targetBtn) {
        targetPaneId = targetBtn.dataset.tab;
        targetPane = document.getElementById(targetPaneId);
      }
    }

    settingsTabs.forEach(b => {
      b.classList.remove("active");
      b.setAttribute("aria-selected", "false");
    });
    settingsPanes.forEach(pane => {
      pane.classList.remove("active");
    });

    if (targetBtn) {
      targetBtn.classList.add("active");
      targetBtn.setAttribute("aria-selected", "true");
    }
    if (targetPane) {
      targetPane.classList.add("active");
    }
    requestAnimationFrame(() => {
      this.syncAllSegmentedBubbles(true);
    });
  }

  updateSettingsTabsVisibility(isPdf = this.isPdfMode) {
    const tabBtnFont = this.dom?.tabBtnFont || document.getElementById("tab-btn-font");
    const tabPaneFont = this.dom?.tabPaneFont || document.getElementById("tab-pane-font");

    if (isPdf) {
      if (tabBtnFont) {
        tabBtnFont.style.display = "none";
      }
      // Pokud je záložka Písmo aktivní, automaticky přepneme na Vzhled
      const isFontActive = (tabBtnFont && tabBtnFont.classList.contains("active")) ||
                           (tabPaneFont && tabPaneFont.classList.contains("active"));
      if (isFontActive) {
        if (tabPaneFont) {
          tabPaneFont.classList.remove("active");
        }
        if (tabBtnFont) {
          tabBtnFont.classList.remove("active");
          tabBtnFont.setAttribute("aria-selected", "false");
        }
        this.switchToSettingsTab("tab-pane-appearance");
      }
    } else {
      if (tabBtnFont) {
        tabBtnFont.style.display = "";
      }
      // Kontrola, zda je nějaký tab aktivní, případně nastavit výchozí Písmo
      const activeBtn = this.dom?.settingsDrawer?.querySelector(".settings-tab-btn.active:not([style*='display: none'])");
      if (!activeBtn) {
        this.switchToSettingsTab("tab-pane-font");
      }
    }
  }

  // --- VYHLEDÁVÁNÍ V KNIZE ---

  handleSearchInput() {
    const query = this.dom.inputBookSearch ? this.dom.inputBookSearch.value : "";
    if (this.dom.btnClearSearch) {
      this.dom.btnClearSearch.classList.toggle("is-hidden", !query.trim());
    }
    if (this.searchDebounceTimer) clearTimeout(this.searchDebounceTimer);
    this.searchDebounceTimer = setTimeout(() => {
      this.executeSearch();
    }, 280);
  }

  clearSearch() {
    if (this.dom.inputBookSearch) {
      this.dom.inputBookSearch.value = "";
      this.dom.inputBookSearch.focus();
    }
    if (this.dom.btnClearSearch) {
      this.dom.btnClearSearch.classList.add("is-hidden");
    }
    if (this.dom.searchResultsInfo) {
      this.dom.searchResultsInfo.classList.add("is-hidden");
      this.dom.searchResultsInfo.textContent = "";
    }
    if (this.dom.searchResultsList) {
      this.dom.searchResultsList.innerHTML = `
        <div class="search-empty-state">
          <div class="search-empty-icon">🔍</div>
          <p>Zadejte hledaný výraz...</p>
        </div>
      `;
    }
  }

  async getChapterSearchData(index) {
    if (!this.searchIndexCache) this.searchIndexCache = new Map();
    if (this.searchIndexCache.has(index)) {
      return this.searchIndexCache.get(index);
    }
    if (!this.currentParser || !this.currentParser.spine || !this.currentParser.spine[index]) {
      return null;
    }
    const spineEntry = this.currentParser.spine[index];
    try {
      const rawHtml = await this.currentParser.archive.getFileAsText(spineEntry.fullPath);
      const doc = new DOMParser().parseFromString(rawHtml, "text/html");
      const body = doc.body || doc.documentElement;
      const text = (body ? body.textContent || "" : "").replace(/\s+/g, " ").trim();

      let title = `Kapitola ${index + 1}`;
      const h = body.querySelector("h1, h2, h3");
      if (h && h.textContent.trim()) {
        title = h.textContent.trim();
      } else if (this.currentParser.toc) {
        const cleanPath = spineEntry.fullPath.split("#")[0].split("?")[0];
        const matched = this.currentParser.toc.find(t => {
          if (!t || !t.fullHref) return false;
          return t.fullHref.split("#")[0].split("?")[0] === cleanPath;
        });
        if (matched) title = matched.title;
      }
      const data = { index, title, text };
      this.searchIndexCache.set(index, data);
      return data;
    } catch (e) {
      console.warn("Chyba při čtení textu kapitoly pro vyhledávání:", e);
      return null;
    }
  }

  async executeSearch() {
    if (!this.currentParser || !this.currentParser.spine) return;
    const query = this.dom.inputBookSearch ? this.dom.inputBookSearch.value.trim() : "";

    if (!query || query.length < 2) {
      if (this.dom.searchResultsInfo) this.dom.searchResultsInfo.classList.add("is-hidden");
      if (this.dom.searchResultsList) {
        this.dom.searchResultsList.innerHTML = `
          <div class="search-empty-state">
            <div class="search-empty-icon">🔍</div>
            <p>Zadejte alespoň 2 znaky pro vyhledávání...</p>
          </div>
        `;
      }
      return;
    }

    if (this.dom.searchResultsInfo) {
      this.dom.searchResultsInfo.classList.remove("is-hidden");
      this.dom.searchResultsInfo.textContent = "Hledám...";
    }
    if (this.dom.searchResultsList) {
      this.dom.searchResultsList.innerHTML = `
        <div class="search-empty-state">
          <p>Prohledávám knihu...</p>
        </div>
      `;
    }

    const lowerQuery = query.toLowerCase();
    const escapeHtml = (str) => str.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    const matches = [];
    const MAX_MATCHES = 60;

    for (let i = 0; i < this.currentParser.spine.length; i++) {
      if (matches.length >= MAX_MATCHES) break;
      const chapterData = await this.getChapterSearchData(i);
      if (!chapterData || !chapterData.text) continue;

      const lowerText = chapterData.text.toLowerCase();
      let startIdx = 0;
      let occurrenceInChapter = 0;

      while (startIdx < lowerText.length && matches.length < MAX_MATCHES) {
        const foundPos = lowerText.indexOf(lowerQuery, startIdx);
        if (foundPos === -1) break;

        const snippetStart = Math.max(0, foundPos - 40);
        const snippetEnd = Math.min(chapterData.text.length, foundPos + query.length + 50);
        let before = chapterData.text.substring(snippetStart, foundPos);
        let match = chapterData.text.substring(foundPos, foundPos + query.length);
        let after = chapterData.text.substring(foundPos + query.length, snippetEnd);

        if (snippetStart > 0) before = "…" + before;
        if (snippetEnd < chapterData.text.length) after = after + "…";

        const snippetHtml = `${escapeHtml(before)}<mark>${escapeHtml(match)}</mark>${escapeHtml(after)}`;

        matches.push({
          chapterIndex: i,
          chapterTitle: chapterData.title,
          snippetHtml,
          query,
          occurrenceIndex: occurrenceInChapter
        });

        occurrenceInChapter++;
        startIdx = foundPos + Math.max(1, query.length);
      }
    }

    this.renderSearchResults(matches, query);
  }

  renderSearchResults(matches, query) {
    const escapeHtml = (str) => str.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    if (!this.dom.searchResultsList) return;

    if (!matches || matches.length === 0) {
      if (this.dom.searchResultsInfo) {
        this.dom.searchResultsInfo.classList.add("is-hidden");
      }
      this.dom.searchResultsList.innerHTML = `
        <div class="search-empty-state">
          <div class="search-empty-icon">❌</div>
          <p>Nebyly nalezeny žádné výsledky pro „${escapeHtml(query)}“</p>
        </div>
      `;
      return;
    }

    if (this.dom.searchResultsInfo) {
      this.dom.searchResultsInfo.classList.remove("is-hidden");
      const count = matches.length;
      const label = count === 1 ? "1 výskyt" : (count >= 2 && count <= 4 ? `${count} výskyty` : `${count} výskytů`);
      this.dom.searchResultsInfo.textContent = `Nalezeno: ${label}`;
    }

    let html = "";
    matches.forEach(m => {
      html += `
        <div class="search-result-item" data-chapter="${m.chapterIndex}" data-query="${escapeHtml(m.query)}" data-occurrence="${m.occurrenceIndex || 0}">
          <div class="search-res-chapter">${escapeHtml(m.chapterTitle)}</div>
          <div class="search-res-snippet">${m.snippetHtml}</div>
        </div>
      `;
    });
    this.dom.searchResultsList.innerHTML = html;
  }

  async navigateToSearchResult(chapterIndex, matchQuery, occurrenceIndex = 0) {
    this.closeDrawer("search");
    if (this.isVerticalReadingMode() && !this.isPdfMode) {
      const existingSec = this.dom.readerContent?.querySelector(`.epub-chapter-section[data-chapter-index="${chapterIndex}"]`);
      if (existingSec) {
        if (matchQuery) {
          this.locateAndScrollToSearchQuery(matchQuery, chapterIndex, occurrenceIndex);
        } else {
          existingSec.scrollIntoView({ behavior: "auto", block: "start" });
        }
        this.saveProgress(true);
        return;
      }
    }
    if (this.currentChapterIndex !== chapterIndex) {
      this.currentChapterIndex = chapterIndex;
      await this.loadCurrentChapter(0);
    }
    if (matchQuery) {
      this.locateAndScrollToSearchQuery(matchQuery, chapterIndex, occurrenceIndex);
    }
  }

  clearSearchHighlights() {
    if (this._searchHighlightTimer) {
      clearTimeout(this._searchHighlightTimer);
      this._searchHighlightTimer = null;
    }
    if (!this.dom.readerContent) return;
    const marks = this.dom.readerContent.querySelectorAll("mark.search-word-highlight");
    marks.forEach((mark) => {
      const parent = mark.parentNode;
      if (!parent) return;
      while (mark.firstChild) {
        parent.insertBefore(mark.firstChild, mark);
      }
      parent.removeChild(mark);
      parent.normalize();
    });
  }

  locateAndScrollToSearchQuery(query, chapterIndex = null, occurrenceIndex = 0) {
    if (!query || !this.dom.readerContent || !this.dom.pagedStage) return;

    this.clearSearchHighlights();

    let searchRoot = this.dom.readerContent;
    if (this.isVerticalReadingMode() && !this.isPdfMode && chapterIndex !== null && chapterIndex !== undefined) {
      const sec = this.dom.readerContent.querySelector(`.epub-chapter-section[data-chapter-index="${chapterIndex}"]`);
      if (sec) searchRoot = sec;
    }

    const lowerQ = query.replace(/\s+/g, " ").trim().toLowerCase();
    if (!lowerQ) return;

    // Sestavení normalizovaného textu s mapováním na konkrétní textové uzly DOMu (podporuje i Bionic Reading rozdělený do <b>)
    const charMap = [];
    let normalizedText = "";
    const walker = document.createTreeWalker(
      searchRoot,
      NodeFilter.SHOW_TEXT,
      {
        acceptNode(node) {
          if (!node.nodeValue || node.nodeValue.length === 0) return NodeFilter.FILTER_REJECT;
          const parentTag = node.parentElement?.tagName;
          if (parentTag === "SCRIPT" || parentTag === "STYLE" || parentTag === "NOSCRIPT" || parentTag === "SVG") {
            return NodeFilter.FILTER_REJECT;
          }
          return NodeFilter.FILTER_ACCEPT;
        }
      },
      false
    );

    let textNode;
    while ((textNode = walker.nextNode())) {
      const val = textNode.nodeValue;
      for (let i = 0; i < val.length; i++) {
        const ch = val[i];
        if (/\s/.test(ch)) {
          if (normalizedText.length === 0 || normalizedText[normalizedText.length - 1] === " ") {
            continue;
          }
          normalizedText += " ";
          charMap.push({ node: textNode, offset: i });
        } else {
          normalizedText += ch;
          charMap.push({ node: textNode, offset: i });
        }
      }
    }

    const lowerNorm = normalizedText.toLowerCase();
    let searchFrom = 0;
    let matchStart = -1;
    let currentOcc = 0;
    while (searchFrom < lowerNorm.length) {
      const idx = lowerNorm.indexOf(lowerQ, searchFrom);
      if (idx === -1) break;
      if (currentOcc === 0) matchStart = idx;
      if (currentOcc === occurrenceIndex) {
        matchStart = idx;
        break;
      }
      currentOcc++;
      searchFrom = idx + Math.max(1, lowerQ.length);
    }

    if (matchStart === -1) return;

    const matchEnd = Math.min(charMap.length, matchStart + lowerQ.length);
    const segments = [];
    for (let idx = matchStart; idx < matchEnd; idx++) {
      const entry = charMap[idx];
      const lastSeg = segments[segments.length - 1];
      if (lastSeg && lastSeg.node === entry.node) {
        lastSeg.endOffset = entry.offset + 1;
      } else {
        segments.push({
          node: entry.node,
          startOffset: entry.offset,
          endOffset: entry.offset + 1
        });
      }
    }

    const createdMarks = [];
    for (const seg of segments) {
      const range = document.createRange();
      range.setStart(seg.node, seg.startOffset);
      range.setEnd(seg.node, seg.endOffset);
      const mark = document.createElement("mark");
      mark.className = "search-word-highlight search-highlight-flash";
      range.surroundContents(mark);
      createdMarks.push(mark);
    }

    const targetEl = createdMarks[0];
    if (!targetEl) return;

    tracker.cancelCurrentPageDwell();
    if (this.isVerticalReadingMode()) {
      targetEl.scrollIntoView({ behavior: "smooth", block: "center" });
    } else {
      const { exactStep } = this.getExactColumnStep();
      const stageRect = this.dom.pagedStage.getBoundingClientRect();
      const rect = targetEl.getBoundingClientRect();
      const currentOffset = this.currentPageIndex * exactStep;
      const relativeX = (rect.left - stageRect.left) + currentOffset;
      const targetPage = Math.max(0, Math.min(this.totalPagesInChapter - 1, Math.floor(relativeX / exactStep)));

      this.goToPage(targetPage, null, true, { isNavigationJump: true });
    }

    this._searchHighlightTimer = setTimeout(() => {
      this.clearSearchHighlights();
    }, 2200);
  }

  async refreshStatsUI(resetOffsets = true) {
    try {
      if (resetOffsets) {
        this._dailyChartWeekOffset = 0;
        this._wpmChartBatchOffset = 0;
      }
      const stats = await ReadingTracker.computeGlobalStats(null, null, {
        weekOffset: this._dailyChartWeekOffset,
        wpmBatchOffset: this._wpmChartBatchOffset
      });
      this._lastStats = stats;

      if (this.dom.statTotalTime) this.dom.statTotalTime.textContent = stats.totalTimeFormatted;
      if (this.dom.statAvgWpm) {
        const isStatsEmpty = !stats || !stats.totalSeconds || !stats.totalWords || !stats.averageWpm;
        this.dom.statAvgWpm.textContent = isStatsEmpty ? "0 WPM" : `${Math.round(stats.averageWpm)} WPM`;
      }
      if (this.dom.statTotalWords) this.dom.statTotalWords.textContent = stats.totalWords.toLocaleString("cs-CZ");
      if (this.dom.statStreak) this.dom.statStreak.textContent = `${stats.streak} ${stats.streak === 1 ? "den" : (stats.streak >= 2 && stats.streak <= 4 ? "dny" : "dní")}`;

      // Aktualizace a vykreslení obou grafů a jejich ovládacích prvků navigace
      this.updateDailyChartUI(stats);
      this.updateWpmChartUI(stats);

      // Načtení detailních čtecích relací a vykreslení intra-session časové osy
      await this.initSessionAnalytics();
    } catch (err) {
      console.warn("[LuminaApp] Varování při obnově statistik UI:", err);
    }
  }

  updateDailyChartUI(stats) {
    if (!stats) return;
    const modalBody = this.dom.statsModalBody || this.dom.statsModal?.querySelector(".modal-body");
    const preservedScrollTop = modalBody ? modalBody.scrollTop : null;

    if (this.dom.dailyChartContainer && stats.last7Days) {
      StatsCharts.renderDailyActivityChart(this.dom.dailyChartContainer, stats.last7Days);
    }
    if (this.dom.dailyRangeBadge && stats.dailyWindow) {
      this.dom.dailyRangeBadge.textContent = stats.dailyWindow.label;
    }
    if (this.dom.btnDailyPrev && stats.dailyWindow) {
      const willBeDisabled = !stats.dailyWindow.hasEarlier;
      if (willBeDisabled && document.activeElement === this.dom.btnDailyPrev) {
        this.dom.btnDailyPrev.blur();
      }
      this.dom.btnDailyPrev.disabled = willBeDisabled;
    }
    if (this.dom.btnDailyNext && stats.dailyWindow) {
      const willBeDisabled = !stats.dailyWindow.hasLater;
      if (willBeDisabled && document.activeElement === this.dom.btnDailyNext) {
        this.dom.btnDailyNext.blur();
      }
      this.dom.btnDailyNext.disabled = willBeDisabled;
    }

    if (modalBody && preservedScrollTop !== null && modalBody.scrollTop !== preservedScrollTop) {
      modalBody.scrollTop = preservedScrollTop;
    }
  }

  async navigateDailyChart(delta) {
    // delta < 0: posun do minulosti (předchozí týden)
    // delta > 0: posun k přítomnosti (následující týden)
    const newOffset = Math.min(0, this._dailyChartWeekOffset + delta);
    if (newOffset === this._dailyChartWeekOffset && delta > 0) return;
    this._dailyChartWeekOffset = newOffset;

    const modalBody = this.dom.statsModalBody || this.dom.statsModal?.querySelector(".modal-body");
    const preservedScrollTop = modalBody ? modalBody.scrollTop : null;

    try {
      const stats = await ReadingTracker.computeGlobalStats(null, null, {
        weekOffset: this._dailyChartWeekOffset,
        wpmBatchOffset: this._wpmChartBatchOffset
      });
      if (this._lastStats) {
        this._lastStats.last7Days = stats.last7Days;
        this._lastStats.dailyWindow = stats.dailyWindow;
      }
      this.updateDailyChartUI(stats);
      if (modalBody && preservedScrollTop !== null && modalBody.scrollTop !== preservedScrollTop) {
        modalBody.scrollTop = preservedScrollTop;
      }
    } catch (err) {
      console.warn("[LuminaApp] Chyba při posunu denního grafu:", err);
    }
  }

  updateWpmChartUI(stats) {
    if (!stats) return;
    const modalBody = this.dom.statsModalBody || this.dom.statsModal?.querySelector(".modal-body");
    const preservedScrollTop = modalBody ? modalBody.scrollTop : null;

    const batchAvg = stats.wpmPagination?.batchAvgWpm ?? stats.batchAvgWpm ?? stats.averageWpm;
    if (this.dom.wpmChartContainer && stats.wpmHistory) {
      StatsCharts.renderWpmProgressChart(this.dom.wpmChartContainer, stats.wpmHistory, batchAvg);
    }
    if (this.dom.wpmRangeBadge && stats.wpmPagination) {
      this.dom.wpmRangeBadge.textContent = stats.wpmPagination.rangeLabel;
    }
    if (this.dom.btnWpmPrev && stats.wpmPagination) {
      const willBeDisabled = !stats.wpmPagination.hasOlder;
      if (willBeDisabled && document.activeElement === this.dom.btnWpmPrev) {
        this.dom.btnWpmPrev.blur();
      }
      this.dom.btnWpmPrev.disabled = willBeDisabled;
    }
    if (this.dom.btnWpmNext && stats.wpmPagination) {
      const willBeDisabled = !stats.wpmPagination.hasNewer;
      if (willBeDisabled && document.activeElement === this.dom.btnWpmNext) {
        this.dom.btnWpmNext.blur();
      }
      this.dom.btnWpmNext.disabled = willBeDisabled;
    }

    if (modalBody && preservedScrollTop !== null && modalBody.scrollTop !== preservedScrollTop) {
      modalBody.scrollTop = preservedScrollTop;
    }
  }

  async navigateWpmChart(delta) {
    // delta > 0: starší relace (batchOffset se zvyšuje)
    // delta < 0: novější relace (batchOffset se snižuje)
    const newOffset = Math.max(0, this._wpmChartBatchOffset + delta);
    if (newOffset === this._wpmChartBatchOffset && delta < 0) return;
    this._wpmChartBatchOffset = newOffset;

    const modalBody = this.dom.statsModalBody || this.dom.statsModal?.querySelector(".modal-body");
    const preservedScrollTop = modalBody ? modalBody.scrollTop : null;

    try {
      const stats = await ReadingTracker.computeGlobalStats(null, null, {
        weekOffset: this._dailyChartWeekOffset,
        wpmBatchOffset: this._wpmChartBatchOffset
      });
      if (this._lastStats) {
        this._lastStats.wpmHistory = stats.wpmHistory;
        this._lastStats.wpmPagination = stats.wpmPagination;
      }
      this.updateWpmChartUI(stats);
      if (modalBody && preservedScrollTop !== null && modalBody.scrollTop !== preservedScrollTop) {
        modalBody.scrollTop = preservedScrollTop;
      }
    } catch (err) {
      console.warn("[LuminaApp] Chyba při posunu WPM grafu:", err);
    }
  }

  async openStatsModal() {
    this.closeFloatingDock();
    if (this.ruler && typeof this.ruler.finalizeCurrentPageProgress === "function") {
      this.ruler.finalizeCurrentPageProgress();
    }
    if (this.dom.statsModal) this.dom.statsModal.classList.add("open");

    // Výchozí nastavení offsetů grafů na aktuální data při každém otevření modálu
    this._dailyChartWeekOffset = 0;
    this._wpmChartBatchOffset = 0;

    // Pojistka integrity dat: detekce a automatická oprava poškozených nebo nafouknutých hodnot
    try {
      await storage.sanitizeCorruptedStats();
    } catch (e) {
      console.warn("Chyba při auto-normalizaci statistik:", e);
    }

    await this.refreshStatsUI(true);
    this._statsNeedRefresh = false;
  }

  async initSessionAnalytics() {
    const rawSessions = await storage.getAllReadingSessions();
    const deletedSet = new Set(typeof storage.getDeletedSessionIds === "function" ? storage.getDeletedSessionIds() : []);
    // Filtrujeme striktně pouze relace s délkou alespoň 5 minut (>= 300 sekund) a nesmazané relace
    const savedSessions = (rawSessions || []).filter(s => {
      if (!s) return false;
      if (s.is_deleted === true || s.is_deleted === "true") return false;
      const sid = String(s.sessionId ?? s.id ?? "").trim();
      if (sid && deletedSet.has(sid)) return false;
      const dur = Math.max(0, Math.round(s.durationSeconds ?? s.activeSeconds ?? s.duration ?? 0));
      return dur >= 300;
    });

    const liveSnapshot = tracker.getCurrentSessionSnapshot();

    const allSessions = [];
    if (liveSnapshot && (liveSnapshot.durationSeconds ?? liveSnapshot.activeSeconds ?? liveSnapshot.duration ?? 0) >= 15) {
      allSessions.push(liveSnapshot);
    }

    for (const s of savedSessions) {
      const sid = s.sessionId || s.id;
      if (!allSessions.some(existing => (existing.sessionId === sid || existing.id === sid))) {
        allSessions.push(s);
      }
    }

    this._availableSessions = allSessions;

    if (this.dom.sessionCountBadge) {
      this.dom.sessionCountBadge.textContent = allSessions.length;
    }

    this.renderSessionPickerOptions();
    this.renderSessionHistoryList();

    if (allSessions.length > 0) {
      const targetId = (this._selectedSessionId && allSessions.some(s => (s.sessionId === this._selectedSessionId || s.id === this._selectedSessionId)))
        ? this._selectedSessionId
        : (allSessions[0].sessionId || allSessions[0].id);
      this.selectSession(targetId);
    } else {
      this._selectedSessionId = null;
      this.renderEmptySessionTimeline();
    }
  }

  renderSessionPickerOptions() {
    if (!this.dom.sessionPickerSelect) return;
    this.dom.sessionPickerSelect.innerHTML = "";

    if (!this._availableSessions || this._availableSessions.length === 0) {
      const opt = document.createElement("option");
      opt.value = "";
      opt.textContent = "Žádné zaznamenané relace";
      this.dom.sessionPickerSelect.appendChild(opt);
      return;
    }

    this._availableSessions.forEach((s) => {
      const opt = document.createElement("option");
      const sid = s.sessionId || s.id;
      opt.value = sid;

      const dur = Math.max(0, Math.round(Number(s.durationSeconds ?? s.activeSeconds ?? s.duration ?? 0)));
      const words = Math.max(0, Math.round(Number(s.wordsRead ?? s.words_read ?? 0)));
      const calcAvg = dur >= 10 ? Math.round((words / dur) * 60) : 0;
      const avg = Math.round(Number(s.avgWpm ?? s.avg_wpm ?? s.wpm ?? calcAvg));

      const durationStr = ReadingTracker.formatDurationDetailed(dur);
      const wordsStr = words.toLocaleString("cs-CZ");
      const speedStr = `${avg} WPM`;

      if (s.isLive) {
        opt.textContent = `🔴 [Aktivní relace] ${durationStr} • ${wordsStr} slov • ${speedStr}`;
      } else {
        const d = new Date(s.startTime || s.start_time || s.timestamp || Date.now());
        const dateStr = d.toLocaleDateString("cs-CZ", { day: "numeric", month: "numeric" });
        const timeStr = d.toLocaleTimeString("cs-CZ", { hour: "2-digit", minute: "2-digit" });
        const rawTitle = s.bookTitle || s.book_title || "";
        const title = rawTitle ? (rawTitle.length > 18 ? rawTitle.slice(0, 18) + "…" : rawTitle) : "";
        opt.textContent = `${dateStr} ${timeStr} • ${durationStr} • ${wordsStr} slov • ${speedStr}${title ? ` (${title})` : ""}`;
      }

      this.dom.sessionPickerSelect.appendChild(opt);
    });
  }

  renderSessionHistoryList() {
    if (!this.dom.sessionHistoryList) return;
    this.dom.sessionHistoryList.innerHTML = "";

    if (!this._availableSessions || this._availableSessions.length === 0) {
      this.dom.sessionHistoryList.innerHTML = `<div class="chart-empty-state"><p>Historie relací je prázdná.</p></div>`;
      return;
    }

    this._availableSessions.forEach((s) => {
      const item = document.createElement("div");
      item.className = "session-item";
      const sid = s.sessionId || s.id;
      item.dataset.sessionId = sid;
      if (sid === this._selectedSessionId) {
        item.classList.add("active");
      }

      const dur = Math.max(0, Math.round(Number(s.durationSeconds ?? s.activeSeconds ?? s.duration ?? 0)));
      const words = Math.max(0, Math.round(Number(s.wordsRead ?? s.words_read ?? 0)));
      const calcAvg = dur >= 10 ? Math.round((words / dur) * 60) : 0;
      const avg = Math.round(Number(s.avgWpm ?? s.avg_wpm ?? s.wpm ?? calcAvg));

      const durationStr = ReadingTracker.formatDurationDetailed(dur);
      const wordsStr = `${words.toLocaleString("cs-CZ")} slov`;
      const speedStr = `${avg} WPM`;

      let dateFormatted = "";
      if (s.isLive) {
        dateFormatted = "Právě probíhající relace";
      } else {
        const d = new Date(s.startTime || s.start_time || s.timestamp || Date.now());
        dateFormatted = `${d.toLocaleDateString("cs-CZ", { day: "numeric", month: "numeric", year: "numeric" })} v ${d.toLocaleTimeString("cs-CZ", { hour: "2-digit", minute: "2-digit" })}`;
      }

      const bookTitle = s.bookTitle || s.book_title || "Elektronická kniha";

      const deleteBtnHtml = !s.isLive ? `
          <button type="button" class="btn-delete-session" title="Smazat čtecí relaci" data-session-id="${sid}" aria-label="Smazat čtecí relaci">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <path d="M3 6h18M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path>
              <line x1="10" y1="11" x2="10" y2="17"></line>
              <line x1="14" y1="11" x2="14" y2="17"></line>
            </svg>
          </button>` : "";

      item.innerHTML = `
        <div class="session-item-left">
          <div class="session-item-date">${dateFormatted}</div>
          <div class="session-item-meta">${bookTitle}</div>
        </div>
        <div class="session-item-right">
          <span class="session-badge-tag ${s.isLive ? "tag-live" : ""}">${durationStr}</span>
          <span class="session-badge-tag">${wordsStr}</span>
          <span class="session-badge-tag" style="color: var(--color-primary);">${speedStr}</span>
          ${deleteBtnHtml}
        </div>
      `;

      item.addEventListener("click", () => {
        this.selectSession(sid);
      });

      if (!s.isLive) {
        const deleteBtn = item.querySelector(".btn-delete-session");
        if (deleteBtn) {
          deleteBtn.addEventListener("click", async (e) => {
            e.stopPropagation();
            e.preventDefault();
            if (!window.confirm("Opravdu si přejete smazat tuto čtecí relaci? Statistiky budou automaticky přepočítány.")) return;
            const targetId = String(deleteBtn.getAttribute("data-session-id") || sid || s.sessionId || s.id || "").trim();
            if (!targetId) return;

            deleteBtn.disabled = true;

            try {
              await storage.deleteReadingSession(targetId);
            } catch (err) {
              console.warn("[app] Chyba při mazání relace z úložiště:", err);
            }

            if (supabaseSync && typeof supabaseSync.deleteReadingSession === "function") {
              try {
                await supabaseSync.deleteReadingSession(targetId);
              } catch (cloudErr) {
                console.warn("[app] Chyba při mazání relace ze Supabase:", cloudErr);
              }
            }

            if (this._selectedSessionId === targetId || String(this._selectedSessionId) === String(targetId)) {
              this._selectedSessionId = null;
            }

            if (Array.isArray(this._availableSessions)) {
              this._availableSessions = this._availableSessions.filter(sess => {
                const sId = sess.sessionId || sess.id;
                return sId !== targetId && String(sId) !== String(targetId);
              });
            }

            await this.refreshStatsUI();
            this.showToast("Čtecí relace byla smazána a statistiky přepočteny.", "success");
          });
        }
      }

      this.dom.sessionHistoryList.appendChild(item);
    });
  }

  selectSession(sessionId) {
    if (!this._availableSessions) return;
    const session = this._availableSessions.find(s => (s.sessionId === sessionId || s.id === sessionId) && s.is_deleted !== true && s.is_deleted !== "true");
    if (!session) {
      this.renderEmptySessionTimeline();
      return;
    }

    const sid = session.sessionId || session.id;
    this._selectedSessionId = sid;

    if (this.dom.sessionPickerSelect && this.dom.sessionPickerSelect.value !== sid) {
      this.dom.sessionPickerSelect.value = sid;
    }

    if (this.dom.sessionHistoryList) {
      const items = this.dom.sessionHistoryList.querySelectorAll(".session-item");
      items.forEach(el => {
        el.classList.toggle("active", el.dataset.sessionId === sid);
      });
    }

    const durationSec = Math.max(0, Number(session.durationSeconds ?? session.activeSeconds ?? session.duration ?? 0));
    const wordsRead = Math.max(0, Number(session.wordsRead ?? session.words_read ?? 0));
    const calcAvg = durationSec >= 10 ? Math.round((wordsRead / durationSec) * 60) : 0;
    const avgWpm = (session.avgWpm !== undefined && session.avgWpm !== null)
      ? Math.round(session.avgWpm)
      : ((session.avg_wpm !== undefined && session.avg_wpm !== null) ? Math.round(session.avg_wpm) : calcAvg);
    const samples = Array.isArray(session.intra_session_samples || session.intraSessionSamples || session.timelineSamples) 
      ? (session.intra_session_samples || session.intraSessionSamples || session.timelineSamples) 
      : [];
    const speeds = samples.map(s => Number(s.wpm ?? s.instantaneousWpm) || 0).filter(w => w > 0);
    let peakWpm = speeds.length > 0 ? Math.max(...speeds) : avgWpm;
    if (peakWpm < avgWpm && avgWpm > 0) {
      peakWpm = avgWpm;
    }

    if (this.dom.sessionBadgeDuration) {
      this.dom.sessionBadgeDuration.textContent = ReadingTracker.formatDurationDetailed(durationSec);
    }
    if (this.dom.sessionBadgePeakWpm) {
      this.dom.sessionBadgePeakWpm.textContent = `${peakWpm} WPM`;
    }
    if (this.dom.sessionBadgeAvgWpm) {
      this.dom.sessionBadgeAvgWpm.textContent = `${avgWpm} WPM`;
    }
    if (this.dom.sessionBadgeWords) {
      this.dom.sessionBadgeWords.textContent = wordsRead.toLocaleString("cs-CZ");
    }

    if (this.dom.sessionTimelineChartContainer) {
      try {
        StatsCharts.renderSessionTimelineChart(this.dom.sessionTimelineChartContainer, session);
      } catch (err) {
        console.error("[app] Chyba při vykreslení grafu časové osy relace:", err);
      }
    }
  }

  renderEmptySessionTimeline() {
    if (this.dom.sessionBadgeDuration) this.dom.sessionBadgeDuration.textContent = "0 s";
    if (this.dom.sessionBadgePeakWpm) this.dom.sessionBadgePeakWpm.textContent = "0 WPM";
    if (this.dom.sessionBadgeAvgWpm) this.dom.sessionBadgeAvgWpm.textContent = "0 WPM";
    if (this.dom.sessionBadgeWords) this.dom.sessionBadgeWords.textContent = "0";

    if (this.dom.sessionTimelineChartContainer) {
      this.dom.sessionTimelineChartContainer.innerHTML = `
        <div class="chart-empty-state">
          <p>Zatím nebyly zaznamenány žádné čtecí relace.</p>
          <span>Přečtěte alespoň pár stran knihy a graf se automaticky naplní.</span>
        </div>
      `;
    }
  }

  closeStatsModal() {
    if (this.dom.statsModal) this.dom.statsModal.classList.remove("open");
  }

  // --- AUTENTIZACE, ÚČET A CLOUD KVÓTA ---

  isAuthenticatedSession() {
    return Boolean(getCurrentUser() && getAccessToken());
  }

  bindAuthEvents() {
    if (this.dom.btnAccountMenu) {
      this.dom.btnAccountMenu.addEventListener("click", (e) => {
        e.stopPropagation();
        this.toggleAccountPopover();
      });
    }

    if (this.dom.btnAccountChangePassword) {
      this.dom.btnAccountChangePassword.addEventListener("click", (e) => {
        e.stopPropagation();
        this.closeAccountPopover();
        this.openPasswordModal("change");
      });
    }

    if (this.dom.btnAccountSignOut) {
      this.dom.btnAccountSignOut.addEventListener("click", (e) => {
        e.stopPropagation();
        this.handleSignOut();
      });
    }

    document.addEventListener("click", (e) => {
      if (!this.dom.accountPopover || this.dom.accountPopover.classList.contains("is-hidden")) return;
      if (this.dom.accountMenuWrapper && !this.dom.accountMenuWrapper.contains(e.target)) {
        this.closeAccountPopover();
      }
    });

    if (this.dom.authLoginForm) {
      this.dom.authLoginForm.addEventListener("submit", (e) => this.handleLoginSubmit(e));
    }

    if (this.dom.authPasswordForm) {
      this.dom.authPasswordForm.addEventListener("submit", (e) => this.handlePasswordSubmit(e));
    }

    if (this.dom.btnClosePasswordModal) {
      this.dom.btnClosePasswordModal.addEventListener("click", () => this.closePasswordModal());
    }

    if (this.dom.btnCancelPasswordModal) {
      this.dom.btnCancelPasswordModal.addEventListener("click", () => this.closePasswordModal());
    }

    if (this.dom.authPasswordModal) {
      this.dom.authPasswordModal.addEventListener("click", (e) => {
        if (e.target === this.dom.authPasswordModal && !this._isPasswordOnboarding) {
          this.closePasswordModal();
        }
      });
    }

    // Přepínání viditelnosti hesla v přihlašovacím a heslovém modálu
    document.querySelectorAll("[data-toggle-password]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const targetId = btn.getAttribute("data-toggle-password");
        const input = targetId ? document.getElementById(targetId) : null;
        if (!input) return;
        const willShow = input.type === "password";
        input.type = willShow ? "text" : "password";
        btn.setAttribute("aria-pressed", willShow ? "true" : "false");
        btn.setAttribute("aria-label", willShow ? "Skrýt heslo" : "Zobrazit heslo");
        const eyeOpen = btn.querySelector(".icon-eye-open");
        const eyeClosed = btn.querySelector(".icon-eye-closed");
        if (eyeOpen) eyeOpen.classList.toggle("is-hidden", willShow);
        if (eyeClosed) eyeClosed.classList.toggle("is-hidden", !willShow);
      });
    });

    window.addEventListener("online", () => {
      const user = getCurrentUser();
      if (user) {
        this._isOfflinePersistedReading = false;
        this.refreshAccountQuota();
      }
    });
  }

  /**
   * Resetuje veškerý stav aplikace v paměti a UI (zavře rozečtenou knihu bez zápisu,
   * vyčistí knihovnu a statistiky), aby nedošlo k úniku dat předchozího uživatele.
   */
  resetUserAppState() {
    if (this._saveLocalProgressTimer) {
      clearTimeout(this._saveLocalProgressTimer);
      this._saveLocalProgressTimer = null;
    }
    if (this.saveProgressTimer) {
      clearTimeout(this.saveProgressTimer);
      this.saveProgressTimer = null;
    }
    if (this._saveProgressTimer) {
      clearTimeout(this._saveProgressTimer);
      this._saveProgressTimer = null;
    }
    if (this._supabaseSyncTimer) {
      clearTimeout(this._supabaseSyncTimer);
      this._supabaseSyncTimer = null;
    }
    if (this._paginationMeasureTimer) {
      clearTimeout(this._paginationMeasureTimer);
      this._paginationMeasureTimer = null;
    }
    if (this._searchHighlightTimer) {
      clearTimeout(this._searchHighlightTimer);
      this._searchHighlightTimer = null;
    }

    if (typeof tracker !== "undefined") {
      if (tracker.timerInterval) {
        clearInterval(tracker.timerInterval);
        tracker.timerInterval = null;
      }
      tracker.currentBookId = null;
      tracker.currentBookTitle = "";
      tracker.currentSessionId = null;
      tracker.sessionStartTime = null;
      tracker.sessionStartTimestamp = null;
      tracker.isActive = false;
      tracker.isIdle = false;
      tracker.activeTimeMs = 0;
      tracker.sessionWordsRead = 0;
      tracker.sessionDailySecondsCommitted = 0;
      tracker.validReadingTimeMs = 0;
      tracker.validWordsRead = 0;
      tracker.currentReadingBlockId = null;
      tracker.currentPageKey = null;
      tracker.wordsCreditedOnCurrentPage = 0;
      tracker.blockVisibleWords = 0;
      tracker.currentPageVisibleWords = 0;
      tracker.blockDirectWordsAttributed = 0;
      tracker.blockInterimWordsAttributed = 0;
      tracker.unreconciledRulerWords = 0;
      tracker._isInitialBlockPending = false;
      tracker.creditedBlocks = new Set();
      tracker.creditedLines = new Set();
      tracker.creditedWords = new Set();
      tracker.committedPageKeys = tracker.creditedBlocks;
      tracker.chapterHighWaterScroll = new Map();
      tracker.highWaterMark = null;
      tracker._bookCreditedBlocks?.clear?.();
      tracker._bookCreditedLines?.clear?.();
      tracker._bookCreditedWords?.clear?.();
      tracker._bookChapterScroll?.clear?.();
      tracker._bookHighWaterMarks?.clear?.();
      tracker.intra_session_samples = [];
      tracker.timelineSamples = tracker.intra_session_samples;
      tracker.intraSessionSamples = tracker.intra_session_samples;
      tracker.activeProgressHistory = [];
    }

    if (this.currentParser) {
      try { this.currentParser.destroy(); } catch (_) {}
      this.currentParser = null;
    }
    if (this.pdfLoader) {
      try { this.pdfLoader.destroy(); } catch (_) {}
      this.pdfLoader = null;
    }

    this.currentBook = null;
    this.currentChapterIndex = 0;
    this.currentPageIndex = 0;
    this.totalPagesInChapter = 1;
    this.bookPagination = null;
    this.bookWordCounts = null;
    this._measuredChapterPages?.clear?.();
    this._calibratedWordsPerPage = null;
    this._fullPaginationMeasured = false;
    this._chapterDataCache?.clear?.();
    this._bionicChapterCache?.clear?.();
    this._chapterTextIndexCache?.clear?.();
    this.searchIndexCache?.clear?.();
    this._currentEpubAnchor = null;
    this._pendingReflowAnchor = null;
    this._downloadingBookIds?.clear?.();
    this._isOpeningBook = false;
    this._isRestoringPosition = false;
    this._isLoadingChapter = false;
    this._libraryNeedsRefresh = false;
    this._statsNeedRefresh = false;
    this.isPdfMode = false;
    this.isImageOnlyPdf = false;

    this.closeAccountPopover();
    this.closeDrawer("toc");
    this.closeDrawer("settings");
    this.closeDrawer("search");
    this.closeStatsModal();
    this.closeFloatingDock();

    if (this.dom.readerContent) this.dom.readerContent.innerHTML = "";
    if (this.dom.tocList) this.dom.tocList.innerHTML = "";
    if (this.dom.bookmarksList) this.dom.bookmarksList.innerHTML = "";
    if (this.dom.bookmarksCountBadge) this.dom.bookmarksCountBadge.textContent = "0";
    if (this.dom.searchResultsList) this.dom.searchResultsList.innerHTML = "";
    if (this.dom.searchResultsInfo) this.dom.searchResultsInfo.textContent = "";
    if (this.dom.inputBookSearch) this.dom.inputBookSearch.value = "";
    if (this.dom.bookTitleEl) this.dom.bookTitleEl.textContent = "";
    if (this.dom.chapterTitleEl) this.dom.chapterTitleEl.textContent = "";

    document.body.classList.remove("immersive-reading", "in-reader-view", "reader-chrome-hidden", "is-pdf-mode");
    if (this.dom.readerContent) this.dom.readerContent.classList.remove("is-pdf-mode");
    if (this.dom.viewReader) this.dom.viewReader.classList.add("is-hidden");
    if (this.dom.viewLibrary) this.dom.viewLibrary.classList.remove("is-hidden");

    if (this.ruler) {
      this.ruler.resetSessionTracking();
      this.ruler.setEnabled(false);
      this.ruler.setPdfMode(false);
    }
    this.setImageOnlyPdf(false);
    this.setPdfRulerUIVisibility(false);

    // Vyčistit knihovnu v UI
    this.renderBookGrid([]);

    // Vyčistit statistiky v paměti a UI
    this._lastStats = null;
    this._availableSessions = [];
    this._selectedSessionId = null;
    this._dailyChartWeekOffset = 0;
    this._wpmChartBatchOffset = 0;
    if (this.dom.statTotalTime) this.dom.statTotalTime.textContent = "0 s";
    if (this.dom.statAvgWpm) this.dom.statAvgWpm.textContent = "0 WPM";
    if (this.dom.statTotalWords) this.dom.statTotalWords.textContent = "0";
    if (this.dom.statStreak) this.dom.statStreak.textContent = "0 dní";
    if (this.dom.dailyChartContainer) this.dom.dailyChartContainer.innerHTML = "";
    if (this.dom.wpmChartContainer) this.dom.wpmChartContainer.innerHTML = "";
    if (this.dom.sessionCountBadge) this.dom.sessionCountBadge.textContent = "0";
    this.renderSessionPickerOptions();
    this.renderSessionHistoryList();
    this.renderEmptySessionTimeline();

    this._initialSyncTriggeredForUserId = null;
    this._hasCompletedAuthSync = false;
    this._authSyncStarted = false;
    this._syncOwnerUserId = null;
    this._lastQuotaStatus = null;
  }

  handleAuthStateChange(event, session) {
    const user = session?.user ?? null;
    this.updateAccountUI(user);

    if (user) {
      this._isOfflinePersistedReading = false;
      if (this._syncOwnerUserId !== user.id) {
        this._hasCompletedAuthSync = false;
        this._authSyncStarted = false;
        this._syncOwnerUserId = user.id;
        this.updateSyncUI(navigator.onLine ? "idle" : "offline");
      }

      if (isPasswordSetupPending() || this._isPasswordOnboarding) {
        setAuthVisibilityState("unauthenticated");
        return;
      }

      setAuthVisibilityState("authenticated");
      this.closeLoginModal();

      if (this._isAppReady && (event === "SIGNED_IN" || event === "TOKEN_REFRESHED")) {
        if (navigator.onLine) {
          this.refreshAccountQuota();
          if (this._initialSyncTriggeredForUserId !== user.id) {
            this.triggerInitialCloudSync();
          }
        }
      }
      return;
    }

    const canReadOffline = Boolean(!navigator.onLine && hasOfflinePersistedSession());
    if (canReadOffline) {
      this._isOfflinePersistedReading = true;
      setAuthVisibilityState("authenticated");
      return;
    }

    this._isOfflinePersistedReading = false;
    this.closePasswordModal(true);
    this.resetUserAppState();
    this.updateSyncUI(navigator.onLine ? "idle" : "offline");
    setAuthVisibilityState("unauthenticated");
    this.openLoginModal();
  }

  async triggerInitialCloudSync(initialBooks = null) {
    const user = getCurrentUser();
    if (!user || !supabaseSync || typeof supabaseSync.isOnline !== "function" || !supabaseSync.isOnline()) {
      return;
    }
    await ensureActiveUserIsolation(getCurrentSession() || user);
    if (this._initialSyncTriggeredForUserId === user.id) return;
    this._initialSyncTriggeredForUserId = user.id;

    try {
      const localBooks = Array.isArray(initialBooks) ? initialBooks : await storage.getAllBooks().catch(() => []);
      const res = await this.syncWithCloud(false);
      const s = res?.stats;
      if (s && ((localBooks.length === 0 && (s.metadataSynced > 0 || s.downloaded > 0)) || s.coversDownloaded > 0 || s.deletedFromCloud > 0)) {
        await this.renderLibrary();
      }
    } catch (err) {
      console.warn("[LuminaApp] Chyba při úvodní synchronizaci po přihlášení:", err);
      this.updateSyncUI("idle");
    }
  }

  updateAccountUI(user) {
    const hasUser = Boolean(user);
    if (this.dom.accountMenuWrapper) {
      this.dom.accountMenuWrapper.classList.toggle("is-hidden", !hasUser);
    }

    if (!hasUser) {
      this.closeAccountPopover();
      if (this.dom.accountUserEmail) this.dom.accountUserEmail.textContent = "—";
      this.renderQuotaUI(null);
      return;
    }

    const email = user.email || "Přihlášený uživatel";
    if (this.dom.accountUserEmail) {
      this.dom.accountUserEmail.textContent = email;
    }
    if (this.dom.accountAvatarBadge) {
      const initial = email.trim().charAt(0).toUpperCase();
      if (initial && /[A-Z0-9\u00C0-\u017F]/i.test(initial)) {
        this.dom.accountAvatarBadge.textContent = initial;
      }
    }
    if (this.dom.accountBtnLabel) {
      this.dom.accountBtnLabel.textContent = "Účet";
    }
  }

  toggleAccountPopover(force) {
    if (!this.dom.accountPopover || !this.dom.btnAccountMenu) return;
    const isHidden = this.dom.accountPopover.classList.contains("is-hidden");
    const shouldOpen = force !== undefined ? Boolean(force) : isHidden;
    this.dom.accountPopover.classList.toggle("is-hidden", !shouldOpen);
    this.dom.btnAccountMenu.setAttribute("aria-expanded", shouldOpen ? "true" : "false");
    if (shouldOpen) {
      this.refreshAccountQuota();
    }
  }

  closeAccountPopover() {
    if (this.dom.accountPopover) {
      this.dom.accountPopover.classList.add("is-hidden");
    }
    if (this.dom.btnAccountMenu) {
      this.dom.btnAccountMenu.setAttribute("aria-expanded", "false");
    }
  }

  renderQuotaUI(quota) {
    const textEl = this.dom.accountQuotaText;
    const fillEl = this.dom.accountQuotaFill;
    const barEl = this.dom.accountQuotaBar;
    if (!textEl || !fillEl) return;

    if (!quota) {
      if (!navigator.onLine) {
        textEl.textContent = "Nedostupné (offline)";
      } else {
        textEl.textContent = "Načítám…";
      }
      fillEl.style.width = "0%";
      fillEl.classList.remove("is-warning", "is-danger");
      if (barEl) barEl.setAttribute("aria-valuenow", "0");
      return;
    }

    const bytesPerMb = 1024 * 1024;
    const usedBytes = Math.max(0, Number(quota.used_bytes) || 0);
    const maxBytes = Math.max(0, Number(quota.max_bytes) || 0);

    const usedMb = usedBytes / bytesPerMb;
    const maxMb = maxBytes / bytesPerMb;

    const usedFormatted = usedMb.toLocaleString("cs-CZ", {
      minimumFractionDigits: 1,
      maximumFractionDigits: 1
    });
    const maxFormatted = Number.isInteger(maxMb)
      ? String(maxMb)
      : maxMb.toLocaleString("cs-CZ", { minimumFractionDigits: 0, maximumFractionDigits: 1 });

    textEl.textContent = `${usedFormatted} MB / ${maxFormatted} MB`;

    const percent = maxBytes > 0 ? Math.min(100, Math.max(0, (usedBytes / maxBytes) * 100)) : 0;
    const roundedPercent = Math.round(percent);
    fillEl.style.width = `${percent.toFixed(1)}%`;
    fillEl.classList.toggle("is-warning", percent >= 80 && percent < 95);
    fillEl.classList.toggle("is-danger", percent >= 95);
    if (barEl) {
      barEl.setAttribute("aria-valuenow", String(roundedPercent));
    }
  }

  async refreshAccountQuota() {
    if (!this.isAuthenticatedSession()) return null;

    if (this._lastQuotaStatus) {
      this.renderQuotaUI(this._lastQuotaStatus);
    } else if (this.dom.accountQuotaText) {
      this.dom.accountQuotaText.textContent = navigator.onLine ? "Načítám…" : "Nedostupné (offline)";
    }

    if (!navigator.onLine) {
      if (!this._lastQuotaStatus) {
        this.renderQuotaUI(null);
      }
      return this._lastQuotaStatus;
    }

    const quota = await fetchQuotaStatus();
    if (quota) {
      this._lastQuotaStatus = quota;
      this.renderQuotaUI(quota);
    } else if (!this._lastQuotaStatus && this.dom.accountQuotaText) {
      this.dom.accountQuotaText.textContent = "Nedostupné";
    }
    return quota;
  }

  setAuthError(el, message) {
    if (!el) return;
    if (!message) {
      el.textContent = "";
      el.classList.add("is-hidden");
    } else {
      el.textContent = message;
      el.classList.remove("is-hidden");
    }
  }

  openLoginModal() {
    setAuthVisibilityState("unauthenticated");
    this.setAuthError(this.dom.authLoginError, "");
    if (this.dom.authLoginEmail && !this._isPasswordOnboarding) {
      requestAnimationFrame(() => {
        try { this.dom.authLoginEmail.focus(); } catch (_) {}
      });
    }
  }

  closeLoginModal() {
    if (this.dom.authScreen) {
      this.dom.authScreen.classList.remove("is-password-modal-open");
    }
    this.setAuthError(this.dom.authLoginError, "");
  }

  openPasswordModal(mode = "change") {
    if (!this.dom.authPasswordModal) return;
    const isOnboarding = mode === "invite" || mode === "recovery";
    this._isPasswordOnboarding = isOnboarding;

    if (this.dom.authScreen) {
      this.dom.authScreen.classList.toggle("is-password-modal-open", isOnboarding);
    }
    if (isOnboarding) {
      setAuthVisibilityState("unauthenticated");
    }

    if (this.dom.authPasswordTitle) {
      if (mode === "invite") {
        this.dom.authPasswordTitle.textContent = "Nastavení hesla";
      } else if (mode === "recovery") {
        this.dom.authPasswordTitle.textContent = "Obnovení hesla";
      } else {
        this.dom.authPasswordTitle.textContent = "Změna hesla";
      }
    }

    if (this.dom.authPasswordSubtitle) {
      if (mode === "invite") {
        this.dom.authPasswordSubtitle.textContent = "Vítejte v LuminaReader. Pro dokončení registrace si prosím nastavte vlastní heslo.";
      } else if (mode === "recovery") {
        this.dom.authPasswordSubtitle.textContent = "Zadejte nové heslo pro váš účet LuminaReader.";
      } else {
        this.dom.authPasswordSubtitle.textContent = "Zadejte nové heslo (minimálně 6 znaků).";
      }
    }

    if (this.dom.btnClosePasswordModal) {
      this.dom.btnClosePasswordModal.classList.toggle("is-hidden", isOnboarding);
    }
    if (this.dom.btnCancelPasswordModal) {
      this.dom.btnCancelPasswordModal.classList.toggle("is-hidden", isOnboarding);
    }

    if (this.dom.authNewPassword) this.dom.authNewPassword.value = "";
    if (this.dom.authConfirmPassword) this.dom.authConfirmPassword.value = "";
    this.setAuthError(this.dom.authPasswordError, "");

    this.dom.authPasswordModal.classList.add("open");
    if (this.dom.authNewPassword) {
      requestAnimationFrame(() => {
        try { this.dom.authNewPassword.focus(); } catch (_) {}
      });
    }
  }

  closePasswordModal(force = false) {
    if (!this.dom.authPasswordModal) return;
    if (this._isPasswordOnboarding && !force) return;
    this._isPasswordOnboarding = false;
    if (this.dom.authScreen) {
      this.dom.authScreen.classList.remove("is-password-modal-open");
    }
    this.dom.authPasswordModal.classList.remove("open");
    if (this.dom.authNewPassword) this.dom.authNewPassword.value = "";
    if (this.dom.authConfirmPassword) this.dom.authConfirmPassword.value = "";
    this.setAuthError(this.dom.authPasswordError, "");
  }

  async handleLoginSubmit(e) {
    e.preventDefault();
    const email = (this.dom.authLoginEmail?.value || "").trim();
    const password = this.dom.authLoginPassword?.value || "";

    this.setAuthError(this.dom.authLoginError, "");

    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      this.setAuthError(this.dom.authLoginError, "Zadejte prosím platnou e-mailovou adresu.");
      this.dom.authLoginEmail?.focus();
      return;
    }

    if (!password) {
      this.setAuthError(this.dom.authLoginError, "Zadejte prosím heslo.");
      this.dom.authLoginPassword?.focus();
      return;
    }

    if (!isSupabaseReady()) {
      const initReason = getSupabaseInitError();
      console.error("[LuminaApp] Přihlášení nelze provést – Supabase klient není inicializován.", initReason || "");
      this.setAuthError(
        this.dom.authLoginError,
        translateAuthError({ code: "client_unavailable", message: initReason }, "login")
      );
      return;
    }

    const submitBtn = this.dom.authLoginSubmit;
    const submitLabel = submitBtn?.querySelector("span");
    if (submitBtn) submitBtn.disabled = true;
    if (submitLabel) submitLabel.textContent = "Přihlašuji…";

    try {
      const { data, error } = await signInWithEmail(email, password);
      if (error || !data?.session?.user) {
        console.error("[LuminaApp] Přihlášení selhalo:", {
          status: error?.status ?? null,
          code: error?.code ?? null,
          message: error?.message ?? "Chybí uživatelská relace."
        }, error);
        this.setAuthError(this.dom.authLoginError, translateAuthError(error, "login"));
        return;
      }

      if (this.dom.authLoginPassword) this.dom.authLoginPassword.value = "";
      this._hasCompletedAuthSync = false;
      this._authSyncStarted = false;
      this._syncOwnerUserId = data.session.user.id;
      this.updateSyncUI(navigator.onLine ? "idle" : "offline");
      this.updateAccountUI(data.session.user);
      setAuthVisibilityState("authenticated");
      this.closeLoginModal();
      this.showToast("Přihlášení proběhlo úspěšně.", "success");

      if (navigator.onLine) {
        this.refreshAccountQuota();
        this.triggerInitialCloudSync();
      }
    } catch (err) {
      console.error("[LuminaApp] Neočekávaná chyba při přihlášení:", {
        status: err?.status ?? null,
        code: err?.code ?? null,
        message: err?.message ?? String(err)
      }, err);
      this.setAuthError(this.dom.authLoginError, translateAuthError(err, "login"));
    } finally {
      if (submitBtn) submitBtn.disabled = false;
      if (submitLabel) submitLabel.textContent = "Přihlásit se";
    }
  }

  async handlePasswordSubmit(e) {
    e.preventDefault();
    const newPassword = this.dom.authNewPassword?.value || "";
    const confirmPassword = this.dom.authConfirmPassword?.value || "";

    this.setAuthError(this.dom.authPasswordError, "");

    if (newPassword.length < 6) {
      this.setAuthError(this.dom.authPasswordError, "Heslo musí mít alespoň 6 znaků.");
      this.dom.authNewPassword?.focus();
      return;
    }

    if (newPassword !== confirmPassword) {
      this.setAuthError(this.dom.authPasswordError, "Zadaná hesla se neshodují.");
      this.dom.authConfirmPassword?.focus();
      return;
    }

    if (!isSupabaseReady()) {
      const initReason = getSupabaseInitError();
      console.error("[LuminaApp] Změnu hesla nelze provést – Supabase klient není inicializován.", initReason || "");
      this.setAuthError(
        this.dom.authPasswordError,
        translateAuthError({ code: "client_unavailable", message: initReason }, "password")
      );
      return;
    }

    const submitBtn = this.dom.authPasswordSubmit;
    const submitLabel = submitBtn?.querySelector("span");
    const wasOnboarding = this._isPasswordOnboarding;
    if (submitBtn) submitBtn.disabled = true;
    if (submitLabel) submitLabel.textContent = "Ukládám…";

    try {
      const { error } = await updatePassword(newPassword);
      if (error) {
        console.error("[LuminaApp] Změna hesla selhala:", {
          status: error?.status ?? null,
          code: error?.code ?? null,
          message: error?.message ?? String(error)
        }, error);
        this.setAuthError(this.dom.authPasswordError, translateAuthError(error, "password"));
        return;
      }

      this.closePasswordModal(true);
      if (wasOnboarding) {
        const user = getCurrentUser();
        this.updateAccountUI(user);
        this._hasCompletedAuthSync = false;
        this._authSyncStarted = false;
        this._syncOwnerUserId = user?.id || null;
        this.updateSyncUI(navigator.onLine ? "idle" : "offline");
        setAuthVisibilityState("authenticated");
        this.closeLoginModal();
        if (user && navigator.onLine) {
          this.refreshAccountQuota();
          this.triggerInitialCloudSync();
        }
      }
      this.showToast(
        wasOnboarding ? "Heslo bylo úspěšně nastaveno." : "Heslo bylo úspěšně změněno.",
        "success"
      );
    } catch (err) {
      console.error("[LuminaApp] Neočekávaná chyba při změně hesla:", {
        status: err?.status ?? null,
        code: err?.code ?? null,
        message: err?.message ?? String(err)
      }, err);
      this.setAuthError(this.dom.authPasswordError, translateAuthError(err, "password"));
    } finally {
      if (submitBtn) submitBtn.disabled = false;
      if (submitLabel) submitLabel.textContent = "Uložit heslo";
    }
  }

  async handleSignOut() {
    this.closeAccountPopover();

    // Pokud je otevřená čtečka, nejprve zařadíme poslední postup do fronty a ukončíme měření relace před odhlášením
    if (this.dom.viewReader && !this.dom.viewReader.classList.contains("is-hidden") && this.currentBook) {
      try {
        this.saveProgress(true);
      } catch (_) {}
    }
    if (typeof tracker !== "undefined" && tracker.currentBookId) {
      try {
        await Promise.race([
          tracker.flushSession().catch(() => {}),
          new Promise((resolve) => setTimeout(resolve, 1500))
        ]);
      } catch (_) {}
      if (tracker.timerInterval) {
        clearInterval(tracker.timerInterval);
        tracker.timerInterval = null;
      }
      tracker.currentBookId = null;
    }

    const { error } = await signOut();
    if (error && navigator.onLine) {
      this.showToast("Odhlášení se nezdařilo. Zkuste to prosím znovu.", "error");
      return;
    }

    this._isOfflinePersistedReading = false;
    this.closePasswordModal(true);
    this.resetUserAppState();
    this.updateSyncUI(navigator.onLine ? "idle" : "offline");
    this.updateAccountUI(null);
    setAuthVisibilityState("unauthenticated");
    this.openLoginModal();
    this.showToast("Byli jste odhlášeni.", "info");
  }

  showToast(message, type = "info", durationMs = 3200) {
    const toast = this.dom.toast;
    if (!toast) return;
    if (this._toastTimer) {
      clearTimeout(this._toastTimer);
      this._toastTimer = null;
    }
    toast.textContent = message;
    toast.className = `toast toast-${type} is-visible`;
    this._toastTimer = setTimeout(() => {
      toast.classList.remove("is-visible");
      this._toastTimer = null;
    }, durationMs);
  }

  isCenterTap(clientX, clientY) {
    const w = window.innerWidth;
    const h = window.innerHeight;
    if (clientY < 65 || clientY > h - 70) return false;
    return clientX >= w * 0.20 && clientX <= w * 0.80;
  }

  toggleReaderChrome(force) {
    const isHidden = document.body.classList.contains("reader-chrome-hidden");
    const willHide = (force !== undefined) ? !force : !isHidden;
    document.body.classList.toggle("reader-chrome-hidden", willHide);
    if (this.isPdfMode && this.pdfLoader && !this.isVerticalReadingMode() && !this.dom.viewReader?.classList.contains("is-hidden")) {
      requestAnimationFrame(() => {
        this.schedulePdfViewportRelayout({ immediate: true });
      });
    }
  }

  getPaginationLayoutKey() {
    const stageRect = this.dom.pagedStage?.getBoundingClientRect?.();
    const vpRect = this.dom.pagedViewport?.getBoundingClientRect?.();
    const w = Math.round(stageRect?.width || 0);
    const h = Math.round((this.isVerticalReadingMode() ? vpRect?.height : stageRect?.height) || 0);
    const s = this.settings || {};
    const cols = typeof this.resolveEffectiveColumnCount === "function" ? this.resolveEffectiveColumnCount() : 1;
    const mode = this.isVerticalReadingMode() ? "v" : "h";
    return `${mode}:${cols}:${w}x${h}:f${s.fontFamily}:s${s.fontSize}:lh${s.lineHeight}:ls${s.letterSpacing}:ws${s.wordSpacing}:m${s.marginPercent}:ta${s.textAlign}:b${s.fastReading ? 1 : 0}`;
  }

  tryRestoreCachedPagination(bookId) {
    if (!bookId || this.isPdfMode || !this.currentParser) return false;
    try {
      const raw = localStorage.getItem("luminareader_pagination_cache");
      if (!raw) return false;
      const cache = JSON.parse(raw);
      const entry = cache?.[bookId];
      const spineLen = this.currentParser.spine?.length || 0;
      if (!entry || !Array.isArray(entry.pages) || entry.pages.length !== spineLen) return false;
      if (entry.key !== this.getPaginationLayoutKey()) return false;
      if (!this._measuredChapterPages) this._measuredChapterPages = new Map();
      this._measuredChapterPages.clear();
      for (let i = 0; i < entry.pages.length; i++) {
        this._measuredChapterPages.set(i, Math.max(1, Number(entry.pages[i]) || 1));
      }
      this._fullPaginationMeasured = true;
      return true;
    } catch (e) {
      return false;
    }
  }

  saveCachedPagination(bookId) {
    if (!bookId || this.isPdfMode || !this.currentParser || !this._fullPaginationMeasured) return;
    try {
      const spineLen = this.currentParser.spine?.length || 0;
      if (spineLen <= 0) return;
      const pages = [];
      for (let i = 0; i < spineLen; i++) {
        const val = this._measuredChapterPages?.get(i);
        if (typeof val !== "number" || val < 1) return;
        pages.push(val);
      }
      let cache = {};
      const raw = localStorage.getItem("luminareader_pagination_cache");
      if (raw) {
        try { cache = JSON.parse(raw) || {}; } catch (e) { cache = {}; }
      }
      cache[bookId] = {
        key: this.getPaginationLayoutKey(),
        pages,
        ts: Date.now()
      };
      // Ponechat max 10 posledních knih v cache
      const keys = Object.keys(cache);
      if (keys.length > 10) {
        keys.sort((a, b) => (cache[a]?.ts || 0) - (cache[b]?.ts || 0));
        while (keys.length > 10) {
          delete cache[keys.shift()];
        }
      }
      localStorage.setItem("luminareader_pagination_cache", JSON.stringify(cache));
    } catch (e) {}
  }

  invalidateMeasuredPagination(skipSchedule = false) {
    if (this._measuredChapterPages) {
      this._measuredChapterPages.clear();
    } else {
      this._measuredChapterPages = new Map();
    }
    this._calibratedWordsPerPage = null;
    this._fullPaginationMeasured = false;
    this._paginationMeasureEpoch = (this._paginationMeasureEpoch || 0) + 1;
    if (!skipSchedule) {
      this.scheduleFullBookPaginationMeasurement();
    }
  }

  scheduleFullBookPaginationMeasurement(delayMs = 160, retryCount = 0) {
    if (this._paginationMeasureTimer) {
      clearTimeout(this._paginationMeasureTimer);
      this._paginationMeasureTimer = null;
    }
    if (this.isPdfMode || !this.currentParser || !this.currentBook) return;
    const epoch = this._paginationMeasureEpoch || 0;
    this._paginationMeasureTimer = setTimeout(() => {
      this._paginationMeasureTimer = null;
      if ((this._paginationMeasureEpoch || 0) !== epoch || this.isPdfMode || !this.currentParser) return;
      if (this._isOpeningBook || this._isLoadingChapter || this.dom.viewReader?.classList.contains("is-hidden")) {
        if (retryCount < 30) {
          this.scheduleFullBookPaginationMeasurement(150, retryCount + 1);
        }
        return;
      }
      this.measureAllChaptersPagination(epoch);
    }, delayMs);
  }

  async measureAllChaptersPagination(epoch) {
    if (this.isPdfMode || !this.currentParser || !this.currentBook) return;
    if ((this._paginationMeasureEpoch || 0) !== epoch) return;

    const spineLen = this.currentParser.spine?.length || 0;
    if (spineLen <= 1) {
      this._fullPaginationMeasured = true;
      return;
    }

    const stageEl = this.dom.pagedStage;
    const contentEl = this.dom.readerContent;
    if (!stageEl || !contentEl) return;

    const isVertical = this.isVerticalReadingMode();
    const stageRect = stageEl.getBoundingClientRect();
    const vp = this.dom.pagedViewport;
    const vpHeight = Math.max(1, vp?.clientHeight || window.innerHeight || 1);

    let stageWidth = stageRect.width;
    let stageHeight = stageRect.height;
    let exactStep = 0;
    let safetyThreshold = 30;

    if (!isVertical) {
      const stepInfo = this.getExactColumnStep();
      stageWidth = stepInfo.stageWidth;
      exactStep = stepInfo.exactStep;
      const gap = stepInfo.gap;
      if (stageWidth <= 0 || stageHeight <= 0 || exactStep <= 0) return;
      const isTwoCol = typeof this.resolveEffectiveColumnCount === "function" && this.resolveEffectiveColumnCount() === 2;
      const colWidth = isTwoCol ? Math.max(50, (stageWidth - gap) / 2) : stageWidth;
      safetyThreshold = Math.max(30, Math.min(gap + 20, colWidth * 0.35));
    } else if (stageWidth <= 0) {
      return;
    }

    const measureStage = document.createElement("div");
    measureStage.className = "paged-stage";
    measureStage.setAttribute("aria-hidden", "true");
    measureStage.style.cssText = isVertical
      ? `position: fixed !important; left: -99999px !important; top: 0 !important; visibility: hidden !important; pointer-events: none !important; z-index: -1 !important; width: ${stageWidth}px !important; max-width: ${stageWidth}px !important; height: auto !important; overflow: visible !important; contain: layout style !important;`
      : `position: fixed !important; left: -99999px !important; top: 0 !important; visibility: hidden !important; pointer-events: none !important; z-index: -1 !important; width: ${stageWidth}px !important; max-width: ${stageWidth}px !important; height: ${stageHeight}px !important; overflow: hidden !important; contain: layout style !important;`;

    const measureContent = document.createElement("article");
    const contentClasses = (contentEl.className || "reader-content paged-content")
      .split(/\s+/)
      .filter(c => c && c !== "is-chapter-loading")
      .join(" ");
    measureContent.className = contentClasses;
    measureContent.style.cssText = isVertical
      ? "height: auto !important; width: 100% !important; transition: none !important; transform: none !important;"
      : "transition: none !important; transform: none !important;";

    measureStage.appendChild(measureContent);
    document.body.appendChild(measureStage);

    const waitForOffscreenImages = async () => {
      const imgs = measureContent.querySelectorAll("img");
      if (!imgs || imgs.length === 0) return;
      const pending = [];
      imgs.forEach(img => {
        if (!img.complete) {
          pending.push(new Promise(resolve => {
            img.addEventListener("load", resolve, { once: true });
            img.addEventListener("error", resolve, { once: true });
          }));
        }
      });
      if (pending.length > 0) {
        await Promise.race([
          Promise.all(pending),
          new Promise(resolve => setTimeout(resolve, 200))
        ]);
      }
    };

    try {
      let sliceStart = performance.now();
      const isCancelled = () =>
        (this._paginationMeasureEpoch || 0) !== epoch ||
        this.isPdfMode ||
        !this.currentParser ||
        this.dom.viewReader?.classList.contains("is-hidden");

      for (let i = 0; i < spineLen; i++) {
        if (isCancelled()) return;
        if (this._measuredChapterPages?.has(i)) {
          continue;
        }

        try {
          const ch = await this.currentParser.loadChapter(i);
          if (isCancelled()) return;
          let html = ch.html || "";
          if (this.settings.fastReading) {
            html = this.toBionicReadingHtml(html, i);
          }

          if (isVertical) {
            measureContent.innerHTML = `<section class="epub-chapter-section">${html}</section>`;
          } else {
            measureContent.innerHTML = html;
          }

          await waitForOffscreenImages();
          if (isCancelled()) return;

          let pages = 1;
          if (isVertical) {
            const sec = measureContent.firstElementChild;
            const secHeight = Math.max(1, sec ? sec.offsetHeight : (measureContent.scrollHeight || 1));
            pages = Math.max(1, Math.ceil(secHeight / vpHeight));
          } else {
            const scrollWidth = measureContent.scrollWidth;
            if (scrollWidth > stageWidth + safetyThreshold) {
              pages = 1 + Math.ceil((scrollWidth - stageWidth - safetyThreshold) / exactStep);
            }
            while (pages > 1 && !this.hasVisibleContentOnPage(pages - 1, measureStage, measureContent)) {
              pages--;
            }
          }

          if (!this._measuredChapterPages) this._measuredChapterPages = new Map();
          this._measuredChapterPages.set(i, Math.max(1, pages));
        } catch (err) {
          // Kapitola se nepodařila změřit; fallback v recomputeGlobalPagination zůstane zachován
        }

        if (performance.now() - sliceStart > 10) {
          await new Promise(resolve => requestAnimationFrame(resolve));
          sliceStart = performance.now();
        }
      }

      if (isCancelled()) return;

      this._fullPaginationMeasured = true;
      this.recomputeGlobalPagination();
      this.saveCachedPagination(this.currentBook?.id);
      this.renderScrubberTicks();
      this.updatePageUI();
    } finally {
      measureStage.remove();
    }
  }

  recordMeasuredChapterPages(chapterIndex, pageCount, wordCount = 0) {
    if (this.isPdfMode || chapterIndex == null || chapterIndex < 0) return;
    const validPages = Math.max(1, pageCount || 1);
    if (!this._measuredChapterPages) this._measuredChapterPages = new Map();
    const prevMeasured = this._measuredChapterPages.get(chapterIndex);
    this._measuredChapterPages.set(chapterIndex, validPages);

    const wCount = wordCount || this.bookWordCounts?.chapterWords?.[chapterIndex] || 0;
    let calibratedNow = false;
    if (!this._fullPaginationMeasured && wCount >= 150 && validPages >= 2) {
      let sumW = 0;
      let sumP = 0;
      for (const [idx, pgs] of this._measuredChapterPages.entries()) {
        const cw = (idx === chapterIndex ? wCount : 0) || this.bookWordCounts?.chapterWords?.[idx] || 0;
        if (cw >= 150 && pgs >= 2) {
          sumW += cw;
          sumP += pgs;
        }
      }
      if (sumW > 0 && sumP > 0) {
        const nextCal = Math.max(50, Math.min(1200, Math.round(sumW / sumP)));
        if (nextCal !== this._calibratedWordsPerPage) {
          this._calibratedWordsPerPage = nextCal;
          calibratedNow = true;
        }
      }
    }

    if (
      calibratedNow ||
      prevMeasured !== validPages ||
      (this.bookPagination && this.bookPagination.chapterPageCounts?.[chapterIndex] !== validPages)
    ) {
      this.recomputeGlobalPagination();
      this.renderScrubberTicks();
    }
  }

  recomputeGlobalPagination() {
    if (this.isPdfMode) {
      const num = this.pdfLoader?.numPages || this.currentBook?.numPages || 1;
      this.bookPagination = {
        wordsPerPage: 260,
        chapterPageCounts: [num],
        chapterStarts: [1],
        totalBookPages: num
      };
      return;
    }

    if (!this.currentParser) {
      this.bookPagination = {
        wordsPerPage: 260,
        chapterPageCounts: [1],
        chapterStarts: [1],
        totalBookPages: 1
      };
      return;
    }

    const totalChapters = this.currentParser?.spine?.length || 1;
    const fontSize = this.settings.fontSize || 19;
    const lineHeight = this.settings.lineHeight || 1.6;
    const letterSpacing = this.settings.letterSpacing ?? 0.75;
    const wordSpacing = this.settings.wordSpacing ?? 2;
    const isTwoCol = document.documentElement.classList.contains("columns-2") ||
                     document.body.classList.contains("columns-2") ||
                     (typeof this.resolveEffectiveColumnCount === "function" && this.resolveEffectiveColumnCount() === 2);

    // Odhad hustoty slov podle skutečné plochy čtecího okna a typografie (případně zkalibrovaný dle změřené kapitoly)
    const stageRect = this.dom.pagedStage?.getBoundingClientRect?.();
    const vpRect = this.dom.pagedViewport?.getBoundingClientRect?.();
    const stageW = (stageRect && stageRect.width > 100) ? stageRect.width : Math.min(720, window.innerWidth * 0.8);
    const stageH = (!this.isVerticalReadingMode() && stageRect && stageRect.height > 100 && stageRect.height <= window.innerHeight)
      ? stageRect.height
      : ((vpRect && vpRect.height > 100) ? vpRect.height : Math.max(400, window.innerHeight - 140));

    const charW = fontSize * 0.50 + letterSpacing;
    const wordPxW = Math.max(20, charW * 5.8 + wordSpacing);
    const linePxH = Math.max(14, fontSize * lineHeight);
    const areaPerWord = Math.max(600, wordPxW * linePxH * 1.14);
    const effectiveArea = isTwoCol ? Math.max(10000, (stageW - 24) * stageH) : (stageW * stageH);

    let wordsPerPage = Math.round(effectiveArea / areaPerWord);
    if (this._calibratedWordsPerPage && this._calibratedWordsPerPage >= 50) {
      wordsPerPage = this._calibratedWordsPerPage;
    }
    wordsPerPage = Math.max(50, Math.min(1200, wordsPerPage));

    const hasWordCounts = !!(this.bookWordCounts && Array.isArray(this.bookWordCounts.chapterWords) && this.bookWordCounts.chapterWords.length > 0);
    const chapterPageCounts = [];
    const chapterStarts = [];
    let runningTotal = 0;

    for (let i = 0; i < totalChapters; i++) {
      let chPages = 1;
      const measured = this._measuredChapterPages?.get(i);
      if (typeof measured === "number" && measured >= 1) {
        chPages = measured;
      } else if (hasWordCounts) {
        const words = this.bookWordCounts.chapterWords[i] != null ? this.bookWordCounts.chapterWords[i] : 0;
        // Titulní strany, obálky, celostránkové ilustrace či kapitoly s minimem slov mají vždy min. 1 stranu
        if (words < 50) {
          chPages = 1;
        } else {
          chPages = Math.max(1, Math.round(words / wordsPerPage));
        }
      } else {
        chPages = (i === this.currentChapterIndex && this.totalPagesInChapter) ? this.totalPagesInChapter : 1;
      }

      chapterPageCounts.push(chPages);
      chapterStarts.push(runningTotal + 1);
      runningTotal += chPages;
    }

    const totalBookPages = Math.max(1, runningTotal);

    this.bookPagination = {
      wordsPerPage,
      chapterPageCounts,
      chapterStarts,
      totalBookPages
    };
  }

  getBookMetrics() {
    if (this.isPdfMode && this.pdfLoader) {
      const numPages = Math.max(1, this.pdfLoader.numPages || 1);
      const currPage = Math.max(1, Math.min(numPages, this.pdfLoader.currentPage || 1));
      return {
        currBookPage: currPage,
        totalBookPages: numPages,
        chapterStarts: [1],
        chapterPageCounts: [numPages],
        totalChapters: 1
      };
    }

    if (!this.bookPagination) {
      this.recomputeGlobalPagination();
    }
    const p = this.bookPagination;
    const totalChapters = this.currentParser?.spine?.length || 1;
    const chAllocated = p.chapterPageCounts[this.currentChapterIndex] || 1;
    const startPage = p.chapterStarts[this.currentChapterIndex] || 1;
    const totalPagesInCh = Math.max(1, this.totalPagesInChapter || 1);

    let currBookPage = startPage;
    if (totalPagesInCh > 1 && chAllocated > 1) {
      const fraction = this.currentPageIndex / (totalPagesInCh - 1);
      currBookPage = startPage + Math.round(fraction * (chAllocated - 1));
    } else {
      currBookPage = startPage + Math.min(this.currentPageIndex, chAllocated - 1);
    }
    currBookPage = Math.max(1, Math.min(p.totalBookPages, currBookPage));

    return {
      currBookPage,
      totalBookPages: p.totalBookPages,
      chapterStarts: p.chapterStarts,
      chapterPageCounts: p.chapterPageCounts,
      totalChapters
    };
  }

  resolveBookPage(targetBookPage) {
    if (this.isPdfMode && this.pdfLoader) {
      const numPages = Math.max(1, this.pdfLoader.numPages || 1);
      const clamped = Math.max(1, Math.min(numPages, Math.round(targetBookPage)));
      return {
        targetBookPage: clamped,
        chapterIndex: 0,
        pageInChapter: clamped - 1,
        pageRatio: numPages > 1 ? (clamped - 1) / (numPages - 1) : 0,
        chapterTitle: this.currentBook?.title || `Strana ${clamped}`,
        totalBookPages: numPages
      };
    }

    const metrics = this.getBookMetrics();
    const clamped = Math.max(1, Math.min(metrics.totalBookPages, Math.round(targetBookPage)));
    let chapterIndex = 0;
    let pageInChapter = 0;
    let pageRatio = 0;

    for (let i = metrics.chapterStarts.length - 1; i >= 0; i--) {
      if (clamped >= metrics.chapterStarts[i]) {
        chapterIndex = i;
        const startPage = metrics.chapterStarts[i];
        const chAllocated = metrics.chapterPageCounts[i] || 1;
        const offsetInAlloc = clamped - startPage;
        pageRatio = chAllocated > 1 ? (offsetInAlloc / (chAllocated - 1)) : 0;

        if (chapterIndex === this.currentChapterIndex && this.totalPagesInChapter > 1 && chAllocated > 1) {
          pageInChapter = Math.round(pageRatio * (this.totalPagesInChapter - 1));
        } else {
          pageInChapter = offsetInAlloc;
        }
        break;
      }
    }

    const chapterTitle = this.getChapterTitle(chapterIndex);

    return {
      targetBookPage: clamped,
      chapterIndex,
      pageInChapter,
      pageRatio,
      chapterTitle,
      totalBookPages: metrics.totalBookPages
    };
  }

  async goToBookPage(targetBookPage) {
    tracker.cancelCurrentPageDwell();
    if (this.isPdfMode && this.pdfLoader) {
      const resolved = this.resolveBookPage(targetBookPage);
      await this.pdfLoader.goToPage(resolved.targetBookPage);
      return;
    }

    const resolved = this.resolveBookPage(targetBookPage);
    if (this.isVerticalReadingMode()) {
      const vp = this.dom.pagedViewport;
      const targetSec = this.dom.readerContent?.querySelector(`.epub-chapter-section[data-chapter-index="${resolved.chapterIndex}"]`);
      if (targetSec && vp) {
        this.currentChapterIndex = resolved.chapterIndex;
        const maxSecScroll = Math.max(0, targetSec.offsetHeight - vp.clientHeight);
        vp.scrollTop = targetSec.offsetTop + Math.round(resolved.pageRatio * maxSecScroll);
        this.updatePageUI();
        this.saveProgress(true);
        return;
      }
      this.currentChapterIndex = resolved.chapterIndex;
      await this.loadCurrentChapter({ ratio: resolved.pageRatio, fallbackPage: resolved.pageInChapter });
      return;
    }

    if (resolved.chapterIndex === this.currentChapterIndex) {
      this.goToPage(resolved.pageInChapter, null, false, { isNavigationJump: true });
    } else {
      this.currentChapterIndex = resolved.chapterIndex;
      await this.loadCurrentChapter({ ratio: resolved.pageRatio, fallbackPage: resolved.pageInChapter });
    }
  }

  renderScrubberTicks() {
    const metrics = this.getBookMetrics();

    const buildTicks = (container, className) => {
      if (!container) return;
      container.innerHTML = "";
      if (metrics.totalChapters <= 1 || metrics.totalBookPages <= 1) return;

      // Při velkém počtu kapitol omezíme hustotu značek, aby dráha zůstala přehledná
      const maxTicks = 80;
      const step = metrics.totalChapters > maxTicks ? Math.ceil(metrics.totalChapters / maxTicks) : 1;
      const denom = Math.max(1, metrics.totalBookPages - 1);
      const frag = document.createDocumentFragment();
      for (let i = 1; i < metrics.totalChapters; i += step) {
        const startPage = metrics.chapterStarts[i];
        const percent = ((startPage - 1) / denom) * 100;
        if (percent > 1 && percent < 99) {
          const tick = document.createElement("div");
          tick.className = className;
          tick.style.left = `${percent.toFixed(2)}%`;
          frag.appendChild(tick);
        }
      }
      container.appendChild(frag);
    };

    buildTicks(this.dom.scrubberChapterTicks, "scrubber-tick");
    buildTicks(this.dom.pillScrubberChapterTicks, "pill-scrubber-tick");
  }

  updateScrubberUI(customPercent = null, customTooltip = null) {
    const metrics = this.getBookMetrics();
    const percent = customPercent !== null ? customPercent : (metrics.totalBookPages > 0 ? (metrics.currBookPage / metrics.totalBookPages) * 100 : 0);
    const clampedPercent = Math.max(0, Math.min(100, percent));

    if (this.dom.scrubberProgressFill) {
      this.dom.scrubberProgressFill.style.width = `${clampedPercent}%`;
    }
    if (this.dom.scrubberThumb) {
      this.dom.scrubberThumb.style.left = `${clampedPercent}%`;
      this.dom.scrubberThumb.setAttribute("aria-valuemin", "1");
      this.dom.scrubberThumb.setAttribute("aria-valuemax", String(metrics.totalBookPages));
      this.dom.scrubberThumb.setAttribute("aria-valuenow", String(metrics.currBookPage));
    }
    if (this.dom.scrubberTooltip) {
      if (customTooltip) {
        this.dom.scrubberTooltip.textContent = customTooltip;
      }
      this.dom.scrubberTooltip.style.left = `${clampedPercent}%`;
    }
    if (this.dom.footerTitleText) {
      const currentChapterTitle = this.isPdfMode
        ? (this.currentBook?.title || "PDF Dokument")
        : (this.getChapterTitle(this.currentChapterIndex) || this.currentBook?.title || `Kapitola ${this.currentChapterIndex + 1}`);
      this.dom.footerTitleText.textContent = currentChapterTitle;
      if (this.dom.pagedFooterBar) {
        this.dom.pagedFooterBar.setAttribute("title", currentChapterTitle);
      }
    }
    if (this.dom.footerEtrText) {
      if (tracker.currentChapterWords) {
        const remainingWords = Math.round(tracker.currentChapterWords * (1 - tracker.currentScrollPercent));
        const minutesLeft = tracker.getEstimatedMinutesRemaining(remainingWords);
        this.dom.footerEtrText.textContent = `Zbývá ${minutesLeft} min`;
        this.dom.footerEtrText.style.display = "inline";
        if (this.dom.footerEtrSeparator) this.dom.footerEtrSeparator.style.display = "inline";
      } else {
        this.dom.footerEtrText.style.display = "none";
        if (this.dom.footerEtrSeparator) this.dom.footerEtrSeparator.style.display = "none";
      }
    }
  }

  initScrubber() {
    const scrubber = this.dom.readingScrubber;
    if (!scrubber) return;

    let isScrubbing = false;
    let pendingTargetPage = null;
    let throttleTimer = null;

    const getRatioFromEvent = (e) => {
      const track = this.dom.scrubberTrack || scrubber;
      const rect = track.getBoundingClientRect();
      if (rect.width <= 0) return 0;
      const clientX = e.clientX ?? (e.touches && e.touches[0]?.clientX) ?? 0;
      const x = clientX - rect.left;
      return Math.max(0, Math.min(1, x / rect.width));
    };

    const updateOnDrag = (e) => {
      const ratio = getRatioFromEvent(e);
      const metrics = this.getBookMetrics();
      const targetPage = Math.max(1, Math.min(metrics.totalBookPages, Math.round(ratio * metrics.totalBookPages)));
      pendingTargetPage = targetPage;

      const resolved = this.resolveBookPage(targetPage);
      const tooltipText = `Strana ${resolved.targetBookPage} / ${resolved.chapterTitle}`;
      const percent = ratio * 100;

      this.updateScrubberUI(percent, tooltipText);

      // Pokud se posouváme v rámci aktuální kapitoly, plynule aktualizujeme stránku
      if (resolved.chapterIndex === this.currentChapterIndex) {
        if (!throttleTimer) {
          throttleTimer = setTimeout(() => {
            throttleTimer = null;
            if (isScrubbing && resolved.chapterIndex === this.currentChapterIndex) {
              tracker.cancelCurrentPageDwell();
              this.goToPage(resolved.pageInChapter, null, false, { isNavigationJump: true });
            }
          }, 60);
        }
      }
    };

    const onPointerDown = (e) => {
      e.stopPropagation();
      e.preventDefault();

      tracker.cancelCurrentPageDwell();
      isScrubbing = true;
      this._isScrubbingPreview = true;
      scrubber.classList.add("is-dragging");

      try {
        scrubber.setPointerCapture(e.pointerId);
      } catch (err) {}

      updateOnDrag(e);
    };

    const onPointerMove = (e) => {
      if (!isScrubbing) return;
      e.stopPropagation();
      e.preventDefault();
      updateOnDrag(e);
    };

    const onPointerUp = async (e) => {
      if (!isScrubbing) return;
      isScrubbing = false;
      this._isScrubbingPreview = false;
      scrubber.classList.remove("is-dragging");

      try {
        scrubber.releasePointerCapture(e.pointerId);
      } catch (err) {}

      e.stopPropagation();
      e.preventDefault();

      if (throttleTimer) {
        clearTimeout(throttleTimer);
        throttleTimer = null;
      }

      if (pendingTargetPage !== null) {
        const pageToNav = pendingTargetPage;
        pendingTargetPage = null;
        await this.goToBookPage(pageToNav);
      } else {
        this.saveProgress(true);
      }
    };

    scrubber.addEventListener("pointerdown", onPointerDown);
    scrubber.addEventListener("pointermove", onPointerMove);
    scrubber.addEventListener("pointerup", onPointerUp);
    scrubber.addEventListener("pointercancel", onPointerUp);

    // Klávesové ovládání při fokusu běžce
    if (this.dom.scrubberThumb) {
      this.dom.scrubberThumb.addEventListener("keydown", async (e) => {
        const metrics = this.getBookMetrics();
        if (e.key === "ArrowRight" || e.key === "ArrowUp") {
          e.preventDefault();
          e.stopPropagation();
          await this.goToBookPage(metrics.currBookPage + 1);
        } else if (e.key === "ArrowLeft" || e.key === "ArrowDown") {
          e.preventDefault();
          e.stopPropagation();
          await this.goToBookPage(metrics.currBookPage - 1);
        }
      });
    }

    // Klepnutí na název kapitoly vlevo otevře obsah knihy
    if (this.dom.footerTitleText) {
      this.dom.footerTitleText.addEventListener("click", (e) => {
        e.stopPropagation();
        this.toggleDrawer("toc");
      });
    }
  }

  updatePillScrubberUI(customRatio = null, customTooltip = null, customPrefix = null) {
    const metrics = this.getBookMetrics();
    const totalPages = Math.max(1, metrics.totalBookPages);

    let ratio = 0;
    if (customRatio !== null) {
      const norm = customRatio > 1 ? customRatio / 100 : customRatio;
      ratio = Math.max(0, Math.min(1, norm));
    } else if (totalPages > 1) {
      ratio = Math.max(0, Math.min(1, (metrics.currBookPage - 1) / (totalPages - 1)));
    }

    const exactPercent = ratio * 100;
    const percent = Math.round(exactPercent);
    const curPage = customRatio !== null
      ? (totalPages > 1 ? Math.max(1, Math.min(totalPages, Math.round(1 + ratio * (totalPages - 1)))) : 1)
      : metrics.currBookPage;

    if (this.dom.pillScrubberFill) {
      this.dom.pillScrubberFill.style.width = `${exactPercent.toFixed(3)}%`;
    }

    if (this.dom.pillScrubberThumb) {
      this.dom.pillScrubberThumb.style.left = `clamp(4px, ${exactPercent.toFixed(3)}%, calc(100% - 4px))`;
    }

    const isMeasuringBook = !this.isPdfMode && !this._fullPaginationMeasured && (this.currentParser?.spine?.length || 0) > 1;
    if (this.dom.pillScrubberPercent) {
      this.dom.pillScrubberPercent.textContent = isMeasuringBook && customRatio === null ? "···" : `${percent}\u00a0%`;
    }

    const defaultPrefix = isMeasuringBook && customRatio === null ? "Načítání stran…" : `Strana ${curPage} z ${totalPages}`;
    if (this.dom.pillScrubberPrefix) {
      this.dom.pillScrubberPrefix.textContent = customPrefix !== null ? customPrefix : defaultPrefix;
    }

    // Zpětná kompatibilita pro případ nepřítomnosti vnitřních elementů
    if (this.dom.pillScrubberLabel && !this.dom.pillScrubberPercent) {
      this.dom.pillScrubberLabel.textContent = `${customPrefix || defaultPrefix} \u2022 ${percent}\u00a0%`;
    }

    if (this.dom.pillStepperCurrent) {
      this.dom.pillStepperCurrent.textContent = String(curPage);
    }
    if (this.dom.pillStepperTotal) {
      this.dom.pillStepperTotal.textContent = String(totalPages);
    }
    if (this.dom.btnScrubberPrevPage) {
      this.dom.btnScrubberPrevPage.disabled = curPage <= 1;
    }
    if (this.dom.btnScrubberNextPage) {
      this.dom.btnScrubberNextPage.disabled = curPage >= totalPages;
    }

    const capsule = this.dom.pillScrubberContainer;
    if (capsule) {
      capsule.setAttribute("aria-valuemin", "1");
      capsule.setAttribute("aria-valuemax", String(totalPages));
      capsule.setAttribute("aria-valuenow", String(curPage));
    }

    if (this.dom.pillScrubberTooltipText) {
      if (customTooltip) {
        this.dom.pillScrubberTooltipText.textContent = customTooltip;
      } else {
        const resolved = this.resolveBookPage(curPage);
        let tooltipText = `Strana ${resolved.targetBookPage} z ${totalPages}`;
        if (!this.isPdfMode && resolved.chapterTitle && resolved.chapterTitle !== `Strana ${resolved.targetBookPage}` && resolved.chapterTitle !== this.currentBook?.title) {
          tooltipText = `Strana ${resolved.targetBookPage} z ${totalPages} \u2022 ${resolved.chapterTitle}`;
        }
        this.dom.pillScrubberTooltipText.textContent = tooltipText;
      }
    }

    if (customRatio === null) {
      this.updateBookmarkButtonUI();
    }
  }


  initPillScrubber() {
    const capsule = this.dom.pillScrubberContainer;
    if (!capsule) return;

    let isPointerDown = false;
    let pendingTargetPage = null;
    let startClientX = 0;
    let startClientY = 0;
    let lastClientX = 0;
    let currentRatio = 0;
    let hasUsedFineGear = false;
    let openedOnThisPress = false;
    let didDragDuringPress = false;
    let wheelTimer = null;
    let wheelHideTooltipTimer = null;
    let pendingWheelPage = null;
    let stepperTimer = null;
    let pendingStepperPage = null;

    const expandScrubber = () => {
      capsule.classList.add("is-expanded");
      if (this.dom.footerScrubberSlot) {
        this.dom.footerScrubberSlot.classList.add("is-expanded");
      }
    };

    const collapseScrubber = () => {
      if (isPointerDown) return;
      capsule.classList.remove("is-expanded");
      if (this.dom.footerScrubberSlot) {
        this.dom.footerScrubberSlot.classList.remove("is-expanded");
      }
    };

    document.addEventListener("pointerdown", (e) => {
      if (!capsule.classList.contains("is-expanded")) return;
      if (e.target && capsule.contains(e.target)) return;
      collapseScrubber();
    }, { capture: true, passive: true });

    capsule.addEventListener("pointerleave", (e) => {
      if (e.pointerType === "mouse" && !isPointerDown) {
        collapseScrubber();
      }
    });

    const formatTooltipForPage = (targetPage, totalPages) => {
      const resolved = this.resolveBookPage(targetPage);
      let tooltipText = `Strana ${resolved.targetBookPage} z ${totalPages}`;
      if (!this.isPdfMode && resolved.chapterTitle && resolved.chapterTitle !== `Strana ${resolved.targetBookPage}` && resolved.chapterTitle !== this.currentBook?.title) {
        tooltipText = `Strana ${resolved.targetBookPage} z ${totalPages} \u2022 ${resolved.chapterTitle}`;
      }
      return tooltipText;
    };

    const getRatioPageMetrics = (ratio) => {
      const bookMetrics = this.getBookMetrics();
      const totalPages = Math.max(1, bookMetrics.totalBookPages);
      const clampedRatio = Math.max(0, Math.min(1, ratio));
      const targetPage = totalPages > 1
        ? Math.max(1, Math.min(totalPages, Math.round(1 + clampedRatio * (totalPages - 1))))
        : 1;
      return { ratio: clampedRatio, targetPage, totalPages };
    };

    const getEventClientCoords = (e) => {
      const clientX = e.clientX !== undefined
        ? e.clientX
        : (e.touches && e.touches[0] ? e.touches[0].clientX : 0);
      const clientY = e.clientY !== undefined
        ? e.clientY
        : (e.touches && e.touches[0] ? e.touches[0].clientY : 0);
      return { clientX, clientY };
    };

    const getFineGear = (dy, e) => {
      if (dy > 130 || e.altKey) return 0.1;
      if (dy > 80 || (e.shiftKey && dy > 36)) return 0.25;
      if (dy > 36 || e.shiftKey) return 0.5;
      return 1;
    };

    const updateTooltipHint = (gear) => {
      const hintEl = this.dom.pillScrubberTooltipHint;
      if (!hintEl) return;
      if (gear === 0.1) {
        hintEl.textContent = "Jemné posouvání • 1/10×";
        hintEl.classList.add("is-fine");
      } else if (gear === 0.25) {
        hintEl.textContent = "Jemné posouvání • 1/4×";
        hintEl.classList.add("is-fine");
      } else if (gear === 0.5) {
        hintEl.textContent = "Jemné posouvání • 1/2×";
        hintEl.classList.add("is-fine");
      } else {
        hintEl.textContent = "Táhněte výš pro jemné ladění";
        hintEl.classList.remove("is-fine");
      }
    };

    const updateTooltipPosition = (anchorX, capsuleRect) => {
      const tooltip = this.dom.pillScrubberTooltip;
      if (!tooltip) return;

      const tooltipWidth = tooltip.offsetWidth || 180;
      const hw = tooltipWidth / 2;
      const screenW = window.innerWidth || document.documentElement.clientWidth || 360;
      const minMargin = 10;

      // Tooltip zarovnán na střed vůči aktuální poloze jezdce
      const idealCenterX = Math.max(capsuleRect.left, Math.min(capsuleRect.right, anchorX));
      // Omezení, aby bublina nepřetekla okraje obrazovky
      const clampedCenterX = Math.max(minMargin + hw, Math.min(screenW - minMargin - hw, idealCenterX));

      const leftInCapsule = clampedCenterX - capsuleRect.left;
      tooltip.style.left = `${leftInCapsule}px`;

      const arrowOffset = Math.max(-hw + 14, Math.min(hw - 14, idealCenterX - clampedCenterX));
      tooltip.style.setProperty("--arrow-offset-x", `${Math.round(arrowOffset)}px`);
    };

    const applyRatioFeedback = (ratio, gear, capsuleRect) => {
      const { ratio: clampedRatio, targetPage, totalPages } = getRatioPageMetrics(ratio);
      pendingTargetPage = targetPage;

      const tooltipText = formatTooltipForPage(targetPage, totalPages);
      this.updatePillScrubberUI(clampedRatio, tooltipText);
      updateTooltipHint(gear);

      const anchorX = capsuleRect.left + clampedRatio * capsuleRect.width;
      updateTooltipPosition(anchorX, capsuleRect);
    };

    capsule.addEventListener("pointerdown", (e) => {
      if (e.button !== undefined && e.button !== 0) return;

      tracker.cancelCurrentPageDwell();
      isPointerDown = true;
      this.isPillScrubbing = true;
      pendingTargetPage = null;

      const { clientX, clientY } = getEventClientCoords(e);
      startClientX = clientX;
      startClientY = clientY;
      lastClientX = clientX;
      hasUsedFineGear = false;

      const isNonMouse = e.pointerType && e.pointerType !== "mouse";
      const wasExpanded = capsule.classList.contains("is-expanded");
      openedOnThisPress = isNonMouse && !wasExpanded;
      didDragDuringPress = !openedOnThisPress;

      expandScrubber();

      try {
        capsule.setPointerCapture(e.pointerId);
      } catch (err) {}

      if (openedOnThisPress) {
        return;
      }

      const rect = capsule.getBoundingClientRect();
      const w = rect.width > 0 ? rect.width : 300;
      currentRatio = Math.max(0, Math.min(1, (clientX - rect.left) / w));

      const gear = getFineGear(0, e);
      if (gear < 1) hasUsedFineGear = true;

      capsule.classList.add("is-scrubbing");
      if (this.dom.footerScrubberSlot) {
        this.dom.footerScrubberSlot.classList.add("is-scrubbing");
      }
      if (this.dom.pillScrubberTooltip) {
        this.dom.pillScrubberTooltip.classList.remove("is-hidden");
      }

      applyRatioFeedback(currentRatio, gear, rect);
    });

    capsule.addEventListener("pointermove", (e) => {
      if (!isPointerDown) return;
      e.preventDefault();
      e.stopPropagation();

      const rect = capsule.getBoundingClientRect();
      const w = rect.width > 0 ? rect.width : 300;
      const { clientX, clientY } = getEventClientCoords(e);

      if (openedOnThisPress && !didDragDuringPress) {
        if (Math.abs(clientX - startClientX) <= 6) {
          return;
        }
        didDragDuringPress = true;
        currentRatio = Math.max(0, Math.min(1, (clientX - rect.left) / w));
        capsule.classList.add("is-scrubbing");
        if (this.dom.footerScrubberSlot) {
          this.dom.footerScrubberSlot.classList.add("is-scrubbing");
        }
        if (this.dom.pillScrubberTooltip) {
          this.dom.pillScrubberTooltip.classList.remove("is-hidden");
        }
      }

      const dy = Math.abs(clientY - startClientY);
      const gear = getFineGear(dy, e);
      if (gear < 1) {
        hasUsedFineGear = true;
      }

      if (!hasUsedFineGear && gear === 1) {
        currentRatio = Math.max(0, Math.min(1, (clientX - rect.left) / w));
      } else {
        const dx = clientX - lastClientX;
        currentRatio = Math.max(0, Math.min(1, currentRatio + (dx / w) * gear));
      }
      lastClientX = clientX;

      applyRatioFeedback(currentRatio, gear, rect);
    });

    const onPointerEnd = async (e) => {
      if (!isPointerDown) return;
      isPointerDown = false;
      this.isPillScrubbing = false;

      try {
        capsule.releasePointerCapture(e.pointerId);
      } catch (err) {}

      capsule.classList.remove("is-scrubbing");
      if (this.dom.footerScrubberSlot) {
        this.dom.footerScrubberSlot.classList.remove("is-scrubbing");
      }
      if (this.dom.pillScrubberTooltip) {
        this.dom.pillScrubberTooltip.classList.add("is-hidden");
      }

      if (e.pointerType === "mouse") {
        collapseScrubber();
        if (document.activeElement === capsule) {
          capsule.blur();
        }
      }

      this.wasPillScrubbing = true;
      setTimeout(() => {
        this.wasPillScrubbing = false;
      }, 200);

      if (didDragDuringPress && pendingTargetPage !== null) {
        const pageToNav = pendingTargetPage;
        pendingTargetPage = null;
        tracker.cancelCurrentPageDwell();
        await this.goToBookPage(pageToNav);
      } else {
        pendingTargetPage = null;
      }

      openedOnThisPress = false;
      didDragDuringPress = false;
      this.updatePillScrubberUI();
    };

    capsule.addEventListener("pointerup", onPointerEnd);
    capsule.addEventListener("pointercancel", onPointerEnd);

    // Jemné krokování kolečkem myši nebo trackpadem nad posuvníkem
    capsule.addEventListener("wheel", (e) => {
      if (isPointerDown) return;
      e.preventDefault();
      e.stopPropagation();

      const metrics = this.getBookMetrics();
      const totalPages = Math.max(1, metrics.totalBookPages);
      if (totalPages <= 1) return;

      const dir = Math.abs(e.deltaX) > Math.abs(e.deltaY)
        ? (e.deltaX > 0 ? 1 : -1)
        : (e.deltaY < 0 ? 1 : -1);
      const step = dir * (e.shiftKey ? 5 : 1);

      const basePage = pendingWheelPage !== null ? pendingWheelPage : metrics.currBookPage;
      const nextPage = Math.max(1, Math.min(totalPages, basePage + step));
      pendingWheelPage = nextPage;

      const ratio = (nextPage - 1) / (totalPages - 1);
      const rect = capsule.getBoundingClientRect();
      const tooltipText = formatTooltipForPage(nextPage, totalPages);
      this.updatePillScrubberUI(ratio, tooltipText);

      if (this.dom.pillScrubberTooltip) {
        this.dom.pillScrubberTooltip.classList.remove("is-hidden");
        updateTooltipHint(1);
        updateTooltipPosition(rect.left + ratio * rect.width, rect);
      }

      if (wheelHideTooltipTimer) clearTimeout(wheelHideTooltipTimer);
      wheelHideTooltipTimer = setTimeout(() => {
        if (!isPointerDown && this.dom.pillScrubberTooltip) {
          this.dom.pillScrubberTooltip.classList.add("is-hidden");
        }
      }, 950);

      if (wheelTimer) clearTimeout(wheelTimer);
      wheelTimer = setTimeout(async () => {
        const target = pendingWheelPage;
        pendingWheelPage = null;
        if (target !== null) {
          await this.goToBookPage(target);
          this.updatePillScrubberUI();
        }
      }, 110);
    }, { passive: false });

    // Klávesové ovládání při fokusu posuvníku
    capsule.addEventListener("keydown", async (e) => {
      const metrics = this.getBookMetrics();
      const step = e.shiftKey ? 10 : 1;
      if (e.key === "ArrowRight" || e.key === "ArrowUp") {
        e.preventDefault(); e.stopPropagation();
        await this.goToBookPage(metrics.currBookPage + step);
      } else if (e.key === "ArrowLeft" || e.key === "ArrowDown") {
        e.preventDefault(); e.stopPropagation();
        await this.goToBookPage(metrics.currBookPage - step);
      } else if (e.key === "PageDown") {
        e.preventDefault(); e.stopPropagation();
        await this.goToBookPage(metrics.currBookPage + 10);
      } else if (e.key === "PageUp") {
        e.preventDefault(); e.stopPropagation();
        await this.goToBookPage(metrics.currBookPage - 10);
      } else if (e.key === "Home") {
        e.preventDefault(); e.stopPropagation();
        await this.goToBookPage(1);
      } else if (e.key === "End") {
        e.preventDefault(); e.stopPropagation();
        await this.goToBookPage(metrics.totalBookPages);
      }
    });

    // Přesný krokový ovladač (−1 / +1 strana a přímé zadání čísla strany)
    const stepBookPage = (delta) => {
      const metrics = this.getBookMetrics();
      const totalPages = Math.max(1, metrics.totalBookPages);
      const basePage = pendingStepperPage !== null ? pendingStepperPage : metrics.currBookPage;
      const targetPage = Math.max(1, Math.min(totalPages, basePage + delta));
      pendingStepperPage = targetPage;

      const ratio = totalPages > 1 ? (targetPage - 1) / (totalPages - 1) : 0;
      this.updatePillScrubberUI(ratio);

      if (stepperTimer) clearTimeout(stepperTimer);
      stepperTimer = setTimeout(async () => {
        const pageToNav = pendingStepperPage;
        pendingStepperPage = null;
        if (pageToNav !== null) {
          await this.goToBookPage(pageToNav);
          this.updatePillScrubberUI();
        }
      }, 90);
    };

    if (this.dom.btnScrubberPrevPage) {
      this.dom.btnScrubberPrevPage.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        stepBookPage(-1);
      });
    }

    if (this.dom.btnScrubberNextPage) {
      this.dom.btnScrubberNextPage.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        stepBookPage(1);
      });
    }

    const closePageJumpInput = () => {
      if (this.dom.inputScrubberPageJump) {
        this.dom.inputScrubberPageJump.classList.add("is-hidden");
      }
      if (this.dom.btnScrubberPageJump) {
        this.dom.btnScrubberPageJump.classList.remove("is-hidden");
      }
    };

    const commitPageJumpInput = async () => {
      const input = this.dom.inputScrubberPageJump;
      if (!input || input.classList.contains("is-hidden")) return;
      const metrics = this.getBookMetrics();
      const totalPages = Math.max(1, metrics.totalBookPages);
      const parsed = parseInt(input.value, 10);
      closePageJumpInput();
      if (!Number.isNaN(parsed)) {
        const clamped = Math.max(1, Math.min(totalPages, parsed));
        if (clamped !== metrics.currBookPage) {
          await this.goToBookPage(clamped);
          this.updatePillScrubberUI();
        }
      }
    };

    if (this.dom.btnScrubberPageJump && this.dom.inputScrubberPageJump) {
      this.dom.btnScrubberPageJump.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        const metrics = this.getBookMetrics();
        const totalPages = Math.max(1, metrics.totalBookPages);
        const input = this.dom.inputScrubberPageJump;
        input.max = String(totalPages);
        input.value = String(metrics.currBookPage);
        this.dom.btnScrubberPageJump.classList.add("is-hidden");
        input.classList.remove("is-hidden");
        input.focus();
        input.select();
      });

      this.dom.inputScrubberPageJump.addEventListener("click", (e) => {
        e.stopPropagation();
      });

      this.dom.inputScrubberPageJump.addEventListener("keydown", async (e) => {
        e.stopPropagation();
        if (e.key === "Enter") {
          e.preventDefault();
          await commitPageJumpInput();
        } else if (e.key === "Escape") {
          e.preventDefault();
          closePageJumpInput();
        }
      });

      this.dom.inputScrubberPageJump.addEventListener("blur", () => {
        commitPageJumpInput();
      });
    }
  }


  blobToDataUrl(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = reject;
      reader.readAsDataURL(blob);
    });
  }
}

// Spuštění aplikace po načtení DOM
function bootstrapLumina() {
  if (typeof window !== "undefined" && window.__luminaAppInitialized) return;

  // 1. Spolehlivě nastavit verzi v badge okamžitě
  try {
    const badge = document.getElementById("app-version-badge");
    if (badge) badge.textContent = APP_VERSION;
  } catch (_) {}

  // 2. Inicializovat aplikaci
  if (typeof document !== "undefined" && (document.getElementById("view-library") || document.body)) {
    if (typeof window !== "undefined") window.__luminaAppInitialized = true;
    try {
      const app = new LuminaApp();
      if (typeof window !== "undefined") {
        window.luminaApp = app;
        window.TextParser = TextParser;
      }
      app.init().catch(err => {
        console.error("[LuminaApp] Kritická neošetřená chyba v app.init():", err);
      });
    } catch (err) {
      console.error("[LuminaApp] Kritická chyba při vytváření LuminaApp instance:", err);
    }
  }
}

if (typeof document !== "undefined") {
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", bootstrapLumina);
  } else {
    bootstrapLumina();
  }
}
