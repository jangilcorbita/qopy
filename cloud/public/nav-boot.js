(function () {
    var HISTORY_KEY = "qopy_order_history_v2";
    var LEGACY_KEY = "qopy_recent_orders_v1";
    var TO_PAY = { pricing: 1, pricing_in_progress: 1, awaiting_payment: 1 };
    var TO_PRINT = { paid: 1, printing: 1, paused: 1 };
    var TERMINAL = { done: 1, expired: 1, pricing_failed: 1, cancelled: 1 };

    var list = [];
    try {
        var raw = localStorage.getItem(HISTORY_KEY) || localStorage.getItem(LEGACY_KEY);
        if (raw) {
            var parsed = JSON.parse(raw);
            if (Array.isArray(parsed)) list = parsed;
        }
    } catch (e) { }

    var counts = { all: list.length, to_pay: 0, to_print: 0, completed: 0, active: 0 };
    for (var i = 0; i < list.length; i++) {
        var s = String((list[i] && list[i].status) || "").toLowerCase();
        if (TO_PAY[s]) counts.to_pay++;
        else if (TO_PRINT[s]) counts.to_print++;
        else counts.completed++;
        if (!TERMINAL[s]) counts.active++;
    }

    var root = document.documentElement;
    root.dataset.savedCount = String(counts.all);
    root.dataset.savedZero = counts.all === 0 ? "1" : "0";

    var badgeDone = false;
    var navDone = false;
    var savedCountsDone = false;
    var isPayPage = window.location.pathname === "/pay.html";

    function hydrate() {
        if (!badgeDone) {
            var badge = document.getElementById("nav-saved-count");
            if (badge) {
                badge.textContent = String(counts.all);
                badge.classList.toggle("is-zero", counts.all === 0);
                badgeDone = true;
            }
        }

        if (!navDone) {
            var nav = document.getElementById("primary-nav");
            if (nav) {
                var path = window.location.pathname;
                var target = null;
                if (path === "/" || path === "/index.html") {
                    target = nav.querySelector('a[href="/"]');
                } else if (path === "/pay.html") {
                    var tab =
                        root.dataset.bootTab ||
                        new URLSearchParams(window.location.search).get("tab") ||
                        "new";
                    var safeTab = tab === "track" || tab === "saved" ? tab : "new";
                    target = nav.querySelector('a[data-nav-view="' + safeTab + '"]');
                }
                if (target) {
                    var links = nav.querySelectorAll("a");
                    for (var j = 0; j < links.length; j++) {
                        var match = links[j] === target;
                        links[j].classList.toggle("active", match);
                    }
                    navDone = true;
                }
            }
        }

        if (isPayPage && !savedCountsDone) {
            var catBar = document.getElementById("order-cat-bar");
            var sub = document.getElementById("saved-orders-subtitle");
            if (catBar && sub) {
                var activeWord = counts.active === 1 ? "Active Order" : "Active Orders";
                sub.innerHTML =
                    "<strong>" + counts.active + " " + activeWord + "</strong>" +
                    '<span class="meta-sep" aria-hidden="true"></span>' +
                    "<span>" + counts.all + " Saved on this Device</span>";
                var keys = ["all", "to_pay", "to_print", "completed"];
                for (var k = 0; k < keys.length; k++) {
                    var key = keys[k];
                    var el = catBar.querySelector('[data-cat-count="' + key + '"]');
                    if (el) {
                        el.textContent = String(counts[key]);
                        el.classList.toggle("is-zero", counts[key] === 0);
                    }
                }
                savedCountsDone = true;
            }
        }

        return badgeDone && (!isPayPage || savedCountsDone);
    }

    if (!hydrate() && typeof MutationObserver !== "undefined") {
        var obs = new MutationObserver(function () {
            if (hydrate()) obs.disconnect();
        });
        obs.observe(root, { childList: true, subtree: true });
        document.addEventListener("DOMContentLoaded", function () {
            hydrate();
            obs.disconnect();
        }, { once: true });
    }
})();
