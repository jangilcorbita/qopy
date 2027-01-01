import { icon, escapeHtml, cleanLabel, getSavedKioskId, saveKioskId } from "./utils.js?v=6";
import { runHeroEntrance, initSpotlights } from "./motion.js?v=13";
import {
    loadLeaflet,
    OSM_TILE_URL,
    OSM_TILE_ATTRIBUTION,
    hasCoords,
    haversineKm,
} from "./kiosk-map.js?v=13";

const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(window.location.search);

const searchInput = $("kiosk-search-input");
const onlineCountEl = $("kiosks-online-count");
const radioListEl = $("kiosks-radio-list");
const locateBtn = $("kiosks-locate-btn");
const mapEl = $("kiosks-detail-map");
const fallbackEl = $("kiosks-map-fallback");
const fallbackText = $("kiosks-map-fallback-text");

const detailPill = $("detail-kiosk-pill");
const detailState = $("detail-kiosk-state");
const detailName = $("detail-kiosk-name");
const detailLoc = $("detail-kiosk-loc");
const detailHours = $("detail-kiosk-hours");
const detailDirections = $("detail-kiosk-directions");
const useKioskBtn = $("use-kiosk-btn");

let kiosks = [];
let selectedId = params.get("kiosk") || getSavedKioskId() || "kiosk-01";
let searchQuery = "";
let userCoords = null;
let mapInstance = null;
let userMarker = null;
let markers = [];


function getFilteredSortedKiosks() {
    const q = searchQuery.trim().toLowerCase();
    let list = [...kiosks];
    if (q) {
        list = list.filter((k) => {
            const hay = `${k.name || ""} ${k.location_label || ""} ${k.address || ""} ${k.kiosk_id || ""}`.toLowerCase();
            return hay.includes(q);
        });
    }
    if (userCoords) {
        list.sort((a, b) => {
            const da = hasCoords(a)
                ? haversineKm(userCoords.lat, userCoords.lng, Number(a.lat), Number(a.lng))
                : 99999;
            const db = hasCoords(b)
                ? haversineKm(userCoords.lat, userCoords.lng, Number(b.lat), Number(b.lng))
                : 99999;
            return da - db;
        });
    }
    return list;
}

function renderList() {
    const total = kiosks.length;
    const online = kiosks.filter((k) => k.online).length;
    if (onlineCountEl) {
        onlineCountEl.textContent = `${online} of ${total} Online`;
    }

    const list = getFilteredSortedKiosks();
    if (!list.length) {
        radioListEl.innerHTML = `<div class="kiosk-dir-empty">No kiosks match “${escapeHtml(searchQuery)}”.</div>`;
        return;
    }

    radioListEl.innerHTML = list
        .map((k) => {
            const active = k.kiosk_id === selectedId;
            const distTag =
                userCoords && hasCoords(k)
                    ? `<span class="kiosk-dist-tag">${haversineKm(userCoords.lat, userCoords.lng, Number(k.lat), Number(k.lng)).toFixed(1)} km</span>`
                    : "";
            const subParts = [cleanLabel(k.location_label), k.address].filter(Boolean);
            const hoursHtml = k.hours
                ? `<div class="kiosk-radio-hours">${icon("clock", "icon-xs")}<span>${escapeHtml(cleanLabel(k.hours))}</span></div>`
                : "";

            return `
                <button type="button"
                    class="kiosk-radio-card ${active ? "is-selected" : ""}"
                    role="radio"
                    aria-checked="${active}"
                    data-choose-kiosk="${escapeHtml(k.kiosk_id)}">
                    <span class="kiosk-radio-dot" aria-hidden="true"></span>
                    <div class="kiosk-radio-copy">
                        <div class="kiosk-radio-name">
                            <span>${escapeHtml(k.name)}</span>
                            ${distTag}
                        </div>
                        <div class="kiosk-radio-loc">${escapeHtml(subParts.join(" · ") || "Self-Service Print Unit")}</div>
                        ${hoursHtml}
                    </div>
                    <span class="kiosk-dir-badge ${k.online ? "online" : "offline"}">
                        ${icon("status-dot", "icon-status")}
                        <span>${k.online ? "Online" : "Offline"}</span>
                    </span>
                </button>
            `;
        })
        .join("");
}

function renderDetail() {
    const meta = kiosks.find((k) => k.kiosk_id === selectedId) || kiosks[0];
    if (!meta) return;
    selectedId = meta.kiosk_id;

    if (detailPill) {
        detailPill.className = `hero-kiosk-pill ${meta.online ? "online" : "offline"}`;
    }
    if (detailState) {
        detailState.textContent = meta.online ? "Online" : "Offline";
    }
    if (detailName) detailName.textContent = meta.name;
    if (detailLoc) {
        const parts = [cleanLabel(meta.location_label), meta.address].filter(Boolean);
        detailLoc.textContent = parts.join(" · ") || "Self-Service Print Unit";
    }
    if (detailHours) {
        detailHours.textContent = meta.hours ? cleanLabel(meta.hours) : "";
    }
    if (detailDirections) {
        if (hasCoords(meta)) {
            detailDirections.href = `https://www.google.com/maps/dir/?api=1&destination=${Number(meta.lat)},${Number(meta.lng)}`;
            detailDirections.style.display = "inline-flex";
        } else {
            detailDirections.style.display = "none";
        }
    }
    if (useKioskBtn) {
        useKioskBtn.disabled = false;
    }
}

function renderUserMarker() {
    if (!mapInstance || !window.L || !userCoords) return;
    const pos = [userCoords.lat, userCoords.lng];
    if (userMarker) {
        userMarker.setLatLng(pos);
    } else {
        userMarker = window.L.circleMarker(pos, {
            radius: 7,
            color: "#fafafa",
            weight: 2,
            fillColor: "#38bdf8",
            fillOpacity: 1,
        })
            .bindTooltip("Your location", { direction: "top" })
            .addTo(mapInstance);
    }
}

function renderMarkers({ pan = true } = {}) {
    markers.forEach((m) => m.remove());
    markers = [];
    if (!mapInstance || !window.L) return;

    const L = window.L;
    let selectedPos = null;

    kiosks.forEach((k) => {
        if (!hasCoords(k)) return;
        const pos = [Number(k.lat), Number(k.lng)];
        const isSel = k.kiosk_id === selectedId;
        if (isSel) selectedPos = pos;

        const pinHtml = isSel
            ? `<div class="hero-map-beacon-marker">
                    <span class="beacon-ring"></span>
                    <span class="beacon-core"></span>
               </div>`
            : `<div class="qopy-pin-anchor">
                    <div class="qopy-map-pin ${k.online ? "online" : "offline"}">
                        ${icon("status-dot", "icon-status")}
                        <span>${escapeHtml(k.name)}</span>
                    </div>
               </div>`;

        const divIcon = L.divIcon({
            className: "qopy-leaflet-icon",
            html: pinHtml,
            iconSize: [0, 0],
            iconAnchor: [0, 0],
        });

        const marker = L.marker(pos, {
            icon: divIcon,
            title: k.name,
            zIndexOffset: isSel ? 1000 : 0,
        }).addTo(mapInstance);

        marker.on("click", () => selectKiosk(k.kiosk_id));
        markers.push(marker);
    });

    renderUserMarker();

    if (pan && selectedPos) {
        mapInstance.setView(selectedPos, 16, { animate: true });
    }
}

async function initMap() {
    if (!mapEl) return;
    try {
        const L = await loadLeaflet();
        const active =
            kiosks.find((k) => k.kiosk_id === selectedId && hasCoords(k)) ||
            kiosks.find(hasCoords);
        const center = active
            ? [Number(active.lat), Number(active.lng)]
            : [14.5905, 120.9781];

        mapInstance = L.map(mapEl, {
            center,
            zoom: 16,
            zoomControl: false,
            scrollWheelZoom: false,
        });
        L.control.zoom({ position: "topright" }).addTo(mapInstance);

        L.tileLayer(OSM_TILE_URL, {
            maxZoom: 19,
            attribution: OSM_TILE_ATTRIBUTION,
        }).addTo(mapInstance);

        fallbackEl?.classList.add("hidden");
        renderMarkers({ pan: true });

        requestAnimationFrame(() => mapInstance?.invalidateSize());
        if ("ResizeObserver" in window) {
            let raf = 0;
            new ResizeObserver(() => {
                if (raf) return;
                raf = requestAnimationFrame(() => {
                    raf = 0;
                    mapInstance?.invalidateSize();
                });
            }).observe(mapEl);
        }
    } catch {
        if (fallbackText) {
            fallbackText.textContent = "Could not load the interactive map. Select any kiosk from the list.";
        }
    }
}

function selectKiosk(id) {
    selectedId = id;
    renderList();
    renderDetail();
    renderMarkers({ pan: true });
}

searchInput?.addEventListener("input", () => {
    searchQuery = searchInput.value;
    renderList();
});

radioListEl?.addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-choose-kiosk]");
    if (!btn) return;
    selectKiosk(btn.dataset.chooseKiosk);
});

locateBtn?.addEventListener("click", () => {
    if (!navigator.geolocation) return;
    locateBtn.disabled = true;
    navigator.geolocation.getCurrentPosition(
        (pos) => {
            userCoords = { lat: pos.coords.latitude, lng: pos.coords.longitude };
            renderList();
            renderUserMarker();
            locateBtn.disabled = false;
        },
        () => {
            locateBtn.disabled = false;
        },
        { timeout: 6000 }
    );
});

useKioskBtn?.addEventListener("click", () => {
    if (!selectedId) return;
    saveKioskId(selectedId);
    const dest = new URL("/pay.html", window.location.origin);
    dest.searchParams.set("kiosk", selectedId);
    dest.searchParams.set("new", "1");
    window.location.href = dest.pathname + dest.search;
});

(async function init() {
    runHeroEntrance();
    initSpotlights();

    try {
        const res = await fetch("/api/kiosks");
        if (res.ok) {
            const data = await res.json();
            kiosks = data.kiosks || [];
        }
    } catch { }

    if (!kiosks.length) {
        kiosks = [
            {
                kiosk_id: selectedId,
                name: selectedId,
                location_label: "Self-Service Print Unit",
                online: false,
            },
        ];
    }

    const match =
        kiosks.find((k) => k.kiosk_id === selectedId) ||
        kiosks.find((k) => k.online) ||
        kiosks[0];
    selectedId = match.kiosk_id;

    renderList();
    renderDetail();
    initMap();
})();
