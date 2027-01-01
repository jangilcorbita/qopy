(function () {
    const p = new URLSearchParams(window.location.search);
    if (p.has("session") || p.has("order")) {
        window.location.replace("/pay.html" + window.location.search);
    }
})();