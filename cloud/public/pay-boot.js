(function () {
    if ("scrollRestoration" in history) {
        history.scrollRestoration = "manual";
    }
    var navEntry = performance.getEntriesByType && performance.getEntriesByType("navigation")[0];
    var isReload = Boolean(navEntry && navEntry.type === "reload");
    if (isReload || !window.location.hash) {
        if (isReload && window.location.hash) {
            try {
                history.replaceState(null, "", window.location.pathname + window.location.search);
            } catch (e) { }
        }
        window.scrollTo(0, 0);
    }
    var p = new URLSearchParams(window.location.search);
    var t = p.get("tab");
    var tab = t === "track" || t === "saved" ? t : "new";
    document.documentElement.dataset.bootTab = tab;
})();
