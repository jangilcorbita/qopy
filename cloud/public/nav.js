import { loadMotion, animateOverlayEnter, animateOverlayExit } from "./motion.js?v=13";
import { icon, escapeHtml, cleanLabel } from "./utils.js?v=6";

(function () {
    if ("scrollRestoration" in history) {
        history.scrollRestoration = "manual";
    }
    const navEntry = performance.getEntriesByType?.("navigation")?.[0];
    const isReload = navEntry?.type === "reload";
    if (isReload || !window.location.hash) {
        if (isReload && window.location.hash) {
            try {
                history.replaceState(null, "", window.location.pathname + window.location.search);
            } catch { }
        }
        const resetScroll = () => window.scrollTo({ top: 0, left: 0, behavior: "instant" });
        try {
            resetScroll();
        } catch {
            window.scrollTo(0, 0);
        }
        requestAnimationFrame(() => window.scrollTo(0, 0));
        window.addEventListener("load", () => window.scrollTo(0, 0), { once: true });
    }

    const navbar = document.querySelector(".navbar");
    const menuBtn = document.getElementById("nav-menu-btn");
    const nav = document.getElementById("primary-nav");
    const savedBadge = document.getElementById("nav-saved-count");
    const searchBtn = document.getElementById("nav-search-btn");
    const HISTORY_KEY = "qopy_order_history_v2";
    const prefetched = new Set();

    const STATIC_SUGGESTIONS = [
        {
            title: "New Order",
            sub: "Upload up to 20 PDFs and customize per PDF or per page",
            category: "Page",
            href: "/pay.html",
            navView: "new",
            icon: "upload",
            keywords: "upload pdf print advance pay new order calculate price customize per page",
        },
        {
            title: "Track Order",
            sub: "Check live print status with an 8-character code or link",
            category: "Page",
            href: "/pay.html?tab=track",
            navView: "track",
            icon: "search",
            keywords: "track order status pin code qpy lookup",
        },
        {
            title: "Saved Orders",
            sub: "View active, pending, and completed orders on this device",
            category: "Page",
            href: "/pay.html?tab=saved",
            navView: "saved",
            icon: "file-text",
            keywords: "saved orders history to pay to print completed pin",
        },
        {
            title: "Choose a Kiosk",
            sub: "Switch campus print kiosks and check online status",
            category: "Page",
            href: "/kiosks.html",
            icon: "map-pin",
            keywords: "kiosk locations switch campus mapua intramuros nearest",
        },
        {
            title: "Frequently Asked Questions",
            sub: "Interactive answers and visual guides for printing with qopy",
            category: "Help",
            href: "/faq.html",
            icon: "help-circle",
            keywords: "faq help questions how to print price pdf limit gcash bank transfer pin track device",
        },
        {
            title: "Price Estimation",
            sub: "Estimate Black and White and Full Color costs by page count",
            category: "Home",
            href: "/#kiosk-preview",
            icon: "file-text",
            keywords: "estimate price calculator pages black white color a4 short long",
        },
        {
            title: "Pricing and Ink Rates",
            sub: "Light vs. Heavy ink coverage rates and walk-in photocopy",
            category: "Home",
            href: "/#pricing",
            icon: "palette",
            keywords: "pricing rates light heavy ink photocopy gcash maya bpi maribank gotyme",
        },
        {
            title: "Accepted Payments",
            sub: "GCash (Static QR) and Other Banks (₱10 Minimum)",
            category: "Payments",
            href: "/#pricing",
            icon: "bank",
            keywords: "gcash merchant qr bank transfer maya bpi maribank gotyme payment minimum 10",
        },
        {
            title: "How It Works",
            sub: "From PDF upload to 6-digit PIN release in four steps",
            category: "Home",
            href: "/#how-it-works",
            icon: "printer",
            keywords: "how it works steps merge pdf ink quote redeem pin",
        },
        {
            title: "Kiosk Locations and Directions",
            sub: "Find the nearest qopy kiosk on the interactive map",
            category: "Home",
            href: "/#locations",
            icon: "crosshair",
            keywords: "locations map directions nearest address hours",
        },
        {
            title: "Hardware Showcase",
            sub: "Explore the Epson EcoTank L3210 self-service print kiosk",
            category: "Home",
            href: "/#hardware-showcase",
            icon: "printer",
            keywords: "hardware epson ecotank l3210 printer showcase",
        },
        {
            title: "Terms and Conditions",
            sub: "Exact static QR payment rules, expiration, and acceptable use",
            category: "Legal",
            href: "/legal.html#terms",
            icon: "file-text",
            keywords: "terms conditions refund overpayment short payment policy",
        },
        {
            title: "Privacy Policy",
            sub: "Automatic PDF deletion after printing or 30 minutes",
            category: "Legal",
            href: "/legal.html#privacy",
            icon: "file-text",
            keywords: "privacy policy delete files storage data security",
        },
        {
            title: "Contact and Support",
            sub: "qopy.business@gmail.com · facebook.com/qopyph",
            category: "Support",
            href: "/legal.html#contact-legal",
            icon: "mail",
            keywords: "contact support email facebook partnership help",
        },
    ];

    function syncBodyScrollLock() {
        const locked =
            Boolean(navbar?.classList.contains("menu-open")) ||
            Boolean(navbar?.classList.contains("search-open"));
        document.body.classList.toggle("nav-overlay-open", locked);
    }

    function ensureMobileMenuFooter() {
        if (!nav || nav.querySelector(".nav-mobile-footer")) return;
        const footer = document.createElement("div");
        footer.className = "nav-mobile-footer";
        footer.setAttribute("aria-hidden", "true");
        footer.innerHTML = `
            <div class="nav-mobile-brand">qopy<span class="dot">.</span></div>
            <p class="nav-mobile-copy">Copyright &copy; 2027 qopy. All rights reserved.</p>
        `;
        nav.appendChild(footer);
    }

    function applyInitialActiveLink() {
        if (!nav) return;
        const path = window.location.pathname;
        const links = Array.from(nav.querySelectorAll("a"));
        if (!links.length) return;

        let target = null;
        if (path === "/" || path === "/index.html") {
            target = nav.querySelector('a[href="/"]');
        } else if (path === "/pay.html") {
            const tab =
                document.documentElement.dataset.bootTab ||
                new URLSearchParams(window.location.search).get("tab") ||
                "new";
            const safeTab = tab === "track" || tab === "saved" ? tab : "new";
            target = nav.querySelector(`a[data-nav-view="${safeTab}"]`);
        }

        if (target) {
            links.forEach((a) => {
                const match = a === target;
                a.classList.toggle("active", match);
                if (match) a.setAttribute("aria-current", "page");
                else a.removeAttribute("aria-current");
            });
        }
    }

    function getSavedOrdersList() {
        try {
            const raw = localStorage.getItem(HISTORY_KEY);
            if (!raw) return [];
            const parsed = JSON.parse(raw);
            return Array.isArray(parsed) ? parsed : [];
        } catch {
            return [];
        }
    }

    function syncSavedBadge() {
        if (!savedBadge) return;
        const count = getSavedOrdersList().length;
        savedBadge.textContent = String(count);
        savedBadge.classList.toggle("is-zero", count === 0);
        document.documentElement.dataset.savedCount = String(count);
        document.documentElement.dataset.savedZero = count === 0 ? "1" : "0";
    }

    function prefetchUrl(href) {
        if (!href) return;
        try {
            const u = new URL(href, window.location.origin);
            if (u.origin !== window.location.origin) return;
            const key = u.pathname;
            if (key === window.location.pathname || prefetched.has(key)) return;
            prefetched.add(key);
            const link = document.createElement("link");
            link.rel = "prefetch";
            link.as = "document";
            link.href = key;
            document.head.appendChild(link);
        } catch { }
    }

    ensureMobileMenuFooter();
    syncSavedBadge();
    applyInitialActiveLink();

    const warmRoutes = () => {
        loadMotion();
        if (window.location.pathname === "/pay.html") {
            prefetchUrl("/");
        } else {
            prefetchUrl("/pay.html");
        }
    };
    if ("requestIdleCallback" in window) {
        requestIdleCallback(warmRoutes, { timeout: 1200 });
    } else {
        setTimeout(warmRoutes, 400);
    }

    window.addEventListener("qopy:orders-updated", syncSavedBadge);
    window.addEventListener("storage", (e) => {
        if (!e.key || e.key === HISTORY_KEY) syncSavedBadge();
    });

    /* Full-Page Mobile Menu Toggle (Framer Motion animated) */
    let menuAnimating = false;
    let menuOpen = false;

    async function setMenuOpen(open, { instant = false } = {}) {
        if (!navbar || !menuBtn || !nav) return;
        if (open === menuOpen && !instant) return;
        menuOpen = open;
        menuBtn.setAttribute("aria-expanded", String(open));

        if (open) {
            ensureMobileMenuFooter();
            if (searchOpen) await setSearchOpen(false, { instant: true });
            nav.style.opacity = "";
            nav.style.transform = "";
            navbar.classList.add("menu-open");
            syncBodyScrollLock();

            if (!instant && window.matchMedia("(max-width: 960px)").matches) {
                const items = Array.from(nav.querySelectorAll("a, .nav-mobile-footer"));
                await animateOverlayEnter(nav, items);
            }
        } else {
            if (!instant && !menuAnimating && window.matchMedia("(max-width: 960px)").matches) {
                menuAnimating = true;
                await animateOverlayExit(nav);
                menuAnimating = false;
            }
            if (!menuOpen) {
                navbar.classList.remove("menu-open");
                nav.style.opacity = "";
                nav.style.transform = "";
                syncBodyScrollLock();
            }
        }
    }

    menuBtn?.addEventListener("click", (e) => {
        e.stopPropagation();
        setMenuOpen(!menuOpen);
    });

    nav?.addEventListener("pointerenter", (e) => {
        const link = e.target.closest("a");
        if (link && !link.hasAttribute("data-nav-view")) {
            prefetchUrl(link.getAttribute("href"));
        }
    }, true);

    nav?.addEventListener("click", (e) => {
        if (e.target.closest("a")) setMenuOpen(false, { instant: true });
    });

    /* Full-Page Search Overlay (Web & Mobile, mounted on document.body) */
    let searchOpen = false;
    let searchAnimating = false;
    let searchDrawer = null;
    let searchInput = null;
    let searchLine = null;
    let searchClearBtn = null;
    let searchList = null;
    let cachedKiosks = [];
    let kiosksFetched = false;
    let activeResultIdx = -1;
    let currentItems = [];

    function mountSearchUi() {
        if (!navbar || !searchBtn || searchDrawer) return;
        searchDrawer = document.createElement("div");
        searchDrawer.id = "nav-search-drawer";
        searchDrawer.className = "nav-search-drawer";
        searchDrawer.setAttribute("aria-hidden", "true");
        searchDrawer.innerHTML = `
            <div class="nav-search-inner">
                <div class="nav-search-line-wrap">
                    <span class="nav-search-icon" aria-hidden="true">${icon("search", "icon-btn")}</span>
                    <input id="nav-search-input" class="nav-search-input" type="search"
                        placeholder="Search pages, kiosks, or orders…"
                        autocomplete="off" spellcheck="false" aria-label="Search qopy website" />
                    <button type="button" id="nav-search-clear" class="nav-search-clear"
                        aria-label="Clear search" style="display:none;">
                        ${icon("x", "icon-sm")}
                    </button>
                    <span class="nav-search-track" aria-hidden="true">
                        <span id="nav-search-line" class="nav-search-line"></span>
                    </span>
                </div>
                <div id="nav-search-results" class="nav-search-results" role="listbox" aria-label="Search suggestions"></div>
                <div class="nav-search-footer" aria-hidden="true">
                    <span>Press <kbd>ESC</kbd> to close</span>
                    <span class="meta-sep"></span>
                    <span>Use <kbd>&uarr;</kbd> <kbd>&darr;</kbd> and <kbd>Enter</kbd></span>
                </div>
            </div>
        `;
        document.body.appendChild(searchDrawer);

        searchInput = document.getElementById("nav-search-input");
        searchLine = document.getElementById("nav-search-line");
        searchClearBtn = document.getElementById("nav-search-clear");
        searchList = document.getElementById("nav-search-results");

        searchInput?.addEventListener("input", () => {
            if (searchClearBtn) {
                searchClearBtn.style.display = searchInput.value ? "inline-flex" : "none";
            }
            activeResultIdx = -1;
            renderSuggestions(searchInput.value);
        });

        searchInput?.addEventListener("keydown", (e) => {
            if (!currentItems.length) return;
            if (e.key === "ArrowDown") {
                e.preventDefault();
                activeResultIdx = (activeResultIdx + 1) % currentItems.length;
                syncActiveResult();
            } else if (e.key === "ArrowUp") {
                e.preventDefault();
                activeResultIdx = (activeResultIdx - 1 + currentItems.length) % currentItems.length;
                syncActiveResult();
            } else if (e.key === "Enter") {
                e.preventDefault();
                const chosen = currentItems[activeResultIdx >= 0 ? activeResultIdx : 0];
                if (chosen) navigateToSuggestion(chosen);
            }
        });

        searchClearBtn?.addEventListener("click", () => {
            if (!searchInput) return;
            searchInput.value = "";
            searchClearBtn.style.display = "none";
            activeResultIdx = -1;
            renderSuggestions("");
            searchInput.focus();
        });

        searchList?.addEventListener("click", (e) => {
            const item = e.target.closest("a[data-search-idx]");
            if (!item) return;
            const idx = Number(item.dataset.searchIdx);
            const chosen = currentItems[idx];
            if (!chosen) return;
            if (chosen.navView && window.location.pathname === "/pay.html") {
                e.preventDefault();
                navigateToSuggestion(chosen);
            } else {
                setSearchOpen(false, { instant: true });
            }
        });

        searchDrawer.addEventListener("click", (e) => {
            if (e.target === searchDrawer) setSearchOpen(false);
        });
    }

    async function loadKiosksForSearch() {
        if (kiosksFetched) return;
        kiosksFetched = true;
        try {
            const res = await fetch("/api/kiosks");
            if (!res.ok) return;
            const data = await res.json();
            cachedKiosks = Array.isArray(data.kiosks) ? data.kiosks : [];
            if (searchOpen) renderSuggestions(searchInput?.value || "");
        } catch { }
    }

    function buildAllSuggestions() {
        const dynamic = [];

        cachedKiosks.forEach((k) => {
            dynamic.push({
                title: k.name || k.kiosk_id,
                sub: `${cleanLabel(k.location_label || "Self-Service Print Unit")} · ${k.online ? "Online" : "Offline"}`,
                category: "Kiosk",
                href: `/kiosks.html?kiosk=${encodeURIComponent(k.kiosk_id)}`,
                icon: "map-pin",
                keywords: `kiosk ${k.kiosk_id || ""} ${k.name || ""} ${k.location_label || ""} ${k.address || ""}`,
            });
        });

        getSavedOrdersList().slice(0, 6).forEach((o) => {
            const code = `QPY-${String(o.order_code || "").toUpperCase()}`;
            const file = o.filenames?.[0] || "Print Order";
            dynamic.push({
                title: code,
                sub: `${file}${o.kiosk_name ? ` · ${o.kiosk_name}` : ""}`,
                category: "Saved Order",
                href: o.order_id
                    ? `/pay.html?order=${encodeURIComponent(o.order_id)}`
                    : `/pay.html?tab=saved`,
                icon: "file-text",
                keywords: `${code} ${file} saved order pin`,
            });
        });

        return [...STATIC_SUGGESTIONS, ...dynamic];
    }

    function renderSuggestions(rawQuery) {
        if (!searchList) return;
        const q = String(rawQuery || "").trim().toLowerCase();
        const all = buildAllSuggestions();

        let matches;
        if (!q) {
            matches = all.slice(0, 8);
        } else {
            const tokens = q.split(/\s+/).filter(Boolean);
            matches = all
                .map((item) => {
                    const hay = `${item.title} ${item.sub} ${item.category} ${item.keywords || ""}`.toLowerCase();
                    if (!tokens.every((t) => hay.includes(t))) return null;
                    const titleLow = item.title.toLowerCase();
                    const score = titleLow.startsWith(q) ? 3 : titleLow.includes(q) ? 2 : 1;
                    return { item, score };
                })
                .filter(Boolean)
                .sort((a, b) => b.score - a.score)
                .slice(0, 10)
                .map((x) => x.item);
        }

        currentItems = matches;
        if (!matches.length) {
            searchList.innerHTML = `<div class="nav-search-empty">No results for “${escapeHtml(rawQuery)}”. Try “Pricing”, “FAQ”, “GCash”, “Kiosk”, or an Order Code.</div>`;
            return;
        }

        const headerLabel = q ? `SUGGESTIONS (${matches.length})` : "QUICK LINKS";
        searchList.innerHTML =
            `<div class="nav-search-group-label">${headerLabel}</div>` +
            matches
                .map((item, idx) => {
                    const navAttr = item.navView && window.location.pathname === "/pay.html"
                        ? `data-nav-view="${escapeHtml(item.navView)}"`
                        : "";
                    return `
                        <a href="${escapeHtml(item.href)}" class="nav-search-item ${idx === activeResultIdx ? "is-active" : ""}"
                           role="option" aria-selected="${idx === activeResultIdx}" data-search-idx="${idx}" ${navAttr}>
                            <span class="nav-search-item-icon">${icon(item.icon || "search", "icon-sm")}</span>
                            <span class="nav-search-item-copy">
                                <strong>${escapeHtml(item.title)}</strong>
                                <small>${escapeHtml(item.sub)}</small>
                            </span>
                            <span class="nav-search-item-tag">${escapeHtml(item.category)}</span>
                        </a>
                    `;
                })
                .join("");
    }

    function syncActiveResult() {
        if (!searchList) return;
        searchList.querySelectorAll(".nav-search-item").forEach((el, idx) => {
            const active = idx === activeResultIdx;
            el.classList.toggle("is-active", active);
            el.setAttribute("aria-selected", String(active));
            if (active) el.scrollIntoView({ block: "nearest" });
        });
    }

    function navigateToSuggestion(item) {
        setSearchOpen(false, { instant: true });
        if (item.navView && window.location.pathname === "/pay.html") {
            const navTarget = document.querySelector(`a[data-nav-view="${item.navView}"]`);
            if (navTarget) {
                navTarget.click();
                return;
            }
        }
        window.location.href = item.href;
    }

    async function setSearchOpen(open, { instant = false } = {}) {
        if (!navbar || !searchBtn) return;
        if (open && !searchDrawer) mountSearchUi();
        if (open === searchOpen && !instant) return;
        searchOpen = open;

        searchBtn.setAttribute("aria-expanded", String(open));
        searchDrawer?.setAttribute("aria-hidden", String(!open));

        if (open) {
            if (menuOpen) await setMenuOpen(false, { instant: true });
            searchDrawer.style.opacity = "";
            searchDrawer.style.transform = "";
            navbar.classList.add("search-open");
            searchDrawer.classList.add("is-open");
            syncBodyScrollLock();

            loadKiosksForSearch();
            activeResultIdx = -1;
            renderSuggestions(searchInput?.value || "");

            if (!instant && searchDrawer) {
                const items = Array.from(searchDrawer.querySelectorAll(".nav-search-item"));
                animateOverlayEnter(searchDrawer, items, { lineEl: searchLine });
            }

            setTimeout(() => searchInput?.focus({ preventScroll: true }), 90);
        } else {
            searchInput?.blur();
            if (!instant && !searchAnimating && searchDrawer) {
                searchAnimating = true;
                await animateOverlayExit(searchDrawer);
                searchAnimating = false;
            }
            if (!searchOpen) {
                navbar.classList.remove("search-open");
                searchDrawer?.classList.remove("is-open");
                if (searchDrawer) {
                    searchDrawer.style.opacity = "";
                    searchDrawer.style.transform = "";
                }
                syncBodyScrollLock();
            }
        }
    }

    searchBtn?.addEventListener("click", (e) => {
        e.stopPropagation();
        setSearchOpen(!searchOpen);
    });

    document.addEventListener("keydown", (e) => {
        if (e.key === "Escape") {
            if (menuOpen) setMenuOpen(false);
            if (searchOpen) setSearchOpen(false);
        } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k" && searchBtn) {
            e.preventDefault();
            setSearchOpen(!searchOpen);
        }
    });

    const desktopMq = window.matchMedia("(min-width: 961px)");
    desktopMq.addEventListener?.("change", (e) => {
        if (e.matches && menuOpen) setMenuOpen(false, { instant: true });
    });
})();
